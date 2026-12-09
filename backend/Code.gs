/**
 * Měření času SVoČR – server (Google Apps Script)
 *
 * Server jen ukládá a rozesílá zápisy (události) z telefonů. Výsledky počítá
 * aplikace v telefonu. Data jsou v Google Tabulce, ke které je skript vázaný:
 *   list "Události" – každý zápis jeden řádek (pořadí, id, JSON, čas serveru)
 *   list "Nastavení" – PIN pro rozhodčí a ADMIN kód správce
 *
 * Nasazení: viz README.md v repozitáři.
 */

const SHEET_EV = 'Události';
const SHEET_CFG = 'Nastavení';
const ADMIN_TYPES = ['race', 'race.del', 'startlist'];
const PULL_LIMIT = 1500;
const EXPORT_FOLDER = 'Měření SVoČR';

/**
 * Tabulka s daty. Funguje, ať je skript vázaný na tabulku (Rozšíření → Apps Script),
 * nebo samostatný (script.google.com) – pak si tabulku založí sám a pamatuje si její ID.
 */
function ss_() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('DATA_SS');
  if (id) { try { return SpreadsheetApp.openById(id); } catch (err) {} }
  // zámek: při prvním spuštění může přijít víc požadavků najednou
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const id2 = props.getProperty('DATA_SS');
    if (id2) { try { return SpreadsheetApp.openById(id2); } catch (err) {} }
    return createDataSs_(props);
  } finally { lock.releaseLock(); }
}

function createDataSs_(props) {
  const ss = SpreadsheetApp.create('Měření SVoČR – data');
  const folders = DriveApp.getFoldersByName(EXPORT_FOLDER);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(EXPORT_FOLDER);
  DriveApp.getFileById(ss.getId()).moveTo(folder);
  props.setProperty('DATA_SS', ss.getId());
  return ss;
}

function setup() {
  const ss = ss_();
  let ev = ss.getSheetByName(SHEET_EV);
  if (!ev) {
    ev = ss.insertSheet(SHEET_EV);
    ev.appendRow(['seq', 'id', 'json', 'server_at']);
    ev.setFrozenRows(1);
  }
  let c = ss.getSheetByName(SHEET_CFG);
  if (!c) {
    c = ss.insertSheet(SHEET_CFG);
    c.getRange(1, 1, 3, 2).setValues([['klíč', 'hodnota'], ['PIN', ''], ['ADMIN', String(Math.floor(100000 + Math.random() * 900000))]]);
    c.getRange('B:B').setNumberFormat('@');
  }
  const def = ss.getSheetByName('List 1') || ss.getSheetByName('Sheet1');
  if (def && ss.getSheets().length > 2) ss.deleteSheet(def);
  const msg = 'Hotovo. Data: ' + ss.getUrl() + ' – kód správce je na listu Nastavení (řádek ADMIN): ' + getCfg_('ADMIN');
  Logger.log(msg);
  return msg;
}

function ensure_() {
  const ss = ss_();
  if (!ss.getSheetByName(SHEET_EV) || !ss.getSheetByName(SHEET_CFG)) setup();
}

function getCfg_(key) {
  const sh = ss_().getSheetByName(SHEET_CFG);
  const vals = sh.getDataRange().getValues();
  for (const r of vals) if (String(r[0]).trim().toUpperCase() === key) return String(r[1]).trim();
  return '';
}
function setCfg_(key, value) {
  const sh = ss_().getSheetByName(SHEET_CFG);
  const vals = sh.getDataRange().getValues();
  for (let i = 0; i < vals.length; i++) if (String(vals[i][0]).trim().toUpperCase() === key) { sh.getRange(i + 1, 2).setValue(value); return; }
  sh.appendRow([key, value]);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    ensure_();
    if (p.a === 'time') return json_({ now: Date.now() });
    if (p.a === 'pull') return json_(pull_(+p.since || 0));
    return json_({ ok: true, app: 'svocr-mereni-casu', now: Date.now() });
  } catch (err) {
    return json_({ error: String(err.message || err) });
  }
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ error: 'Neplatný požadavek' }); }
  try {
    ensure_();
    if (body.a === 'push') return json_(push_(body));
    if (body.a === 'checkAdmin') { checkAdmin_(body.admin); return json_({ ok: true }); }
    if (body.a === 'setPin') { checkAdmin_(body.admin); setCfg_('PIN', body.pin || ''); return json_({ ok: true }); }
    if (body.a === 'export') { checkPin_(body.pin); return json_(exportRace_(body)); }
    return json_({ error: 'Neznámá akce' });
  } catch (err) {
    return json_({ error: String(err.message || err) });
  }
}

function checkPin_(pin) {
  const want = getCfg_('PIN');
  if (want && String(pin || '') !== want) throw new Error('Kód už neplatí, zadej nový PIN.');
}
function checkAdmin_(code) {
  const want = getCfg_('ADMIN');
  if (!want || String(code || '') !== want) throw new Error('Špatný kód správce.');
}

function push_(body) {
  const events = (body.events || []).filter(ev => ev && ev.id && ev.type);
  if (!events.length) return { ok: true, accepted: 0, now: Date.now() };
  checkPin_(body.pin);
  if (events.some(ev => ADMIN_TYPES.indexOf(ev.type) >= 0)) checkAdmin_(body.admin);

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = ss_().getSheetByName(SHEET_EV);
    const last = sh.getLastRow();
    const have = new Set(last > 1 ? sh.getRange(2, 2, last - 1, 1).getValues().map(r => r[0]) : []);
    const serverAt = Date.now();
    const rows = [];
    let seq = last; // seq = číslo řádku - 1
    for (const ev of events) {
      if (have.has(ev.id)) continue;
      have.add(ev.id);
      rows.push([++seq, ev.id, JSON.stringify(ev), serverAt]);
    }
    if (rows.length) {
      sh.getRange(last + 1, 1, rows.length, 4).setNumberFormat('@').setValues(rows);
    }
    return { ok: true, accepted: rows.length, now: Date.now() };
  } finally {
    lock.releaseLock();
  }
}

function pull_(since) {
  const sh = ss_().getSheetByName(SHEET_EV);
  const last = sh.getLastRow();
  const first = since + 2; // řádek 1 je hlavička, seq n je na řádku n+1
  if (first > last) return { events: [], cursor: since, more: false, now: Date.now() };
  const n = Math.min(PULL_LIMIT, last - first + 1);
  const vals = sh.getRange(first, 3, n, 1).getValues();
  const events = [];
  for (const r of vals) { try { events.push(JSON.parse(r[0])); } catch (err) {} }
  const cursor = since + n;
  return { events, cursor, more: cursor < last - 1, now: Date.now() };
}

/** Uloží výsledkové tabulky (spočítané v aplikaci) do tabulky "Výsledky – název závodu". */
function exportRace_(body) {
  const name = 'Výsledky – ' + String(body.name || body.race).slice(0, 80);
  const props = PropertiesService.getScriptProperties();
  const key = 'export_' + body.race;
  let ss = null;
  const id = props.getProperty(key);
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (err) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create(name);
    const folders = DriveApp.getFoldersByName(EXPORT_FOLDER);
    const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(EXPORT_FOLDER);
    DriveApp.getFileById(ss.getId()).moveTo(folder);
    props.setProperty(key, ss.getId());
  }
  const tables = body.tables || {};
  for (const sheetName of Object.keys(tables)) {
    const rows = tables[sheetName];
    let sh = ss.getSheetByName(sheetName) || ss.insertSheet(sheetName);
    sh.clear();
    if (!rows.length) continue;
    const w = Math.max.apply(null, rows.map(r => r.length));
    const norm = rows.map(r => { const x = r.slice(); while (x.length < w) x.push(''); return x; });
    sh.getRange(1, 1, norm.length, w).setNumberFormat('@').setValues(norm);
    sh.getRange(1, 1, 1, w).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.autoResizeColumns(1, w);
  }
  const def = ss.getSheetByName('List 1') || ss.getSheetByName('Sheet1');
  if (def && ss.getSheets().length > 1) ss.deleteSheet(def);
  return { ok: true, url: ss.getUrl() };
}
