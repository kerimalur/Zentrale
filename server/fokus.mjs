// Fokus: Zeit-Tracking aller Geräte (Handy, PC, Laptop) und Sperren, gesteuert über die Zentrale.
// Geräte melden sich mit einem eigenen Token (Agent). Webseiten-Sperren setzt Pi-hole für alle Geräte um.
import crypto from 'node:crypto';
import { db, save } from './store.mjs';
import { clientIp } from './auth.mjs';
import { tagKey, uhrzeit, minutenJetzt, zuMinuten } from './util.mjs';
import { config } from './config.mjs';
import { piholeAnfrage } from './collect/services.mjs';
import { ereignis } from './ereignisse.mjs';
import { schutzAusBericht, schutzFuerGeraet, schutzZustand, schutzLauf } from './schutz.mjs';

const ARTEN = new Set(['app', 'prog', 'web']);
const GERAETE_ARTEN = new Set(['android', 'windows', 'linux', 'browser']);
const BEREICHE = {
  insta_reels: 'Instagram Reels',
  insta_explore: 'Instagram Explore',
  yt_shorts: 'YouTube Shorts',
  snap_stories: 'Snapchat Stories',
  snap_spotlight: 'Snapchat Spotlight',
};
// Wie die Handy-App einen Bereich erkennt (View-IDs der fremden App). Liegt hier, damit sich IDs ohne neue APK korrigieren lassen.
// selected: Knoten muss als ausgewählt markiert sein. aktion: klick (auf View-ID), zurueck oder zurueck_klick (erst zurück, dann klick).
// baum: Element-Baum selbst durchsuchen (nötig für IDs, die Android nicht über die Suche findet). weitere: zusätzliche Erkennungen (ab App 1.4.5).
const BEREICH_REGELN = {
  insta_reels: { paket: 'com.instagram.android', ids: ['clips_tab'], selected: true, aktion: { typ: 'klick', id: 'feed_tab' } },
  insta_explore: { paket: 'com.instagram.android', ids: ['search_tab'], selected: true, aktion: { typ: 'klick', id: 'feed_tab' } },
  yt_shorts: { paket: 'com.google.android.youtube', ids: ['reel_recycler', 'reel_player_page_container'], selected: false, aktion: { typ: 'zurueck' } },
  snap_stories: { paket: 'com.snapchat.android', ids: ['df_large_story'], selected: false, aktion: { typ: 'klick', id: 'ngs_chat_icon_container' },
    // Vorgeschlagene Story direkt über das Tab-Symbol geöffnet: Player öffentlicher Storys. Nie opera_viewer oder chrome_title nehmen, das könnte Snaps von Freunden treffen.
    weitere: [{ ids: ['context_chrome_header/chrome_subscribe_button', 'context_chrome_header/notification_opt_in_view'], baum: true, aktion: { typ: 'zurueck_klick', id: 'ngs_chat_icon_container' } }] },
  snap_spotlight: { paket: 'com.snapchat.android', ids: ['spotlight_container'], selected: false, baum: true, aktion: { typ: 'klick', id: 'ngs_chat_icon_container' } },
};
const AUFBEWAHRUNG_TAGE = 400;
const ONLINE_MS = 3 * 60_000;

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const jetzt = () => Date.now();

export function fokusDb() {
  const d = db();
  if (!d.fokus) d.fokus = { geraete: {}, tage: {}, stunden: {}, kategorien: {}, sperren: [], code: null, pihole: { gruppe: null, hash: '', zeit: 0, fehler: null } };
  const f = d.fokus;
  f.geraete ||= {}; f.tage ||= {}; f.stunden ||= {}; f.kategorien ||= {}; f.sperren ||= [];
  f.pihole ||= { gruppe: null, hash: '', zeit: 0, fehler: null };
  if (!f.sperrenVereint) sperrenVereinen(f);
  return f;
}

// ---------- Einordnung ----------
const ABLENKUNG = /instagram|youtube|tiktok|snapchat|reddit|netflix|facebook|twitter|^x$|x\.com|twitch|pinterest|temu|9gag|disney|prime ?video|steam|9anime|bilibili|kick\.com|threads/i;
const PRODUKTIV = /code|cursor|terminal|konsole|powershell|cmd|obsidian|notion|github|gitlab|docs|sheets|tradingview|supabase|vercel|anki|figma|word|excel|powerpoint|intellij|pycharm|android studio|claude|chatgpt|kerimos|zentrale|nextcloud|stackoverflow|localhost|tauri|pine|metatrader|mt5|vantage/i;

export function kategorieVon(key, name) {
  const f = fokusDb();
  if (f.kategorien[key]) return f.kategorien[key];
  const text = `${name} ${key}`;
  if (ABLENKUNG.test(text)) return 'ablenkung';
  if (PRODUKTIV.test(text)) return 'produktiv';
  return 'neutral';
}

// ---------- Geräte koppeln ----------
const fehlversuche = [];

export function koppelcodeErzeugen() {
  const f = fokusDb();
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  f.code = { hash: sha(code), bis: jetzt() + 10 * 60_000 };
  save();
  return { code, bis: f.code.bis };
}

export function koppeln({ code, name, art }) {
  const f = fokusDb();
  const nun = jetzt();
  while (fehlversuche.length && fehlversuche[0] < nun - 10 * 60_000) fehlversuche.shift();
  if (fehlversuche.length >= 10) return { fehler: 'Zu viele Versuche. Bitte in 10 Minuten nochmals.', status: 429 };
  if (!f.code || f.code.bis < nun || f.code.hash !== sha(String(code || '').trim())) {
    fehlversuche.push(nun);
    return { fehler: 'Code falsch oder abgelaufen.', status: 403 };
  }
  if (!GERAETE_ARTEN.has(art)) return { fehler: 'Unbekannte Geräteart.', status: 400 };
  f.code = null; // einmalig
  const id = crypto.randomBytes(5).toString('hex');
  const token = crypto.randomBytes(32).toString('hex');
  f.geraete[id] = { id, name: String(name || art).slice(0, 40), art, tokenHash: sha(token), erstellt: nun, zuletzt: null, ips: [], jetzt: null, websperre: art !== 'browser', version: null };
  save();
  ereignis('info', `Fokus: Gerät «${f.geraete[id].name}» gekoppelt (${art}).`);
  return { id, token };
}

export function diagnoseSpeichern(g, text) {
  const f = fokusDb();
  f.diagnose = { zeit: jetzt(), geraet: g.name, text: String(text || '').slice(0, 60_000) };
  save();
  return { ok: true };
}

export function geraetVonToken(req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization || ''));
  if (!m) return null;
  const h = sha(m[1]);
  return Object.values(fokusDb().geraete).find((g) => g.tokenHash === h) || null;
}

export function geraetEntfernen(id) {
  const f = fokusDb();
  if (!f.geraete[id]) return false;
  const name = f.geraete[id].name;
  delete f.geraete[id];
  save();
  ereignis('info', `Fokus: Gerät «${name}» entfernt.`);
  return true;
}

export function geraetSetzen(id, { name, websperre }) {
  const f = fokusDb();
  const g = f.geraete[id];
  if (!g) return { fehler: 'Gerät nicht gefunden', status: 404 };
  // Websperre ausschalten würde feste Webseiten-Sperren für dieses Gerät aushebeln.
  if (websperre === false && g.websperre && sperrenFest() && f.sperren.some((s) => s.typ === 'domain' && s.an)) {
    return { fehler: 'Die Websperre lässt sich nicht ausschalten, solange feste Webseiten-Sperren bestehen.', status: 403 };
  }
  if (typeof name === 'string' && name.trim()) g.name = name.trim().slice(0, 40);
  if (typeof websperre === 'boolean') g.websperre = websperre;
  save();
  return { ok: true };
}

// ---------- Berichte der Geräte ----------
const gueltigeIp = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every((x) => Number(x) <= 255);

export function bericht(g, b, req) {
  const f = fokusDb();
  const tag = tagKey();
  const t = (f.tage[tag] ||= {});
  const dg = (t[g.id] ||= {});
  const st = (f.stunden[tag] ||= {});
  const h = (st[g.id] ||= Array(24).fill(0));
  const stunde = Number(uhrzeit().slice(0, 2)) || 0;
  let summe = 0;
  for (const e of Array.isArray(b?.eintraege) ? b.eintraege.slice(0, 300) : []) {
    const art = ARTEN.has(e?.art) ? e.art : null;
    const name = typeof e?.name === 'string' ? e.name.trim().slice(0, 80) : '';
    const sek = Math.max(0, Math.min(3600, Math.round(Number(e?.sek) || 0)));
    if (!art || !name || !sek) continue;
    const key = `${art}:${name.toLowerCase()}`;
    const alt = dg[key] || { n: name, a: art, s: 0 };
    alt.s += sek;
    dg[key] = alt;
    summe += sek;
  }
  if (summe) h[stunde] += summe;
  g.zuletzt = jetzt();
  g.version = typeof b?.version === 'string' ? b.version.slice(0, 20) : g.version;
  g.jetzt = b?.jetzt && typeof b.jetzt.name === 'string' ? { art: ARTEN.has(b.jetzt.art) ? b.jetzt.art : 'prog', name: b.jetzt.name.slice(0, 80), seit: jetzt() } : null;
  const ips = new Set((g.ips || []).filter(gueltigeIp));
  const ci = clientIp(req);
  if (gueltigeIp(ci)) ips.add(ci);
  for (const ip of Array.isArray(b?.ips) ? b.ips.slice(0, 6) : []) if (gueltigeIp(String(ip))) ips.add(String(ip));
  g.ips = [...ips].slice(-6);
  parkBericht(g, b?.parken);
  schutzAusBericht(g, b?.schutz);
  save();
  const pk = parkDb().konfig;
  return { ok: true, sperren: sperrenFuerGeraet(g), bereiche: BEREICHE, bereichRegeln: BEREICH_REGELN, intervall: 30, parken: { dnd: pk.dnd, spiele: pk.spiele, apps: pk.apps }, schutz: schutzFuerGeraet() };
}

// ---------- Handy-Parkplatz (Pixel Stand): Parkzeit = Handy-freie Zeit ----------
const PARK_STANDARD = { dnd: true, spiele: true, apps: ['Snapchat', 'YouTube'], von: '07:30', bis: '23:00' };
const MIN_SITZUNG_MS = 60_000;      // kürzere Parkzeiten (Wackler beim Auflegen) zählen nicht
const OFFEN_VERALTET_MS = 20 * 60_000; // offene Sitzung ohne Meldung: nur bis zur letzten Meldung zählen

function parkDb() {
  const f = fokusDb();
  f.parken ||= { sitzungen: [], konfig: { ...PARK_STANDARD } };
  f.parken.sitzungen ||= [];
  f.parken.konfig = { ...PARK_STANDARD, ...(f.parken.konfig || {}) };
  return f.parken;
}

// Das Handy meldet abgeschlossene Sitzungen (fertig: [{von, bis}]) und die laufende (aktiv, seit). Alles in ms.
function parkBericht(g, p) {
  if (!p || typeof p !== 'object') return;
  const pd = parkDb();
  const nun = jetzt();
  const zahl = (x) => Math.round(Number(x) || 0);
  const gut = (t) => t > nun - AUFBEWAHRUNG_TAGE * 86_400_000 && t <= nun + 5 * 60_000;
  for (const e of Array.isArray(p.fertig) ? p.fertig.slice(0, 200) : []) {
    const von = zahl(e?.von);
    const bis = zahl(e?.bis);
    if (!gut(von) || !gut(bis) || bis <= von) continue;
    const s = pd.sitzungen.find((x) => x.g === g.id && x.von === von);
    if (s) { s.bis = bis; s.zuletzt = bis; } else pd.sitzungen.push({ g: g.id, von, bis, zuletzt: bis });
  }
  const seit = zahl(p.seit);
  const aktiv = p.aktiv === true && gut(seit);
  for (const s of pd.sitzungen) {
    if (s.g !== g.id || s.bis !== null) continue;
    if (aktiv && s.von === seit) { s.zuletzt = nun; continue; }
    s.bis = Math.max(s.von, Math.min(s.zuletzt || nun, nun)); // veraltete offene Sitzung abschliessen
  }
  if (aktiv && !pd.sitzungen.some((x) => x.g === g.id && x.von === seit)) pd.sitzungen.push({ g: g.id, von: seit, bis: null, zuletzt: nun });
  pd.sitzungen.sort((a, b) => a.von - b.von);
  if (pd.sitzungen.length > 20_000) pd.sitzungen.splice(0, pd.sitzungen.length - 20_000);
}

// Lokale Uhrzeit (Zeitzone des Pi) eines Kalendertags als Zeitstempel; berücksichtigt Sommerzeit.
const fmtTeile = new Intl.DateTimeFormat('en-US', { timeZone: config.zeitzone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function zonenVersatz(t) {
  const p = Object.fromEntries(fmtTeile.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}
export function lokalMs(tag, hhmm) {
  const [y, m, d] = tag.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const roh = Date.UTC(y, m - 1, d, h, mi);
  return roh - zonenVersatz(roh - zonenVersatz(roh));
}

// Parkzeit eines Tages, begrenzt aufs Fenster (Standard 07:30–23:00): Nachtladen zählt nicht.
export function parkTag(tag, nun = jetzt()) {
  const pd = parkDb();
  const von = lokalMs(tag, pd.konfig.von);
  const bis = lokalMs(tag, pd.konfig.bis);
  const roh = [];
  for (const s of pd.sitzungen) {
    const ende = s.bis ?? (nun - (s.zuletzt || s.von) < OFFEN_VERALTET_MS ? nun : (s.zuletzt || s.von));
    const a = Math.max(s.von, von);
    const b = Math.min(ende, bis);
    if (b - a < MIN_SITZUNG_MS) continue;
    roh.push({ von: a, bis: b, laeuft: s.bis === null && ende === nun && nun <= bis });
  }
  roh.sort((x, y) => x.von - y.von);
  const liste = [];
  for (const e of roh) { // überlappende Sitzungen (z. B. zwei Geräte) zusammenfassen
    const l = liste[liste.length - 1];
    if (l && e.von <= l.bis) { l.bis = Math.max(l.bis, e.bis); l.laeuft = l.laeuft || e.laeuft; } else liste.push({ ...e });
  }
  for (const e of liste) e.sek = Math.round((e.bis - e.von) / 1000);
  const sek = liste.reduce((x, e) => x + e.sek, 0);
  const zeitraumSek = Math.max(0, Math.round((Math.min(bis, nun) - von) / 1000));
  return {
    tag, fensterVon: von, fensterBis: bis, sek, zeitraumSek,
    anteil: zeitraumSek ? Math.min(1, sek / zeitraumSek) : 0,
    anzahl: liste.length,
    erste: liste[0] || null,
    letzte: liste[liste.length - 1] || null,
    laengste: liste.reduce((x, e) => Math.max(x, e.sek), 0),
    sitzungen: liste,
  };
}

export function parkZustand(tag) {
  const pd = parkDb();
  const nun = jetzt();
  const offen = pd.sitzungen.filter((s) => s.bis === null && nun - (s.zuletzt || s.von) < OFFEN_VERALTET_MS).pop();
  const verlauf = [];
  for (let i = 13; i >= 0; i--) {
    const t = tagKey(nun - i * 86_400_000);
    verlauf.push({ tag: t, sek: parkTag(t, nun).sek });
  }
  return {
    konfig: pd.konfig,
    aktiv: offen ? { seit: offen.von, geraet: fokusDb().geraete[offen.g]?.name || null } : null,
    tag: parkTag(tag, nun),
    verlauf,
  };
}

export function parkKonfigSetzen(b) {
  const pd = parkDb();
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  const k = { ...pd.konfig };
  if (typeof b?.dnd === 'boolean') k.dnd = b.dnd;
  if (typeof b?.spiele === 'boolean') k.spiele = b.spiele;
  if (Array.isArray(b?.apps)) k.apps = [...new Set(b.apps.map((a) => String(a).trim().slice(0, 40)).filter(Boolean))].slice(0, 30);
  if (hhmm.test(b?.von)) k.von = b.von;
  if (hhmm.test(b?.bis)) k.bis = b.bis;
  if (zuMinuten(k.von) >= zuMinuten(k.bis)) return { fehler: 'Das Fenster muss am selben Tag enden (Von vor Bis).' };
  pd.konfig = k;
  save();
  return { ok: true, konfig: k };
}

// ---------- Sperren ----------
function imFenster(s, nun = jetzt()) {
  if (s.modus !== 'zeit') return true;
  const von = zuMinuten(s.von || '00:00');
  const bis = zuMinuten(s.bis || '23:59');
  const m = minutenJetzt(nun);
  return von <= bis ? m >= von && m < bis : m >= von || m < bis;
}

function nutzungHeute(wert) {
  const f = fokusDb();
  const w = String(wert).toLowerCase();
  let sek = 0;
  for (const dg of Object.values(f.tage[tagKey()] || {})) for (const e of Object.values(dg)) if (e.n.toLowerCase().includes(w)) sek += e.s;
  return sek;
}

export function sperreAktiv(s, nun = jetzt()) {
  if (!s.an) return false;
  if (s.modus === 'zeit') return imFenster(s, nun);
  if (s.modus === 'limit') return nutzungHeute(s.wert) >= (Number(s.limitMin) || 0) * 60;
  return true;
}

function sperrenFuerGeraet(g) {
  return fokusDb().sperren
    .filter((s) => s.typ !== 'domain' && sperreAktiv(s) && (s.geraete === 'alle' || (Array.isArray(s.geraete) && s.geraete.includes(g.id))))
    .map((s) => ({ id: s.id, typ: s.typ, wert: s.wert }))
    .concat(g.websperre ? fokusDb().sperren.filter((s) => s.typ === 'domain' && sperreAktiv(s)).map((s) => ({ id: s.id, typ: 'domain', wert: s.wert })) : []);
}

// Welche Webseiten zu einer App-Sperre gehören – damit eine Sperre («Instagram») auch auf Computern greift.
const APP_DOMAINS = {
  instagram: ['instagram.com'], tiktok: ['tiktok.com'], reddit: ['reddit.com', 'redd.it'],
  telegram: ['telegram.org', 'telegram.me', 't.me'], snapchat: ['snapchat.com'], facebook: ['facebook.com', 'fb.com'],
  twitter: ['twitter.com', 'x.com'], youtube: ['youtube.com', 'youtu.be'], twitch: ['twitch.tv'], discord: ['discord.com', 'discord.gg'],
  whatsapp: ['whatsapp.com'], pinterest: ['pinterest.com'], netflix: ['netflix.com'],
};

/** Alle Webseiten, die auf diesem Gerät gerade gesperrt sein sollen (Webseiten-Sperren + Web-Adressen der App-Sperren). */
export function webSperrenFuerGeraet(g) {
  const out = new Set();
  for (const s of fokusDb().sperren) {
    if (!sperreAktiv(s)) continue;
    const fuerUns = s.geraete === 'alle' || !Array.isArray(s.geraete) || s.geraete.includes(g.id);
    if (s.typ === 'domain') {
      if (g.websperre !== false) { const d = sauber(s.wert); if (d.includes('.')) out.add(d); }
    } else if (s.typ === 'app' && fuerUns) {
      const w = String(s.wert || '').trim().toLowerCase();
      for (const [name, doms] of Object.entries(APP_DOMAINS)) if (w && w.includes(name)) doms.forEach((d) => out.add(d));
    }
  }
  return [...out].sort();
}

const sauber = (w) => String(w || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');

// Pro Ziel (Webseite, App, Bereich) gibt es genau eine Sperre. Der Schlüssel macht Schreibweisen gleich (www., Gross/Klein).
function zielKey(typ, wert) {
  if (typ === 'domain') return `domain:${sauber(wert)}`;
  if (typ === 'app') return `app:${String(wert || '').trim().toLowerCase()}`;
  return `${typ}:${wert}`;
}
const zielName = (s) => (s.typ === 'bereich' ? BEREICHE[s.wert] || s.wert : s.wert);

// Feste Sperren: Eine eingeschaltete Sperre lässt sich weder ausschalten noch löschen noch lockern, nur strenger stellen.
// Zentraler Schalter für einen späteren Ausweg (z. B. Verzögerung oder Notfall-Code). Bewusst ohne API und ohne Knopf.
export const sperrenFest = () => fokusDb().sperrenLocker !== true;

function fensterMinuten(von, bis) {
  const a = zuMinuten(von || '00:00');
  const b = zuMinuten(bis || '23:59');
  return Array.from({ length: 1440 }, (_, m) => (a <= b ? m >= a && m < b : m >= a || m < b));
}

// Gibt einen Grund zurück, wenn «neu» die feste Sperre «alt» lockern würde; null = gleich streng oder strenger.
function lockerung(alt, neu, f) {
  if (!neu.an) return 'Diese Sperre ist fest und lässt sich nicht ausschalten.';
  if (neu.geraete !== 'alle') {
    const altIds = alt.geraete === 'alle' ? null : alt.geraete.filter((id) => f.geraete[id]);
    if (!altIds || !altIds.every((id) => neu.geraete.includes(id))) return 'Eine feste Sperre lässt sich nicht auf weniger Geräte beschränken.';
  }
  if (neu.modus === 'immer') return null;
  if (alt.modus === 'immer') return 'Eine «Immer»-Sperre lässt sich nicht in ein Zeitfenster oder Tageslimit ändern.';
  if (alt.modus === 'limit') {
    return neu.modus === 'limit' && neu.limitMin <= alt.limitMin ? null : 'Das Tageslimit lässt sich nur verkleinern oder auf «Immer» stellen.';
  }
  if (neu.modus !== 'zeit') return 'Das Zeitfenster lässt sich nur vergrössern oder auf «Immer» stellen.';
  const a = fensterMinuten(alt.von, alt.bis);
  const n = fensterMinuten(neu.von, neu.bis);
  return a.every((drin, m) => !drin || n[m]) ? null : 'Das Zeitfenster lässt sich nur vergrössern oder auf «Immer» stellen.';
}

// Einmalig: doppelte Sperren (z. B. viermal instagram.com) zu einer zusammenführen. Die strengste Einstellung gewinnt.
function sperrenVereinen(f) {
  const gruppen = new Map();
  for (const s of f.sperren) {
    const k = zielKey(s.typ, s.wert);
    if (!gruppen.has(k)) gruppen.set(k, []);
    gruppen.get(k).push(s);
  }
  const RANG = { immer: 0, zeit: 1, limit: 2 };
  const fenster = (s) => fensterMinuten(s.von, s.bis).filter(Boolean).length;
  let weg = 0;
  const neu = [];
  for (const liste of gruppen.values()) {
    if (liste.length === 1) { neu.push(liste[0]); continue; }
    weg += liste.length - 1;
    const eingeschaltet = liste.filter((s) => s.an);
    const basis = eingeschaltet.length ? eingeschaltet : liste;
    const beste = [...basis].sort((x, y) => (RANG[x.modus] ?? 3) - (RANG[y.modus] ?? 3)
      || (x.modus === 'limit' ? (x.limitMin || 0) - (y.limitMin || 0) : 0)
      || (x.modus === 'zeit' ? fenster(y) - fenster(x) : 0))[0];
    const alleGeraete = basis.some((s) => s.geraete === 'alle' || !Array.isArray(s.geraete));
    neu.push({
      ...beste,
      id: liste[0].id,
      wert: beste.typ === 'domain' ? sauber(beste.wert) : beste.wert,
      an: eingeschaltet.length > 0,
      geraete: alleGeraete ? 'alle' : [...new Set(basis.flatMap((s) => s.geraete))],
      erstellt: Math.min(...liste.map((s) => s.erstellt || jetzt())),
    });
  }
  f.sperren = neu;
  f.sperrenVereint = true;
  save();
  if (weg) ereignis('info', `Fokus: ${weg} doppelte Sperre(n) zusammengeführt.`);
}

export function sperreSetzen(b) {
  const f = fokusDb();
  const typ = ['domain', 'app', 'bereich'].includes(b.typ) ? b.typ : null;
  if (!typ) return { fehler: 'Unbekannter Typ.' };
  let wert = String(b.wert || '').trim();
  if (typ === 'domain') {
    wert = sauber(wert);
    if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(wert)) return { fehler: 'Ungültige Adresse (z. B. reddit.com).' };
  } else if (typ === 'bereich') {
    if (!BEREICHE[wert]) return { fehler: 'Unbekannter Bereich.' };
  } else if (!wert || wert.length > 80) return { fehler: 'Name fehlt.' };
  const modus = ['immer', 'zeit', 'limit'].includes(b.modus) ? b.modus : 'immer';
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  const neu = {
    typ, wert, modus,
    von: hhmm.test(b.von) ? b.von : '08:00',
    bis: hhmm.test(b.bis) ? b.bis : '18:00',
    limitMin: Math.max(1, Math.min(1440, Number(b.limitMin) || 30)),
    geraete: b.geraete === 'alle' || !Array.isArray(b.geraete) ? 'alle' : b.geraete.filter((id) => f.geraete[id]),
    an: b.an !== false,
  };

  // Gibt es für dieses Ziel schon eine Sperre, wird sie aktualisiert statt eine zweite angelegt.
  const key = zielKey(typ, wert);
  const nachId = b.id ? f.sperren.find((x) => x.id === b.id) : null;
  const nachZiel = f.sperren.find((x) => zielKey(x.typ, x.wert) === key);
  if (nachId && nachZiel && nachZiel.id !== nachId.id) return { fehler: `Für «${zielName(nachZiel)}» gibt es schon eine Sperre. Bitte diese bearbeiten.` };
  const alt = nachId || nachZiel;
  if (alt && alt.an && sperrenFest()) {
    if (zielKey(alt.typ, alt.wert) !== key) return { fehler: 'Bei einer festen Sperre lässt sich das Ziel nicht ändern.', status: 403 };
    const grund = lockerung(alt, neu, f);
    if (grund) return { fehler: grund, status: 403 };
  }

  const s = { id: alt ? alt.id : crypto.randomBytes(4).toString('hex'), ...neu, erstellt: alt ? alt.erstellt : jetzt() };
  const i = alt ? f.sperren.findIndex((x) => x.id === alt.id) : -1;
  if (i >= 0) f.sperren[i] = s; else f.sperren.push(s);
  save();
  piholeSync().catch(() => {});
  return { ok: true, sperre: s, zusammengefuehrt: !!alt && !nachId };
}

export function sperreLoeschen(id) {
  const f = fokusDb();
  const s = f.sperren.find((x) => x.id === id);
  if (!s) return { fehler: 'Nicht gefunden', status: 404 };
  if (s.an && sperrenFest()) return { fehler: 'Diese Sperre ist fest und lässt sich nicht löschen.', status: 403 };
  f.sperren = f.sperren.filter((x) => x.id !== id);
  save();
  piholeSync().catch(() => {});
  return { ok: true };
}

// Welche Sperre zu einem Eintrag der Liste gehört (für die Anzeige «gesperrt» direkt in der Liste).
const BEREICH_APP = { insta_reels: 'instagram', insta_explore: 'instagram', yt_shorts: 'youtube', snap_stories: 'snapchat', snap_spotlight: 'snapchat' };
function sperreFuerEintrag(e, sperren) {
  const name = String(e.name || '').toLowerCase();
  let s = null;
  if (e.art === 'web') {
    const host = sauber(e.name);
    s = sperren.find((x) => x.typ === 'domain' && (host === x.wert || host.endsWith('.' + x.wert))) || null;
  } else if (e.art === 'app') {
    s = sperren.find((x) => x.typ === 'app' && x.wert.trim().toLowerCase() === name.trim()) || null;
  }
  const teil = e.art === 'app'
    ? sperren.filter((x) => x.typ === 'bereich' && x.an && BEREICH_APP[x.wert] && name.includes(BEREICH_APP[x.wert])).map((x) => BEREICHE[x.wert])
    : [];
  return { sperre: s ? { id: s.id, an: s.an, aktiv: sperreAktiv(s) } : null, teil };
}

export function kategorieSetzen(key, kategorie) {
  const f = fokusDb();
  if (!/^(app|prog|web):/.test(String(key))) return false;
  if (kategorie === 'auto') delete f.kategorien[key];
  else if (['produktiv', 'neutral', 'ablenkung'].includes(kategorie)) f.kategorien[key] = kategorie;
  else return false;
  save();
  return true;
}

// ---------- Pi-hole: Webseiten für alle Geräte sperren ----------
const KOMMENTAR = 'zentrale-fokus';
const GRUPPE = 'Zentrale-Fokus';
const regexVon = (d) => `(\\.|^)${d.replace(/\./g, '\\.')}$`;
let syncLaeuft = false;

export async function piholeSync(erzwingen = false) {
  const f = fokusDb();
  if (syncLaeuft) return;
  syncLaeuft = true;
  try {
    const gewollteDomains = [...new Set(f.sperren.filter((s) => s.typ === 'domain' && sperreAktiv(s)).map((s) => regexVon(s.wert)))].sort();
    const gewollteClients = [...new Set(Object.values(f.geraete).filter((g) => g.websperre).flatMap((g) => g.ips || []))].sort();
    const hash = sha(JSON.stringify([gewollteDomains, gewollteClients]));
    if (!erzwingen && hash === f.pihole.hash && jetzt() - f.pihole.zeit < 10 * 60_000) return;

    // Gruppe sicherstellen
    let gr = await piholeAnfrage('GET', '/groups');
    if (gr.status !== 200) throw new Error(`Pi-hole Gruppen: HTTP ${gr.status}`);
    let gruppe = (gr.json?.groups || []).find((g) => g.name === GRUPPE);
    if (!gruppe) {
      const neu = await piholeAnfrage('POST', '/groups', { name: GRUPPE, comment: KOMMENTAR, enabled: true });
      if (neu.status >= 300) throw new Error(`Pi-hole Gruppe anlegen: HTTP ${neu.status}`);
      gr = await piholeAnfrage('GET', '/groups');
      gruppe = (gr.json?.groups || []).find((g) => g.name === GRUPPE);
    }
    if (!gruppe) throw new Error('Pi-hole-Gruppe nicht gefunden');
    f.pihole.gruppe = gruppe.id;

    // Domains abgleichen (nur eigene, am Kommentar erkennbar)
    const dom = await piholeAnfrage('GET', '/domains');
    const vorhanden = (dom.json?.domains || []).filter((d) => d.type === 'deny' && d.kind === 'regex' && String(d.comment || '').startsWith(KOMMENTAR));
    const vorhandenSet = new Set(vorhanden.map((d) => d.domain));
    for (const d of gewollteDomains) {
      if (!vorhandenSet.has(d)) {
        const r = await piholeAnfrage('POST', '/domains/deny/regex', { domain: d, comment: KOMMENTAR, groups: [gruppe.id], enabled: true });
        if (r.status >= 300 && r.status !== 400) throw new Error(`Pi-hole Domain: HTTP ${r.status}`);
      }
    }
    for (const d of vorhanden) if (!gewollteDomains.includes(d.domain)) await piholeAnfrage('DELETE', `/domains/deny/regex/${encodeURIComponent(d.domain)}`);

    // Clients abgleichen
    const cl = await piholeAnfrage('GET', '/clients');
    const eigene = (cl.json?.clients || []).filter((c) => String(c.comment || '').startsWith(KOMMENTAR));
    const eigeneSet = new Set(eigene.map((c) => c.client));
    for (const ip of gewollteClients) {
      if (!eigeneSet.has(ip)) {
        const r = await piholeAnfrage('POST', '/clients', { client: ip, comment: KOMMENTAR, groups: [0, gruppe.id] });
        if (r.status >= 300 && r.status !== 400) throw new Error(`Pi-hole Client: HTTP ${r.status}`);
      }
    }
    for (const c of eigene) if (!gewollteClients.includes(c.client)) await piholeAnfrage('DELETE', `/clients/${encodeURIComponent(c.client)}`);

    f.pihole.hash = hash;
    f.pihole.zeit = jetzt();
    f.pihole.fehler = null;
    f.pihole.domains = gewollteDomains.length;
    f.pihole.clients = gewollteClients.length;
    save();
  } catch (e) {
    f.pihole.fehler = e.message;
    f.pihole.zeit = jetzt();
    save();
  } finally {
    syncLaeuft = false;
  }
}

// ---------- Auswertung für die Oberfläche ----------
function summen(dg) {
  const r = { produktiv: 0, neutral: 0, ablenkung: 0 };
  for (const [key, e] of Object.entries(dg || {})) r[kategorieVon(key, e.n)] += e.s;
  return r;
}

export function fokusZustand(tagParam) {
  const f = fokusDb();
  const heute = tagKey();
  const tag = /^\d{4}-\d{2}-\d{2}$/.test(tagParam || '') ? tagParam : heute;
  const nun = jetzt();
  const geraete = Object.values(f.geraete).map((g) => ({
    id: g.id, name: g.name, art: g.art, zuletzt: g.zuletzt, online: !!g.zuletzt && nun - g.zuletzt < ONLINE_MS,
    ips: g.ips || [], jetzt: g.jetzt, websperre: g.websperre, version: g.version, erstellt: g.erstellt,
  }));

  const tagDaten = f.tage[tag] || {};
  const proGeraet = {};
  const eintraege = new Map();
  const stunden = Array(24).fill(0);
  for (const g of geraete) {
    const dg = tagDaten[g.id] || {};
    const s = summen(dg);
    proGeraet[g.id] = { ...s, gesamt: s.produktiv + s.neutral + s.ablenkung };
    for (const [key, e] of Object.entries(dg)) {
      const x = eintraege.get(key) || { key, name: e.n, art: e.a, sek: 0, geraete: {}, kategorie: kategorieVon(key, e.n), manuell: !!f.kategorien[key] };
      x.sek += e.s;
      x.geraete[g.id] = (x.geraete[g.id] || 0) + e.s;
      eintraege.set(key, x);
    }
    (f.stunden[tag]?.[g.id] || []).forEach((v, i) => { stunden[i] += v; });
  }
  const liste = [...eintraege.values()].sort((a, b) => b.sek - a.sek).slice(0, 60);
  for (const x of liste) Object.assign(x, sperreFuerEintrag(x, f.sperren));
  const fest = sperrenFest();
  const gesamt = { produktiv: 0, neutral: 0, ablenkung: 0 };
  for (const v of Object.values(proGeraet)) { gesamt.produktiv += v.produktiv; gesamt.neutral += v.neutral; gesamt.ablenkung += v.ablenkung; }

  const verlauf = [];
  for (let i = 13; i >= 0; i--) {
    const t = tagKey(nun - i * 86_400_000);
    const s = { produktiv: 0, neutral: 0, ablenkung: 0 };
    for (const dg of Object.values(f.tage[t] || {})) { const x = summen(dg); s.produktiv += x.produktiv; s.neutral += x.neutral; s.ablenkung += x.ablenkung; }
    verlauf.push({ tag: t, ...s });
  }

  return {
    zeit: nun, tag, heute,
    geraete, proGeraet, gesamt, eintraege: liste, stunden, verlauf,
    sperren: f.sperren.map((s) => ({ ...s, aktiv: sperreAktiv(s), fest: fest && s.an, nutzungMin: s.modus === 'limit' ? Math.round(nutzungHeute(s.wert) / 60) : null })),
    fest,
    bereiche: BEREICHE,
    pihole: { gruppe: f.pihole.gruppe, fehler: f.pihole.fehler, zeit: f.pihole.zeit, domains: f.pihole.domains || 0, clients: f.pihole.clients || 0 },
    code: f.code && f.code.bis > nun ? { bis: f.code.bis } : null,
    diagnose: f.diagnose || null,
    parken: parkZustand(tag),
    schutz: schutzZustand(Object.values(f.geraete)),
  };
}

// Hintergrund: Zeitfenster/Limits ändern sich mit der Uhr, darum regelmässig abgleichen; alte Tage aufräumen.
export async function fokusLauf() {
  const f = fokusDb();
  if (f.sperren.length || f.pihole.hash) await piholeSync();
  await schutzLauf().catch((e) => console.error('[fokus-schutz]', e.message));
  const grenze = tagKey(jetzt() - AUFBEWAHRUNG_TAGE * 86_400_000);
  let geaendert = false;
  for (const tag of Object.keys(f.tage)) if (tag < grenze) { delete f.tage[tag]; delete f.stunden[tag]; geaendert = true; }
  const pd = parkDb();
  const vorher = pd.sitzungen.length;
  const ms = jetzt() - AUFBEWAHRUNG_TAGE * 86_400_000;
  pd.sitzungen = pd.sitzungen.filter((s) => (s.bis ?? s.zuletzt ?? s.von) >= ms);
  if (pd.sitzungen.length !== vorher) geaendert = true;
  if (geaendert) save();
}
