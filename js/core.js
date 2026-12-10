// Jádro: úložiště událostí, synchronizace se serverem, čas a výpočet výsledků.
// Všechny zápisy jsou neměnné události (append-only). Díky tomu se dají bezpečně
// slučovat z více telefonů, i když byly chvíli offline.

// Výchozí server SVoČR (Google Apps Script). V Nastavení jde změnit.
export const DEFAULT_API = 'https://script.google.com/macros/s/AKfycbzikAnoRVVkZx7RCyO_BrAxY4TSITds8EZMy_mztgWrLh8oUDIRC9Vgath0A_aZKF8s/exec';
const LS_EV = 'svm.events';
const LS_OUT = 'svm.outbox';
const LS_CFG = 'svm.cfg';
const LS_CUR = 'svm.cursor';

export const DISCS = { slalom: 'Slalom', sprint: 'Sprint', sjezd: 'Sjezd' };
export const GATES = 10;
export const CATS = [
  [1, 10, 'Muži'], [11, 19, 'Ženy'], [20, 29, 'Junioři'], [30, 39, 'Juniorky'],
  [51, 59, 'Starší žáci'], [60, 69, 'Mladší žáci'],
];
export const ADMIN_TYPES = ['race', 'race.del', 'startlist'];
// Kdo smí zápis odeslat: 'cas' = startér/cílař/mezičasy, 'branky' = brankoví rozhodčí, 'admin' = správce
export function roleOf(type) {
  if (ADMIN_TYPES.includes(type)) return 'admin';
  if (type === 'pen') return 'branky';
  return 'cas';
}
export const pins = () => ({ cas: cfg.pinCas || '', branky: cfg.pinBranky || '' });
const TOL = 1.5; // s – tolerance shody cílařů
const ON_COURSE_MAX = 3 * 3600 * 1000;

function load(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function save(k, v) { localStorage.setItem(k, JSON.stringify(v)); }

export const cfg = Object.assign({ api: DEFAULT_API, pinCas: '', pinBranky: '', who: '', admin: '', offset: 0, offsetErr: null, offsetAt: 0, race: '', dev: '' }, load(LS_CFG, {}));
if (!cfg.dev) cfg.dev = uid();
if (cfg.pin != null) { if (!cfg.pinCas) cfg.pinCas = cfg.pin; delete cfg.pin; } // starší verze měla jeden PIN
export function saveCfg() { save(LS_CFG, cfg); }
saveCfg();

let events = load(LS_EV, {});
let outbox = load(LS_OUT, []);
let cursor = load(LS_CUR, 0);
const listeners = new Set();
export const status = { online: navigator.onLine, syncing: false, lastSync: 0, error: '', pinNeed: {} };

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } }); }
function persist() { save(LS_EV, events); save(LS_OUT, outbox); save(LS_CUR, cursor); }

// ---------- čas ----------
export const now = () => Date.now() + (cfg.offset || 0);

export async function timeSync() {
  if (!cfg.api) return;
  let best = null;
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const r = await apiGet({ a: 'time' });
    const t1 = Date.now();
    const rtt = t1 - t0;
    if (!best || rtt < best.rtt) best = { rtt, off: r.now - (t0 + t1) / 2 };
  }
  cfg.offset = Math.round(best.off);
  cfg.offsetErr = Math.round(best.rtt / 2);
  cfg.offsetAt = Date.now();
  saveCfg(); emit();
}

// ---------- události ----------
export function allEvents() { return Object.values(events); }

export function addEvent(type, data) {
  const ev = Object.assign({ id: uid(), type, at: now(), who: cfg.who || '', dev: cfg.dev }, data);
  if (type === 'race') ev.race = ev.id;
  if (type === 'del') ev.role = roleOf(events[ev.ref] ? events[ev.ref].type : 'start');
  events[ev.id] = ev;
  outbox.push(ev.id);
  persist(); emit();
  sync();
  return ev;
}

export function importEvents(list) {
  let n = 0;
  for (const ev of list) {
    if (!ev || !ev.id || !ev.type || events[ev.id]) continue;
    events[ev.id] = ev; outbox.push(ev.id); n++;
  }
  persist(); emit(); sync();
  return n;
}
export function exportEvents() { return allEvents().sort((a, b) => a.at - b.at); }
export function pendingCount() { return outbox.length; }
export function resetLocal() { events = {}; outbox = []; cursor = 0; persist(); emit(); }

// ---------- server (Google Apps Script) ----------
async function apiGet(params) {
  const u = new URL(cfg.api);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { cache: 'no-store' });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}
// Ověří PIN role na serveru. Bez spojení vrátí null (nevíme).
export async function checkPin(role, pin) {
  if (!cfg.api) return true;
  try { await apiPost({ a: 'checkPin', role, pin }); return true; }
  catch (e) {
    if (e instanceof TypeError) return null;           // bez spojení
    if (/Neznámá akce/.test(e.message)) return true;   // starší server bez oddělených PINů
    return false;
  }
}
export async function apiPost(body) {
  // text/plain = "simple request", Apps Script tak nepotřebuje CORS preflight
  const r = await fetch(cfg.api, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}

let syncP = null;
export function sync() {
  if (!cfg.api) return Promise.resolve();
  if (syncP) return syncP;
  syncP = (async () => {
    status.syncing = true; emit();
    try {
      let pushErr = null;
      while (outbox.length) {
        const ids = outbox.slice(0, 100);
        const batch = ids.map(id => events[id]).filter(Boolean);
        const r = await apiPost({ a: 'push', pins: pins(), admin: cfg.admin, events: batch });
        const done = new Set(r.done || ids);
        outbox = outbox.filter(id => !done.has(id));
        persist();
        const rej = r.rejected || {};
        if (Object.keys(rej).length) {
          for (const role of Object.keys(rej)) status.pinNeed[role] = true;
          pushErr = new Error(rej.admin ? 'Špatný kód správce' : 'Špatný PIN – zápisy čekají v telefonu');
          break;
        }
      }
      for (let guard = 0; guard < 50; guard++) {
        const r = await apiGet({ a: 'pull', since: cursor });
        for (const ev of r.events) events[ev.id] = ev;
        cursor = r.cursor;
        persist();
        if (!r.more) break;
      }
      status.online = true;
      if (pushErr) throw pushErr;
      status.error = ''; status.pinNeed = {}; status.lastSync = Date.now();
      if (!cfg.offsetAt || Date.now() - cfg.offsetAt > 10 * 60 * 1000) await timeSync().catch(() => {});
    } catch (e) {
      status.error = String(e.message || e);
    } finally {
      status.syncing = false; syncP = null; emit();
    }
  })();
  return syncP;
}
window.addEventListener('online', () => { status.online = true; sync(); emit(); });
window.addEventListener('offline', () => { status.online = false; emit(); });

// ---------- odvozený stav ----------
export function races() {
  const del = new Set();
  const list = [];
  for (const ev of allEvents()) {
    if (ev.type === 'race') list.push(ev);
    if (ev.type === 'race.del') del.add(ev.ref);
  }
  return list.filter(r => !del.has(r.id)).sort((a, b) => b.at - a.at).map(r => ({ id: r.id, name: r.name, at: r.at }));
}

// Kategorie: ze startovky (import CSV), jinak podle startovního čísla
export function catOf(n, st) {
  const c = st && st.crews && st.crews.get(String(n));
  if (c && c.cat) return c.cat;
  n = +n;
  for (const [a, b, name] of CATS) if (n >= a && n <= b) return name;
  return 'Ostatní';
}
export const runKey = (disc, round, crew) => `${disc}|${round}|${crew}`;

const byAt = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);

export function derive(raceId) {
  const evs = allEvents().filter(e => e.race === raceId).sort(byAt);
  const deleted = new Set(evs.filter(e => e.type === 'del').map(e => e.ref));
  const live = evs.filter(e => !deleted.has(e.id));
  const st = {
    race: races().find(r => r.id === raceId) || null,
    crews: new Map(), closed: false, runs: new Map(), starts: [], finishes: [], unassigned: [],
    pens: new Map(), dnfs: [], splits: [], fixes: [], ivplan: null,
  };
  for (const e of live) {
    if (e.type === 'startlist') { st.crews = new Map(e.crews.map(c => [String(c.n), c])); }
    if (e.type === 'ivplan') st.ivplan = e;
    if (e.type === 'close') st.closed = true;
    if (e.type === 'reopen') st.closed = false;
  }
  // starty – poslední platný start posádky v daném kole
  for (const e of live.filter(e => e.type === 'start')) {
    for (const c of e.crews) {
      const k = runKey(e.disc, e.round, c);
      st.runs.set(k, { key: k, disc: e.disc, round: e.round, crew: String(c), start: e.t, startEv: e, finishes: [], dnf: null, fix: null, split: null });
      st.starts.push({ ev: e, crew: String(c) });
    }
  }
  const runForCrewAt = (crew, t) => {
    let best = null;
    for (const r of st.runs.values()) if (r.crew === String(crew) && r.start <= t && (!best || r.start > best.start)) best = r;
    return best;
  };
  // dodatečné přiřazení čísla k "STOP bez čísla"
  const assign = new Map();
  for (const e of live.filter(e => e.type === 'assign')) assign.set(e.ref, e);
  for (const e of live.filter(e => e.type === 'finish')) {
    const a = assign.get(e.id);
    const crew = a ? a.crew : e.crew;
    const f = { ev: e, t: e.t, crew: crew ? String(crew) : '', who: e.who, dev: e.dev, assignEv: a || null };
    st.finishes.push(f);
    if (!crew) { st.unassigned.push(f); continue; }
    let run = null;
    const disc = a ? a.disc : e.disc, round = a ? a.round : e.round;
    if (disc && round) run = st.runs.get(runKey(disc, round, crew));
    if (!run) run = runForCrewAt(crew, e.t);
    if (run) { f.run = run.key; run.finishes.push(f); }
  }
  for (const e of live.filter(e => e.type === 'dnf')) {
    const r = st.runs.get(runKey(e.disc, e.round, e.crew)); if (r) r.dnf = e; st.dnfs.push(e);
  }
  for (const e of live.filter(e => e.type === 'fix')) {
    const r = st.runs.get(runKey(e.disc, e.round, e.crew)); if (r) r.fix = e; st.fixes.push(e);
  }
  for (const e of live.filter(e => e.type === 'split')) {
    const r = st.runs.get(runKey('sjezd', e.round || 1, e.crew)) || runForCrewAt(e.crew, e.t);
    if (r) { r.split = e; } st.splits.push(e);
  }
  for (const e of live.filter(e => e.type === 'pen')) st.pens.set(`${e.round}|${e.crew}|${e.gate}`, e);

  for (const r of st.runs.values()) computeRun(r);
  return st;
}

export function computeRun(r) {
  // jeden zápis na cílaře (poslední)
  const per = new Map();
  for (const f of r.finishes) per.set(f.dev + '|' + f.who, f);
  const fs = [...per.values()].sort((a, b) => a.t - b.t);
  r.judges = fs;
  r.n = fs.length;
  r.spread = fs.length > 1 ? (fs[fs.length - 1].t - fs[0].t) / 1000 : 0;
  let used = fs;
  if (fs.length >= 3) {
    const ts = fs.map(f => f.t).sort((a, b) => a - b);
    const med = ts[Math.floor(ts.length / 2)];
    used = fs.filter(f => Math.abs(f.t - med) <= TOL * 1000);
    if (!used.length) used = fs;
  }
  r.used = used.length;
  r.finish = used.length ? used.reduce((s, f) => s + f.t, 0) / used.length : null;
  r.time = r.finish != null ? Math.max(0, (r.finish - r.start) / 1000) : null;
  if (r.fix) r.time = r.fix.sec;
  r.done = r.time != null || !!r.dnf;
  return r;
}

// Intervalový start: plán sdílí startér všem (monitor startu). Časy slotů se počítají
// deterministicky z t0, intervalu a pořadí; prázdný slot ('') = přeskočená posádka.
export function ivSchedule(plan, st) {
  const out = [];
  let t = plan.t0, prev = null;
  plan.order.forEach((crew, i) => {
    let newCat = false;
    if (i > 0) {
      newCat = !!(crew && prev && catOf(crew, st) !== catOf(prev, st));
      t += (newCat ? Math.max(plan.cat || 0, plan.int) : plan.int) * 1000;
    }
    const run = crew ? st.runs.get(runKey(plan.disc, plan.round, crew)) : null;
    out.push({ i, crew, t, newCat, started: !!run, startedAt: run ? run.start : null });
    if (crew) prev = crew;
  });
  return out;
}

export function penOf(st, round, crew) {
  let sum = 0, cnt = 0, touches = 0;
  const gates = [];
  for (let g = 1; g <= GATES; g++) {
    const p = st.pens.get(`${round}|${crew}|${g}`);
    gates.push(p ? p.v : null);
    if (p) { sum += +p.v; cnt++; if (+p.v === 5) touches++; }
  }
  return { sum, cnt, touches, gates };
}

export function onCourse(st, disc) {
  const t = now();
  return [...st.runs.values()]
    .filter(r => (!disc || r.disc === disc) && !r.done && r.start <= t + 60000 && t - r.start < ON_COURSE_MAX)
    .sort((a, b) => a.start - b.start);
}

// Výsledkové tabulky podle disciplíny a kategorie
export function results(st, disc) {
  const crews = new Map();
  for (const r of st.runs.values()) {
    if (r.disc !== disc) continue;
    if (!crews.has(r.crew)) crews.set(r.crew, { crew: r.crew, rounds: {} });
    crews.get(r.crew).rounds[r.round] = r;
  }
  const rows = [];
  for (const c of crews.values()) {
    const info = st.crews.get(c.crew) || {};
    const row = { crew: c.crew, name: info.name || '', members: info.members || [], cat: catOf(c.crew, st), r: {}, total: null, dnf: false, partial: false };
    for (const rd of [1, 2]) {
      const r = c.rounds[rd];
      if (!r) continue;
      const pen = disc === 'slalom' ? penOf(st, rd, c.crew) : null;
      const tot = r.dnf ? null : (r.time != null ? r.time + (pen ? pen.sum : 0) : null);
      row.r[rd] = { time: r.time, pen: pen ? pen.sum : null, total: tot, dnf: !!r.dnf, spread: r.spread, n: r.n, split: r.split ? (r.split.t - r.start) / 1000 : null };
    }
    const vals = Object.values(row.r);
    if (disc === 'sprint') {
      if (vals.some(v => v.dnf)) row.dnf = true;
      else if (vals.length && vals.every(v => v.total != null)) { row.total = vals.reduce((s, v) => s + v.total, 0); row.partial = vals.length < 2; }
    } else {
      const ok = vals.filter(v => v.total != null).map(v => v.total);
      if (ok.length) row.total = Math.min(...ok); else if (vals.some(v => v.dnf)) row.dnf = true;
    }
    rows.push(row);
  }
  const cats = new Map();
  for (const row of rows) { if (!cats.has(row.cat)) cats.set(row.cat, []); cats.get(row.cat).push(row); }
  const custom = [...new Set([...st.crews.values()].map(c => c.cat).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'cs'));
  const order = [...custom, ...CATS.map(c => c[2]), 'Ostatní'];
  const out = [];
  for (const name of order) {
    const list = cats.get(name); if (!list) continue;
    list.sort((a, b) => {
      // částečné výsledky sprintu (jen 1 kolo) za kompletními
      const ka = a.total == null ? 2 : (a.partial ? 1 : 0), kb = b.total == null ? 2 : (b.partial ? 1 : 0);
      return ka - kb || (a.total ?? 0) - (b.total ?? 0) || (+a.crew - +b.crew);
    });
    let place = 0;
    list.forEach(r => { r.place = r.total != null && !r.partial ? ++place : null; });
    out.push({ cat: name, rows: list });
  }
  return out;
}

// ---------- formátování ----------
export function fmtSec(s, dec = 2) {
  if (s == null || isNaN(s)) return '–';
  const neg = s < 0; s = Math.abs(s);
  s = Math.round(s * 10 ** dec) / 10 ** dec;
  const m = Math.floor(s / 60), sec = s - m * 60;
  const ss = sec.toFixed(dec).padStart(dec ? 3 + dec : 2, '0');
  return ((neg ? '-' : '') + (m ? `${m}:${ss}` : ss.replace(/^0(?=\d)/, ''))).replace('.', ',');
}
export function fmtClock(t, dec = 1) {
  const d = new Date(t);
  const p = n => String(n).padStart(2, '0');
  let s = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  if (dec) s += ',' + String(Math.floor(d.getMilliseconds() / (dec === 1 ? 100 : 10))).padStart(dec, '0');
  return s;
}
// Jednoduchý CSV parser (uvozovky, čárky)
export function parseCsvLine(line, sep = ',') {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

// Export startovky ze závodního systému SVoČR:
// pořadí,0,"P5 - Ji","název posádky","Příjmení Jméno [rr]#…",oddíly,00:00:00,00:00:00
const SVOCR_ROW = /^\s*\d+\s*,\s*\d+\s*,/;

export function parseStartlist(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length && lines.filter(l => SVOCR_ROW.test(l)).length >= lines.length / 2) {
    // čísla posádek = pořadí v souboru (odpovídá pořadí startu), kategorie ze souboru
    const out = [];
    for (const l of lines) {
      if (!SVOCR_ROW.test(l)) continue;
      const f = parseCsvLine(l);
      const members = (f[4] || '').split('#').map(m => m.replace(/\s*\[\d*\]\s*$/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
      out.push({ n: String(out.length + 1), name: f[3] || '', members: members.slice(0, 6), cat: (f[2] || '').trim(), ord: f[0], club: f[5] || '' });
    }
    return out;
  }
  const out = [];
  for (const l of lines) {
    let parts = l.split(/[;\t]/).map(s => s.trim());
    if (parts.length === 1) { const m = l.match(/^(\d+)\s+(.*)$/); parts = m ? [m[1], m[2]] : [l]; }
    const n = parts[0].replace(/\D/g, '');
    if (!n) continue;
    out.push({ n, name: parts[1] || '', members: parts.slice(2, 7).filter(Boolean) });
  }
  return out;
}

// Soubor startovky: UTF-8, jinak Windows-1250 (export z Excelu / závodního programu)
export async function readTextFile(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\ufeff/, ''); }
  catch { return new TextDecoder('windows-1250').decode(buf); }
}
