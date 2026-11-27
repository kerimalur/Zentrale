// Fokus-Schutz: SafeSearch und 18+-Sperre auf allen Geräten – auch ohne Tailscale.
// Drei Ebenen:
//  1) Geräte: Handy-App prüft jede Adresse gegen die 18+-Liste, erlaubt nur freigegebene Browser und bewacht
//     «Privates DNS» (AdGuard Family). Windows-Wache setzt Browser-Richtlinien (SafeSearch, kein «Sicheres DNS»)
//     und den DNS der Netzwerkkarten. Beides wirkt ohne Tailscale.
//  2) Pi-hole (mit Tailscale): 18+- und DoH-Sperrliste, SafeSearch-Umleitung für Google, Bing, DuckDuckGo, YouTube.
//  3) Meldung aufs Handy (ntfy), wenn ein Gerät meldet, dass der Schutz verändert wurde.
// Der Schutz ist fest: Es gibt keinen Schalter zum Ausschalten, YouTube lässt sich nur strenger stellen.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import { db, save } from './store.mjs';
import { config } from './config.mjs';
import { holen } from './util.mjs';
import { piholeAnfrage } from './collect/services.mjs';
import { ereignis } from './ereignisse.mjs';
import { sofortMelden } from './tagescheck.mjs';

// Hostnamen des Schutz-DNS (Privates DNS am Handy), die Pi-hole nie sperren darf
const SCHUTZ_DNS_NAMEN = ['family.adguard-dns.com', 'dns-family.adguard.com'];
export const SCHUTZ_DNS = { name: 'family.adguard-dns.com', v4: ['94.140.14.15', '94.140.15.16'], v6: ['2a10:50c0::bad1:ff', '2a10:50c0::bad2:ff'] };

// Liste für die Geräte (Domains, gilt auch für Subdomains; dazu die gesperrten Suchmaschinen) und Listen für Pi-hole (Adblock-Format).
const GERAETE_LISTE = 'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/nsfw-onlydomains.txt';
const PIHOLE_LISTEN = [
  'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/nsfw.txt',
  'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/doh.txt',
];
const LISTEN_KOMMENTAR = 'zentrale-fokus-schutz';

// Suchmaschinen, bei denen sich SafeSearch nicht erzwingen lässt: ganz gesperrt.
export const SUCHMASCHINEN_GESPERRT = [
  'search.brave.com', 'startpage.com', 'yandex.com', 'yandex.ru', 'yandex.ch', 'ya.ru', 'ecosia.org', 'qwant.com',
  'mojeek.com', 'presearch.com', 'search.yahoo.com', 'you.com', 'kagi.com', 'metager.org', 'metager.de', 'searx.be',
  'search.aol.com', 'baidu.com', 'yep.com', 'gibiru.com',
];

// Handy: nur diese Browser sind erlaubt (alle anderen Apps, die Webseiten öffnen können, sind gesperrt).
const BROWSER_ERLAUBT = ['com.android.chrome'];

const YT_STUFEN = ['moderat', 'streng'];
const LISTE_ALLE_MS = 24 * 3600_000;
const PIHOLE_ALLE_MS = 6 * 3600_000;
const WACHE_AKTUELL_MS = 5 * 60_000;

const listeDatei = () => path.join(config.dataDir, 'fokus-schutz-liste.txt');

export function schutzDb() {
  const d = db();
  d.fokus ||= {};
  const s = (d.fokus.schutz ||= {});
  if (!YT_STUFEN.includes(s.youtube)) s.youtube = 'moderat';
  s.liste ||= { hash: '', anzahl: 0, zeit: 0, fehler: null };
  s.pihole ||= { zeit: 0, fehler: null, listen: 0, safesearch: 0 };
  s.verstoesse ||= [];
  return s;
}

// ---------- 18+-Liste für die Geräte ----------
let listeCache = null; // { hash, text }

export async function schutzListeLaden(erzwingen = false) {
  const s = schutzDb();
  if (!erzwingen && s.liste.hash && Date.now() - s.liste.zeit < LISTE_ALLE_MS && fs.existsSync(listeDatei())) return;
  try {
    const { res } = await holen(GERAETE_LISTE, { timeout: 60_000 });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const roh = await res.text();
    const domains = new Set();
    for (const z of roh.split('\n')) {
      const d = z.trim().toLowerCase();
      if (!d || d.startsWith('#')) continue;
      if (/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]{2,}$/.test(d)) domains.add(d);
    }
    if (domains.size < 1000) throw new Error(`Liste zu klein (${domains.size} Einträge)`);
    for (const d of SUCHMASCHINEN_GESPERRT) domains.add(d); // Suchmaschinen ohne SafeSearch gleich mitsperren
    const text = [...domains].sort().join('\n') + '\n';
    const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
    fs.writeFileSync(listeDatei(), text);
    listeCache = { hash, text };
    s.liste = { hash, anzahl: domains.size, zeit: Date.now(), fehler: null };
  } catch (e) {
    s.liste.fehler = e.message;
    s.liste.zeit = Date.now();
  }
  save();
}

/** Für GET /api/fokus/agent/schutzliste: eine Domain pro Zeile. */
export function schutzListe() {
  const s = schutzDb();
  if (listeCache && listeCache.hash === s.liste.hash) return listeCache;
  try {
    const text = fs.readFileSync(listeDatei(), 'utf8');
    listeCache = { hash: s.liste.hash, text };
    return listeCache;
  } catch { return null; }
}

// ---------- Was die Geräte bekommen ----------
export function schutzFuerGeraet() {
  const s = schutzDb();
  return {
    aktiv: true,
    dns: SCHUTZ_DNS.name,
    dnsV4: SCHUTZ_DNS.v4,
    dnsV6: SCHUTZ_DNS.v6,
    browserErlaubt: BROWSER_ERLAUBT,
    suchmaschinen: SUCHMASCHINEN_GESPERRT,
    youtube: s.youtube,
    liste: { hash: s.liste.hash, anzahl: s.liste.anzahl },
  };
}

// ---------- Rückmeldungen der Geräte ----------
const text = (x, n = 120) => (typeof x === 'string' ? x.slice(0, n) : '');

function gruendeAus(x) {
  return Array.isArray(x?.gruende) ? x.gruende.map((g) => text(g)).filter(Boolean).slice(0, 8) : [];
}

/** Gesamtzustand eines Geräts: Handy = Bericht der App, Windows = Agent (Wache läuft?) + Wache selbst. */
export function schutzStatus(g, nun = Date.now()) {
  const gruende = [];
  if (g.art === 'android') {
    if (!g.schutz) return { ok: null, gruende: ['Noch keine Meldung (App-Version 1.4 nötig)'] };
    if (g.schutz.ok === false) gruende.push(...(g.schutz.gruende || []));
  } else if (g.art === 'windows') {
    if (!g.schutzWache) return { ok: null, gruende: ['Schutz-Wache nicht eingerichtet'] };
    if (g.schutz?.wache === false) gruende.push('Schutz-Wache läuft nicht');
    if (g.schutzWache.ok === false) gruende.push(...(g.schutzWache.gruende || []));
    if (nun - g.schutzWache.zeit > WACHE_AKTUELL_MS && g.zuletzt && nun - g.zuletzt < WACHE_AKTUELL_MS) gruende.push('Schutz-Wache meldet sich nicht mehr');
  } else {
    return { ok: null, gruende: [] };
  }
  return { ok: gruende.length === 0, gruende };
}

function pruefenUndMelden(g, vorher) {
  const st = schutzStatus(g);
  const s = schutzDb();
  if (vorher === true && st.ok === false) {
    const grund = st.gruende.join(', ');
    s.verstoesse.push({ zeit: Date.now(), geraet: g.name, grund });
    if (s.verstoesse.length > 50) s.verstoesse.splice(0, s.verstoesse.length - 50);
    ereignis('warnung', `Fokus-Schutz auf «${g.name}» verletzt: ${grund}`);
    sofortMelden(`Fokus-Schutz auf «${g.name}» verletzt: ${grund}`, { art: 'fehler', schluessel: `fokus-schutz-${g.id}` }).catch(() => {});
  }
  g.schutzOk = st.ok;
}

/** Handy-App und Windows-Agent schicken ihren Teil im normalen Bericht mit. */
export function schutzAusBericht(g, x) {
  if (!x || typeof x !== 'object') return;
  const vorher = g.schutzOk;
  if (g.art === 'android') {
    g.schutz = {
      ok: x.ok === true,
      gruende: gruendeAus(x),
      dns: x.dns === true,
      admin: x.admin === true,
      liste: Math.max(0, Math.round(Number(x.liste) || 0)),
      zeit: Date.now(),
    };
  } else if (g.art === 'windows') {
    g.schutz = { wache: x.wache === true, zeit: Date.now() };
  }
  pruefenUndMelden(g, vorher);
}

/** Die Windows-Wache (läuft als SYSTEM) meldet sich über einen eigenen Weg. */
export function schutzWacheBericht(g, x) {
  if (g.art !== 'windows') return { fehler: 'Nur für Windows-Geräte', status: 400 };
  const vorher = g.schutzOk;
  g.schutzWache = {
    ok: x?.ok === true,
    gruende: gruendeAus(x),
    zurueckgesetzt: gruendeAus({ gruende: x?.zurueckgesetzt }),
    version: text(x?.version, 20),
    zeit: Date.now(),
  };
  if (g.schutzWache.zurueckgesetzt.length) {
    const s = schutzDb();
    const grund = `zurückgesetzt: ${g.schutzWache.zurueckgesetzt.join(', ')}`;
    s.verstoesse.push({ zeit: Date.now(), geraet: g.name, grund });
    if (s.verstoesse.length > 50) s.verstoesse.splice(0, s.verstoesse.length - 50);
    sofortMelden(`Fokus-Schutz auf «${g.name}» wurde verändert und wieder hergestellt (${g.schutzWache.zurueckgesetzt.join(', ')})`, { art: 'warnung', schluessel: `fokus-schutz-reset-${g.id}` }).catch(() => {});
  }
  pruefenUndMelden(g, vorher);
  save();
  return { ok: true, schutz: schutzFuerGeraet() };
}

// ---------- Einstellungen (nur strenger) ----------
export function schutzSetzen(b) {
  const s = schutzDb();
  if (b?.youtube !== undefined) {
    if (!YT_STUFEN.includes(b.youtube)) return { fehler: 'Unbekannte Stufe' };
    if (YT_STUFEN.indexOf(b.youtube) < YT_STUFEN.indexOf(s.youtube)) return { fehler: 'Der Schutz ist fest und lässt sich nur strenger stellen.', status: 403 };
    s.youtube = b.youtube;
  }
  save();
  schutzPihole(true).catch(() => {});
  return { ok: true };
}

// ---------- Pi-hole: Listen und SafeSearch ----------
const SAFESEARCH = [
  { ziel: 'forcesafesearch.google.com', namen: ['google.com', 'www.google.com', 'google.ch', 'www.google.ch', 'google.de', 'www.google.de', 'google.at', 'www.google.at'] },
  { ziel: 'strict.bing.com', namen: ['bing.com', 'www.bing.com'] },
  { ziel: 'safe.duckduckgo.com', namen: ['duckduckgo.com', 'www.duckduckgo.com'] },
  { ziel: 'YOUTUBE', namen: ['www.youtube.com', 'm.youtube.com', 'youtubei.googleapis.com', 'youtube.googleapis.com', 'www.youtube-nocookie.com'] },
];
const EIGENE_ZIELE = ['forcesafesearch.google.com', 'strict.bing.com', 'safe.duckduckgo.com', 'restrict.youtube.com', 'restrictmoderate.youtube.com'];
const gueltigV4 = (ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((x) => Number(x) <= 255);
const gueltigV6 = (ip) => /^[0-9a-f:]+$/i.test(ip) && ip.includes(':');
// Eigene Einträge erkennen: lokaler DNS-Eintrag auf ein SafeSearch-Ziel bzw. CNAME, der auf ein SafeSearch-Ziel zeigt
const istEigenerHost = (z) => EIGENE_ZIELE.includes(String(z).trim().split(/\s+/)[1]);
const istEigenerCname = (z) => EIGENE_ZIELE.includes(String(z).split(',')[1]?.trim());

// Pi-hole v6 erlaubt dnsmasq_lines nicht über die API, aber lokale DNS-Einträge und CNAMEs (wie in der Weboberfläche).
// Ein CNAME-Ziel muss Pi-hole lokal kennen – darum bekommt jedes SafeSearch-Ziel einen lokalen DNS-Eintrag.
async function safesearchEintraege(youtube) {
  const hosts = [];
  const cnames = [];
  for (const e of SAFESEARCH) {
    const ziel = e.ziel === 'YOUTUBE' ? (youtube === 'streng' ? 'restrict.youtube.com' : 'restrictmoderate.youtube.com') : e.ziel;
    const v4 = (await dns.resolve4(ziel).catch(() => [])).filter(gueltigV4);
    const v6 = (await dns.resolve6(ziel).catch(() => [])).filter(gueltigV6);
    if (!v4.length) continue; // ohne Adresse lieber gar nicht umleiten als DNS kaputt machen
    hosts.push(`${v4[0]} ${ziel}`);
    if (v6.length) hosts.push(`${v6[0]} ${ziel}`);
    for (const n of e.namen) cnames.push(`${n},${ziel}`);
  }
  return { hosts, cnames, dienste: new Set(hosts.map((h) => h.split(' ')[1])).size };
}

let piholeLaeuft = false;

export async function schutzPihole(erzwingen = false) {
  const s = schutzDb();
  if (piholeLaeuft) return;
  if (!erzwingen && Date.now() - s.pihole.zeit < PIHOLE_ALLE_MS) return;
  if (!config.pihole?.passwort) return;
  piholeLaeuft = true;
  try {
    // 1) Sperrlisten (18+ und verschlüsseltes DNS) eintragen
    const l = await piholeAnfrage('GET', '/lists');
    if (l.status !== 200) throw new Error(`Pi-hole Listen: HTTP ${l.status} ${l.json?.error?.message || ''}`.trim());
    const vorhanden = new Map((l.json?.lists || []).map((x) => [x.address, x]));
    let neu = 0;
    for (const adresse of PIHOLE_LISTEN) {
      const x = vorhanden.get(adresse);
      if (!x) {
        // Pi-hole v6 will den Typ als Query-Parameter, nicht im Body
        const r = await piholeAnfrage('POST', '/lists?type=block', { address: adresse, comment: LISTEN_KOMMENTAR, groups: [0], enabled: true });
        if (r.status >= 300) throw new Error(`Pi-hole Liste anlegen: HTTP ${r.status} ${r.json?.error?.message || ''}`.trim());
        neu++;
      } else if (!x.enabled) {
        const r = await piholeAnfrage('PUT', `/lists/${encodeURIComponent(adresse)}?type=block`, { comment: x.comment || LISTEN_KOMMENTAR, groups: x.groups?.length ? x.groups : [0], enabled: true });
        if (r.status >= 300) throw new Error(`Pi-hole Liste einschalten: HTTP ${r.status} ${r.json?.error?.message || ''}`.trim());
        neu++;
      }
    }
    if (neu) {
      // Gravity lädt die Listen; auf dem Pi kann das ein paar Minuten dauern.
      piholeAnfrage('POST', '/action/gravity', undefined, true, 600_000).catch(() => {});
      ereignis('info', `Fokus-Schutz: ${neu} Sperrliste(n) in Pi-hole eingetragen, Gravity läuft.`);
    }

    // 1b) Schutz-DNS erlauben: Die DoH-Sperrliste sperrt sonst auch family.adguard-dns.com – dann kann das Handy
    //     «Privates DNS» nicht auflösen und hat mit Tailscale gar kein Internet mehr.
    const erl = await piholeAnfrage('GET', '/domains/allow/exact');
    const erlaubt = new Set((erl.json?.domains || []).map((d) => d.domain));
    for (const d of SCHUTZ_DNS_NAMEN) {
      if (erlaubt.has(d)) continue;
      const r = await piholeAnfrage('POST', '/domains/allow/exact', { domain: d, comment: LISTEN_KOMMENTAR, groups: [0], enabled: true });
      if (r.status >= 300 && r.status !== 409) throw new Error(`Pi-hole Ausnahme ${d}: HTTP ${r.status} ${r.json?.error?.message || ''}`.trim());
    }

    // 2) SafeSearch-Umleitung (lokale DNS-Einträge + CNAMEs): nur ändern, wenn sich etwas geändert hat
    const soll = await safesearchEintraege(s.youtube);
    const c = await piholeAnfrage('GET', '/config/dns');
    if (c.status !== 200) throw new Error(`Pi-hole Einstellungen: HTTP ${c.status} ${c.json?.error?.message || ''}`.trim());
    const istHosts = Array.isArray(c.json?.config?.dns?.hosts) ? c.json.config.dns.hosts : [];
    const istCnames = Array.isArray(c.json?.config?.dns?.cnameRecords) ? c.json.config.dns.cnameRecords : [];
    const gleich = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    if (soll.hosts.length && (!gleich(istHosts.filter(istEigenerHost), soll.hosts) || !gleich(istCnames.filter(istEigenerCname), soll.cnames))) {
      const neu = {
        hosts: [...istHosts.filter((z) => !istEigenerHost(z)), ...soll.hosts],
        cnameRecords: [...istCnames.filter((z) => !istEigenerCname(z)), ...soll.cnames],
      };
      const r = await piholeAnfrage('PATCH', '/config', { config: { dns: neu } }, true, 30_000);
      if (r.status >= 300) throw new Error(`SafeSearch in Pi-hole: HTTP ${r.status} ${r.json?.error?.message || ''}`.trim());
      ereignis('info', `Fokus-Schutz: SafeSearch-Umleitung in Pi-hole gesetzt (YouTube ${s.youtube}).`);
    }

    s.pihole = { zeit: Date.now(), fehler: null, listen: PIHOLE_LISTEN.length, safesearch: soll.dienste };
  } catch (e) {
    s.pihole = { ...s.pihole, zeit: Date.now(), fehler: e.message };
  } finally {
    piholeLaeuft = false;
    save();
  }
}

// ---------- Für die Oberfläche ----------
export function schutzZustand(geraete) {
  const s = schutzDb();
  return {
    youtube: s.youtube,
    dns: SCHUTZ_DNS.name,
    liste: s.liste,
    pihole: s.pihole,
    suchmaschinen: SUCHMASCHINEN_GESPERRT.length,
    browserErlaubt: BROWSER_ERLAUBT,
    verstoesse: s.verstoesse.slice(-10).reverse(),
    geraete: geraete.filter((g) => g.art === 'android' || g.art === 'windows').map((g) => {
      const st = schutzStatus(g);
      return {
        id: g.id, name: g.name, art: g.art, ok: st.ok, gruende: st.gruende,
        zeit: g.art === 'windows' ? g.schutzWache?.zeit || null : g.schutz?.zeit || null,
        liste: g.schutz?.liste ?? null,
        admin: g.schutz?.admin ?? null,
      };
    }),
  };
}

// Hintergrund (stündlich aus fokusLauf): Liste aktualisieren, Pi-hole abgleichen.
let ersterLauf = true;
export async function schutzLauf() {
  await schutzListeLaden();
  // Nach jedem Neustart (z. B. Update) sofort abgleichen, nicht erst nach 6 Stunden
  await schutzPihole(ersterLauf);
  ersterLauf = false;
}
