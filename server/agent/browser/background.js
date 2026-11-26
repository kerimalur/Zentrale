// Fokus-Erweiterung: zählt die Zeit pro Webseite (nur im vordersten, aktiven Browserfenster) und meldet sie an die Zentrale.
// Fokus-Schutz: sperrt 18+-Seiten und Suchmaschinen ohne SafeSearch (Liste kommt von der Zentrale, wirkt auch ohne Tailscale).
importScripts('config.js');

const LEERLAUF_SEK = 120;
let aktuell = null; // { domain, seit }

function domainVon(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    let h = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, '');
    if (/^[\d.]+$/.test(h) || h === 'localhost') return h;
    const teile = h.split('.');
    if (teile.length <= 2) return h;
    const zwei = ['co', 'com', 'org', 'net', 'gov', 'ac'].includes(teile[teile.length - 2]) && teile[teile.length - 1].length === 2;
    return teile.slice(zwei ? -3 : -2).join('.');
  } catch { return null; }
}

async function puffer() { return (await chrome.storage.local.get('puffer')).puffer || {}; }

async function vorne() {
  try {
    if ((await chrome.idle.queryState(LEERLAUF_SEK)) !== 'active') return null;
    const f = await chrome.windows.getLastFocused();
    if (!f || !f.focused) return null;
    const [tab] = await chrome.tabs.query({ active: true, windowId: f.id });
    return tab && tab.url ? domainVon(tab.url) : null;
  } catch { return null; }
}

// Zeit seit dem letzten Stand verbuchen, dann neuen Stand ermitteln.
async function abrechnen() {
  const jetzt = Date.now();
  if (aktuell) {
    const sek = Math.round((jetzt - aktuell.seit) / 1000);
    if (sek > 0 && sek < 3600) {
      const p = await puffer();
      p[aktuell.domain] = (p[aktuell.domain] || 0) + sek;
      await chrome.storage.local.set({ puffer: p });
    }
  }
  const d = await vorne();
  aktuell = d ? { domain: d, seit: jetzt } : null;
}

async function senden() {
  await abrechnen();
  const p = await puffer();
  const eintraege = Object.entries(p).map(([name, sek]) => ({ art: 'web', name, sek }));
  if (!eintraege.length) return;
  try {
    const r = await fetch(CONFIG.adresse + '/api/fokus/agent/bericht', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CONFIG.token },
      body: JSON.stringify({ version: 'browser-1.0', eintraege }),
    });
    if (r.ok) await chrome.storage.local.set({ puffer: {} });
  } catch {}
}

// ---------- Fokus-Schutz ----------
let schutzSet = null;
const GESPERRT = chrome.runtime.getURL('gesperrt.html');

async function schutzSetLaden() {
  if (schutzSet) return schutzSet;
  const { schutzListe } = await chrome.storage.local.get('schutzListe');
  schutzSet = new Set(String(schutzListe || '').split('\n').filter(Boolean));
  return schutzSet;
}

async function schutzListeHolen() {
  try {
    const { schutzHash, schutzZeit } = await chrome.storage.local.get(['schutzHash', 'schutzZeit']);
    if (schutzHash && Date.now() - (schutzZeit || 0) < 6 * 3600_000) return;
    const r = await fetch(CONFIG.adresse + '/api/fokus/agent/schutzliste', { headers: { Authorization: 'Bearer ' + CONFIG.token } });
    if (!r.ok) return;
    const hash = r.headers.get('X-Hash') || '';
    const text = await r.text();
    if (text.length < 1000) return;
    await chrome.storage.local.set({ schutzListe: text, schutzHash: hash, schutzZeit: Date.now() });
    schutzSet = new Set(text.split('\n').filter(Boolean));
  } catch {}
}

function hostVon(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname.toLowerCase().replace(/\.$/, '');
  } catch { return null; }
}

async function istGesperrt(url) {
  const h = hostVon(url);
  if (!h) return false;
  const set = await schutzSetLaden();
  const teile = h.split('.');
  for (let i = 0; i < teile.length - 1; i++) if (set.has(teile.slice(i).join('.'))) return true;
  return false;
}

async function pruefen(tabId, url) {
  if (url && !url.startsWith(GESPERRT) && (await istGesperrt(url))) {
    try { await chrome.tabs.update(tabId, { url: GESPERRT }); } catch {}
  }
}

chrome.tabs.onUpdated.addListener((id, info, tab) => { if (info.url) pruefen(id, info.url); else if (info.status === 'loading' && tab?.url) pruefen(id, tab.url); });
chrome.alarms.create('schutzliste', { periodInMinutes: 60 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'schutzliste') schutzListeHolen(); });
chrome.runtime.onStartup.addListener(schutzListeHolen);
chrome.runtime.onInstalled.addListener(schutzListeHolen);

chrome.idle.setDetectionInterval(LEERLAUF_SEK);
chrome.tabs.onActivated.addListener(abrechnen);
chrome.tabs.onUpdated.addListener((id, info) => { if (info.url || info.status === 'complete') abrechnen(); });
chrome.windows.onFocusChanged.addListener(abrechnen);
chrome.idle.onStateChanged.addListener(abrechnen);
chrome.alarms.create('senden', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'senden') senden(); });
chrome.runtime.onStartup.addListener(abrechnen);
chrome.runtime.onInstalled.addListener(abrechnen);
