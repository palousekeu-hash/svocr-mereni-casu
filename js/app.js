import {
  cfg, saveCfg, status, onChange, addEvent, sync, timeSync, races, derive, onCourse, results, penOf,
  DISCS, GATES, catOf, fmtSec, fmtClock, now, parseStartlist, pendingCount, exportEvents, importEvents, readTextFile, ivSchedule,
  resetLocal, apiPost, checkPin, pins,
} from './core.js?v=0.5.1';

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const main = $('#main');

const ROLES = {
  start: { title: 'Startér', icon: '▶' },
  cil: { title: 'Cílař', icon: '■' },
  branky: { title: 'Brankový rozhodčí', icon: '⛳' },
  mez: { title: 'Mezičasy', icon: '◐' },
  vysledky: { title: 'Výsledky', icon: '☰' },
  tv: { title: 'Monitor výsledků', icon: '▣' },
  startmon: { title: 'Monitor startu', icon: '⏱' },
  admin: { title: 'Správce', icon: '⚙' },
  nastaveni: { title: 'Nastavení', icon: '✎' },
};

let view = null; // { update(st), destroy() }
let ui = JSON.parse(sessionStorage.getItem('svm.ui') || '{}');
const saveUi = () => sessionStorage.setItem('svm.ui', JSON.stringify(ui));
ui.disc ||= 'slalom'; ui.round ||= 1;

// ---------- pomocné ----------
function toast(msg, bad) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '');
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}
function vibrate(ms = 40) { try { navigator.vibrate && navigator.vibrate(ms); } catch {} }
let actx = null;
function beep(freq = 880, dur = 0.15) {
  try {
    actx ||= new (window.AudioContext || window.webkitAudioContext)();
    const o = actx.createOscillator(), g = actx.createGain();
    o.frequency.value = freq; o.connect(g); g.connect(actx.destination);
    g.gain.setValueAtTime(0.4, actx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + dur);
    o.start(); o.stop(actx.currentTime + dur);
  } catch {}
}
// Odpočet 5-4-3-2-1 a dlouhý tón přesně naplánovaný ve zvukovém čipu (nezávisí na zpoždění časovačů)
const toneNodes = [];
function tone(freq, dur, at) {
  const o = actx.createOscillator(), g = actx.createGain();
  toneNodes.push(o); o.onended = () => { const i = toneNodes.indexOf(o); if (i >= 0) toneNodes.splice(i, 1); };
  o.type = 'square'; o.frequency.value = freq; o.connect(g); g.connect(actx.destination);
  g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.35, at + 0.01);
  g.gain.setValueAtTime(0.35, at + dur - 0.03); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  o.start(at); o.stop(at + dur + 0.02);
}
const countdownDone = new Set();
function scheduleCountdown(slotT, key) {
  if (countdownDone.has(key)) return;
  const lead = (slotT - now()) / 1000;
  if (lead > 6.5 || lead < 0) return;
  try {
    actx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const base = actx.currentTime + lead;
    for (let k = 5; k >= 1; k--) if (base - k > actx.currentTime) tone(880, 0.16, base - k);
    tone(1320, 0.8, base);
    countdownDone.add(key);
  } catch {}
}
// zrušit naplánované pípání (přerušení startu)
function cancelCountdowns() {
  for (const o of toneNodes.splice(0)) { try { o.stop(); } catch {} }
  countdownDone.clear();
}
function unlockAudio() {
  try { actx ||= new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); tone(440, 0.03, actx.currentTime); } catch {}
}

let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => wakeLock = null); } } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); sync(); } });

function crewName(st, n) { const c = st.crews.get(String(n)); if (!c) return ''; return (c.cat ? c.cat.replace(/^P5 - /, '') + ' · ' : '') + (c.name || ''); }
function needRace() {
  const st = cfg.race ? derive(cfg.race) : null;
  if (!st || !st.race) return null;
  return st;
}
function guardWrite(st) {
  if (!cfg.who) { askName(); return false; }
  if (st && st.closed) { toast('Závod je uzavřený.', true); return false; }
  return true;
}
function askName() {
  const n = prompt('Tvoje jméno a příjmení (ukládá se ke každému zápisu):', cfg.who || '');
  if (n && n.trim()) { cfg.who = n.trim(); saveCfg(); renderChrome(); }
}

// ---------- PIN podle role ----------
const PIN_LABEL = { cas: 'PIN pro startéra a cílaře', branky: 'PIN pro brankové rozhodčí' };
const pinKey = role => role === 'branky' ? 'pinBranky' : 'pinCas';
const pinNeed = {}; // role -> server chce PIN a my ho nemáme správně
async function pinInit(role) {
  if (cfg[pinKey(role)] && !status.pinNeed[role]) return;
  const ok = await checkPin(role, cfg[pinKey(role)] || '');
  pinNeed[role] = ok === false;
  refresh();
}
function pinRender(role) {
  const box = $('#pinbox'); if (!box) return;
  const need = pinNeed[role] || status.pinNeed[role];
  if (!need) { box.innerHTML = ''; return; }
  if (box.dataset.shown === role) return; // nepřekreslovat během psaní
  box.dataset.shown = role;
  box.innerHTML = `<div class="card warnbox"><b>${PIN_LABEL[role]}</b>
    <div class="small">${status.pinNeed[role] ? 'Server zápisy odmítl – PIN je špatný nebo se změnil. Zápisy čekají v telefonu.' : 'Bez PINu nejde zapisovat. Dostaneš ho od organizátora.'}</div>
    <div class="row"><input id="pinin" inputmode="numeric" autocomplete="off" placeholder="PIN"><button class="btn" id="pinok">OK</button></div></div>`;
  $('#pinok').onclick = async () => {
    const v = $('#pinin').value.trim();
    const ok = await checkPin(role, v);
    if (ok === false) return toast('Špatný PIN.', true);
    cfg[pinKey(role)] = v; saveCfg(); pinNeed[role] = false; status.pinNeed[role] = false; box.dataset.shown = ''; box.innerHTML = '';
    toast(ok ? 'PIN ověřen' : 'Uloženo – ověří se po připojení'); sync();
  };
}

// ---------- hlavička ----------
function renderChrome() {
  const rs = races();
  if (cfg.race && !rs.find(r => r.id === cfg.race)) { cfg.race = ''; saveCfg(); }
  if (!cfg.race && rs[0]) { cfg.race = rs[0].id; saveCfg(); }
  const sel = $('#race');
  sel.innerHTML = rs.length ? rs.map(r => `<option value="${r.id}" ${r.id === cfg.race ? 'selected' : ''}>${esc(r.name)}</option>`).join('') : '<option value="">— žádný závod —</option>';
  const pend = pendingCount();
  const s = $('#sync');
  let cls = 'ok', txt = '';
  if (!cfg.api) { cls = 'warn'; txt = 'jen v telefonu'; }
  else if (Object.values(status.pinNeed || {}).some(Boolean)) { cls = 'bad'; txt = `špatný PIN · ${pend} čeká`; }
  else if (status.error) { cls = 'bad'; txt = (pend ? `offline · ${pend} čeká` : 'offline'); }
  else if (status.syncing) { cls = 'ok'; txt = 'synchronizuji…'; }
  else { txt = pend ? `${pend} čeká` : 'online'; }
  if (cfg.api && cfg.offsetAt) txt += ` · ±${cfg.offsetErr ?? '?'} ms`;
  s.className = 'sync ' + cls; s.textContent = txt;
  s.title = status.error || '';
  $('#who').textContent = cfg.who ? '👤 ' + cfg.who + ' ✎' : '👤 zadej jméno ✎';
}
$('#race').addEventListener('change', e => { cfg.race = e.target.value; saveCfg(); route(); });
$('#who').addEventListener('click', askName);
$('#sync').addEventListener('click', () => { sync(); timeSync().then(() => toast('Čas synchronizován')).catch(e => toast('Nelze synchronizovat: ' + e.message, true)); });

// ---------- router ----------
function route() {
  const name = (location.hash.replace(/^#\/?/, '').split('?')[0]) || '';
  if (view && view.destroy) view.destroy();
  view = null;
  document.body.dataset.view = name || 'home';
  $('#title').textContent = ROLES[name]?.title || 'Měření času';
  $('#back').hidden = !name;
  const fn = VIEWS[name] || VIEWS[''];
  main.innerHTML = '';
  view = fn() || null;
  renderChrome();
  refresh();
}
window.addEventListener('hashchange', route);
// výška hlavičky pro zafixované pruhy (position: sticky)
const setHh = () => document.documentElement.style.setProperty('--hh', document.querySelector('header').offsetHeight + 'px');
window.addEventListener('resize', setHh); setHh();
$('#back').addEventListener('click', () => { location.hash = '#/'; });

function refresh() {
  renderChrome();
  // monitory nemají horní lištu – závod se vybírá klepnutím na jeho název
  const rp = document.querySelector('.racepick');
  if (rp) {
    const opts = races().map(r => `<option value="${r.id}" ${r.id === cfg.race ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
    if (rp.dataset.sig !== opts) { rp.innerHTML = opts; rp.dataset.sig = opts; }
    rp.onchange = () => { cfg.race = rp.value; saveCfg(); history.replaceState(null, '', location.pathname + '#/' + document.body.dataset.view); route(); };
  }
  if (view && view.update) view.update(cfg.race ? derive(cfg.race) : null);
}
let rq = false;
onChange(() => { if (rq) return; rq = true; requestAnimationFrame(() => { rq = false; refresh(); }); });

// běžící časy
setInterval(() => {
  const t = now();
  document.querySelectorAll('[data-run]').forEach(el => { el.textContent = fmtSec((t - +el.dataset.run) / 1000, 1); });
  document.querySelectorAll('[data-clock]').forEach(el => { el.textContent = fmtClock(t, 0); });
}, 100);
// pravidelná synchronizace
setInterval(() => sync(), 4000);

// ---------- seznam rolí ----------
const VIEWS = {};
VIEWS[''] = () => {
  main.innerHTML = `
    <div class="hero"><img src="icons/svocr-logo.svg" alt="SVoČR" width="72" height="72" style="width:72px;height:72px"><div><div class="hero-t">Měření času</div><div class="hero-s">Svaz vodáků České republiky</div></div></div>
    <div class="roles">
      ${['start', 'cil', 'branky', 'mez', 'vysledky', 'tv', 'startmon', 'admin', 'nastaveni'].map(k => `
        <a class="role" href="#/${k}"><span class="ri">${ROLES[k].icon}</span><span>${ROLES[k].title}</span></a>`).join('')}
    </div>
    <div id="homeinfo" class="muted small center"></div>`;
  return {
    update() {
      const msg = [];
      if (!cfg.api) msg.push('Aplikace zatím není napojená na server – zápisy zůstávají jen v tomto telefonu. Napojení nastavíš v <a href="#/nastaveni">Nastavení</a>.');
      if (!races().length) msg.push('Zatím tu není žádný závod. Založí ho správce.');
      $('#homeinfo').innerHTML = msg.map(m => `<p>${m}</p>`).join('');
    },
  };
};

// ---------- startér ----------
VIEWS.start = () => {
  keepAwake();
  let queue = []; // hromadný start
  let iv = null;  // intervalový start
  let ivcDefaulted = false;
  main.innerHTML = `
    <div id="pinbox"></div>
    <div class="seg" id="disc">${Object.entries(DISCS).map(([k, v]) => `<button data-v="${k}">${v}</button>`).join('')}</div>
    <div class="seg" id="round"><button data-v="1">1. kolo</button><button data-v="2">2. kolo</button></div>
    <div class="card">
      <div class="chips" id="queue"></div>
      <div class="row">
        <input id="bib" inputmode="numeric" pattern="[0-9]*" placeholder="č. posádky" autocomplete="off">
        <button class="btn" id="add" title="přidat do hromadného startu">+</button>
      </div>
      <div class="muted small" id="bibname">&nbsp;</div>
      <button class="big go" id="go">START</button>
    </div>
    <details class="card" id="ivcard">
      <summary>Intervalový start</summary>
      <div class="grid2">
        <label>Interval<select id="ivs">${[30, 45, 60, 90, 120, 150, 180].map(s => `<option value="${s}" ${s === 60 ? 'selected' : ''}>${fmtSec(s, 0)}</option>`).join('')}</select></label>
        <label>Mezi kategoriemi<select id="ivc">${[0, 60, 120, 180, 300].map(s => `<option value="${s}" ${s === 120 ? 'selected' : ''}>${s ? fmtSec(s, 0) : 'stejně'}</option>`).join('')}</select></label>
        <label>Začít v<input id="ivat" placeholder="hh:mm:ss" inputmode="numeric"></label>
        <label>&nbsp;<button class="btn go" id="ivgo">ZAHÁJIT START</button></label>
      </div>
      <div id="ivrun" hidden>
        <div class="count" id="ivcount">–</div>
        <div class="center" id="ivnext"></div>
        <button class="big pause" id="ivpause">⏸ PŘERUŠIT START</button>
        <div class="card warnbox" id="ivpaused" hidden>
          <b>Start je přerušený</b> <span class="small" id="ivpausedat"></span>
          <div class="small">Až bude trať volná, pokračuj. Další posádka pojede za zvolenou dobu, ostatní podle intervalu.</div>
          <div class="row wrap">
            <select id="ivresin">${[10, 20, 30, 60, 120].map(s => `<option value="${s}" ${s === 30 ? 'selected' : ''}>za ${fmtSec(s, 0)}</option>`).join('')}</select>
            <input id="ivresat" placeholder="nebo v hh:mm:ss" inputmode="numeric">
          </div>
          <button class="big go" id="ivresume">▶ POKRAČOVAT VE STARTU</button>
        </div>
        <div class="row"><input id="ivchg" inputmode="numeric" placeholder="změnit č."><button class="btn" id="ivskip">Přeskočit</button><button class="btn bad" id="ivstop">Zastavit</button></div>
        <div id="ivplan" class="list small"></div>
        <div id="ivskipped" class="chips"></div>
      </div>
    </details>
    <h3>Odstartováno</h3><div class="list" id="started"></div>
    <h3>Výsledné časy</h3><div class="list" id="times"></div>`;

  pinInit('cas');
  const setSeg = () => {
    main.querySelectorAll('#disc button').forEach(b => b.classList.toggle('on', b.dataset.v === ui.disc));
    main.querySelectorAll('#round button').forEach(b => b.classList.toggle('on', +b.dataset.v === +ui.round));
  };
  $('#disc').onclick = e => { if (e.target.dataset.v) { ui.disc = e.target.dataset.v; saveUi(); setSeg(); refresh(); } };
  $('#round').onclick = e => { if (e.target.dataset.v) { ui.round = +e.target.dataset.v; saveUi(); setSeg(); refresh(); } };
  setSeg();

  const bib = $('#bib');
  const st0 = () => needRace();
  bib.oninput = () => { const st = st0(); $('#bibname').textContent = st && bib.value ? (crewName(st, bib.value) || ' ') : ' '; };
  const renderQueue = () => { $('#queue').innerHTML = queue.map(n => `<span class="chip">${esc(n)} <b data-rm="${esc(n)}">×</b></span>`).join(''); };
  $('#queue').onclick = e => { const n = e.target.dataset.rm; if (n) { queue = queue.filter(q => q !== n); renderQueue(); } };
  $('#add').onclick = () => { const n = bib.value.trim(); if (n && !queue.includes(n)) queue.push(n); bib.value = ''; bib.focus(); renderQueue(); };
  bib.onkeydown = e => { if (e.key === 'Enter') $('#add').click(); };

  const doStart = (crews, t, disc = ui.disc, round = +ui.round) => {
    const st = st0(); if (!st) return toast('Vyber závod.', true);
    if (!guardWrite(st)) return;
    addEvent('start', { race: cfg.race, disc, round, crews, t });
    vibrate(80);
    toast(`START ${crews.join(', ')} · ${fmtClock(t)}`);
  };
  // pointerdown = přesnější okamžik než click
  $('#go').addEventListener('pointerdown', e => {
    e.preventDefault();
    const t = now();
    const crews = [...queue]; const n = bib.value.trim(); if (n && !crews.includes(n)) crews.push(n);
    if (!crews.length) return toast('Zadej číslo posádky.', true);
    doStart(crews, t); queue = []; bib.value = ''; renderQueue(); bib.oninput();
  });
  $('#started').onclick = e => {
    const id = e.target.dataset.del;
    if (id && confirm('Smazat tento start?')) addEvent('del', { race: cfg.race, ref: id });
  };

  // --- intervalový start ---
  // Plán (t0, interval, pořadí) se ukládá jako zápis 'ivplan', takže ho vidí monitor startu
  // a startér ho po obnovení stránky převezme zpět.
  let ivTimer = null;
  const publish = changes => {
    iv = { ...iv, ...changes };
    addEvent('ivplan', { race: cfg.race, disc: iv.disc, round: iv.round, int: iv.int, cat: iv.cat, t0: iv.t0, order: iv.order, skipped: iv.skipped, stopped: !!iv.stopped, paused: !!iv.paused, pausedAt: iv.pausedAt || null });
  };
  const curIdx = (slots, t) => iv && iv.paused ? slots.findIndex(x => x.crew && !x.started) : slots.findIndex(x => x.crew && !x.started && x.t > t - 1500);
  const ivTick = () => {
    if (!iv) return;
    const st = st0(); if (!st) return;
    const t = now();
    const slots = ivSchedule(iv, st);
    $('#ivpause').hidden = !!iv.paused; $('#ivpaused').hidden = !iv.paused;
    if (iv.paused) {
      const k = curIdx(slots, t), cur = slots[k];
      $('#ivpausedat').textContent = iv.pausedAt ? 'od ' + fmtClock(iv.pausedAt, 0) : '';
      $('#ivcount').textContent = 'PAUZA'; $('#ivcount').classList.remove('hot');
      $('#ivnext').innerHTML = cur ? `Na řadě je <b>č. ${esc(cur.crew)}</b> ${esc(crewName(st, cur.crew))}` : 'Žádné další posádky.';
      $('#ivplan').innerHTML = k < 0 ? '' : slots.slice(k, k + 8).filter(x => x.crew).map(x => `<div class="li"><span class="mono">–</span><b>${esc(x.crew)}</b><span>${esc(crewName(st, x.crew))}</span></div>`).join('');
      return;
    }
    // odstartovat posádky, jejichž čas nastal (nejvýš 30 s zpětně – po uspání telefonu nestartovat staré sloty)
    for (const x of slots) if (x.crew && !x.started && x.t <= t && t - x.t < 30000) { doStart([x.crew], x.t, iv.disc, iv.round); x.started = true; x.startedAt = x.t; }
    const k = curIdx(slots, t);
    const lastStart = slots.filter(x => x.started).pop();
    const justStarted = lastStart && t - lastStart.startedAt < 1500;
    if (k < 0) { $('#ivcount').textContent = justStarted ? 'START' : 'hotovo'; $('#ivcount').classList.remove('hot'); $('#ivnext').textContent = 'Všechny posádky z plánu odstartovaly.'; $('#ivplan').innerHTML = ''; return; }
    const cur = slots[k];
    scheduleCountdown(cur.t, `iv|${iv.disc}|${iv.round}|${cur.crew}|${cur.t}`);
    const left = (cur.t - t) / 1000;
    const sec = Math.ceil(left);
    $('#ivcount').textContent = justStarted ? 'START' : (left > 60 ? fmtSec(sec, 0) : String(sec));
    $('#ivcount').classList.toggle('hot', !justStarted && sec <= 5);
    $('#ivnext').innerHTML = `Startuje <b>č. ${esc(cur.crew)}</b> ${esc(crewName(st, cur.crew))} v ${fmtClock(cur.t, 0)}`;
    $('#ivplan').innerHTML = slots.slice(k, k + 8).map(x => `<div class="li"><span class="mono">${fmtClock(x.t, 0)}</span><b>${x.crew ? esc(x.crew) : '–'}</b><span>${x.crew ? esc(crewName(st, x.crew)) : 'volný slot'}</span>${x.newCat ? '<span class="tag">nová kat.</span>' : ''}</div>`).join('');
    $('#ivskipped').innerHTML = iv.skipped.length ? 'Přeskočeno (klepni = vrátit): ' + iv.skipped.map(n => `<span class="chip" data-back="${esc(n)}">${esc(n)} ↩</span>`).join('') : '';
  };
  const ivRun = () => { clearInterval(ivTimer); ivTimer = setInterval(ivTick, 100); $('#ivrun').hidden = false; $('#ivgo').disabled = true; $('#ivcard').open = true; };
  $('#ivgo').onclick = () => {
    const st = st0(); if (!st) return toast('Vyber závod.', true);
    if (!st.crews.size) return toast('Závod nemá startovní listinu.', true);
    if (!guardWrite(st)) return;
    let t0 = now() + 10000;
    const at = $('#ivat').value.trim();
    if (at) {
      const m = at.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (!m) return toast('Čas zadej jako hh:mm:ss', true);
      const d = new Date(now()); d.setHours(+m[1], +m[2], +(m[3] || 0), 0); t0 = d.getTime();
    }
    const started = new Set([...st.runs.values()].filter(r => r.disc === ui.disc && r.round === +ui.round).map(r => r.crew));
    const order = [...st.crews.keys()].filter(n => !started.has(n)).sort((a, b) => a - b);
    if (!order.length) return toast('V tomto kole už odstartovali všichni.', true);
    unlockAudio(); // odemkne zvuk (iOS/Android chtějí klepnutí)
    iv = { disc: ui.disc, round: +ui.round, int: +$('#ivs').value, cat: +$('#ivc').value };
    publish({ t0, order, skipped: [], stopped: false });
    ivRun();
  };
  $('#ivstop').onclick = () => {
    if (!iv || !confirm('Zastavit intervalový start?')) return;
    publish({ stopped: true }); clearInterval(ivTimer); iv = null; $('#ivrun').hidden = true; $('#ivgo').disabled = false;
  };
  $('#ivpause').onclick = () => {
    if (!iv) return;
    cancelCountdowns();
    publish({ paused: true, pausedAt: now() });
    vibrate(200); toast('Start přerušen');
    ivTick();
  };
  $('#ivresume').onclick = () => {
    const st = st0(); if (!iv || !st) return;
    const slots = ivSchedule(iv, st), k = curIdx(slots, now());
    if (k < 0) return toast('Žádné další posádky.', true);
    let t0 = now() + (+$('#ivresin').value) * 1000;
    const at = $('#ivresat').value.trim();
    if (at) {
      const m = at.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (!m) return toast('Čas zadej jako hh:mm:ss', true);
      const d = new Date(now()); d.setHours(+m[1], +m[2], +(m[3] || 0), 0); t0 = d.getTime();
      if (t0 < now() + 5000) return toast('Čas musí být aspoň 5 s v budoucnu.', true);
    }
    // zbylé pořadí od posádky na řadě; další posádky se posunou o dobu přerušení
    const order = iv.order.slice(k);
    $('#ivresat').value = '';
    unlockAudio();
    publish({ order, t0, paused: false, pausedAt: null });
    toast('Start pokračuje v ' + fmtClock(t0, 0));
    ivTick();
  };
  $('#ivskip').onclick = () => {
    const st = st0(); if (!iv || !st) return;
    const slots = ivSchedule(iv, st), k = curIdx(slots, now()); if (k < 0) return;
    const order = [...iv.order]; const n = order[k]; order[k] = ''; // slot zůstane prázdný
    publish({ order, skipped: [...iv.skipped, n] });
  };
  const putAt = (n, kOff) => {
    const st = st0(); if (!iv || !st) return;
    const slots = ivSchedule(iv, st); let k = curIdx(slots, now()); if (k < 0) k = iv.order.length;
    k = Math.min(k + kOff, iv.order.length);
    const rest = iv.order.map((x, i) => (i >= k && x === n ? null : x)).filter(x => x !== null);
    rest.splice(k, 0, n);
    publish({ order: rest, skipped: iv.skipped.filter(x => x !== n) });
  };
  $('#ivchg').onchange = e => { const n = e.target.value.trim(); e.target.value = ''; if (n) putAt(n, 0); };
  $('#ivskipped').onclick = e => { const n = e.target.dataset.back; if (n) putAt(n, 1); };
  // převzetí rozběhnutého plánu po obnovení stránky
  { const st = st0(); const p = st && st.ivplan; if (p && !p.stopped && p.dev === cfg.dev) { iv = { ...p }; ui.disc = p.disc; ui.round = p.round; saveUi(); setSeg(); ivRun(); } }

  return {
    update(st) {
      pinRender('cas');
      if (!st || !st.race) { $('#started').innerHTML = '<div class="muted">Vyber nebo založ závod.</div>'; $('#times').innerHTML = ''; return; }
      const runs = [...st.runs.values()].filter(r => r.disc === ui.disc && r.round === +ui.round);
      const started = st.starts.filter(s => s.ev.disc === ui.disc && s.ev.round === +ui.round).slice(-30).reverse();
      $('#started').innerHTML = started.map(s => `<div class="li"><b>${esc(s.crew)}</b><span>${esc(crewName(st, s.crew))}</span><span class="mono">${fmtClock(s.ev.t)}</span><button class="x" data-del="${s.ev.id}">×</button></div>`).join('') || '<div class="muted">Zatím nikdo.</div>';
      $('#times').innerHTML = runs.filter(r => r.done).sort((a, b) => (a.time ?? 1e9) - (b.time ?? 1e9)).map(r => `
        <div class="li"><b>${esc(r.crew)}</b><span>${esc(crewName(st, r.crew))}</span>
        <span class="mono">${r.dnf ? 'DNF' : fmtSec(r.time)}</span><span class="small ${r.spread > 1.5 ? 'bad' : 'muted'}">${r.n}× · ${r.spread.toFixed(2)} s</span></div>`).join('') || '<div class="muted">Zatím žádné.</div>';
      if (iv) ivTick();
      // startovka SVoČR střídá kategorie posádku po posádce -> delší pauza mezi kategoriemi nedává smysl
      if (!ivcDefaulted && [...st.crews.values()].some(c => c.cat)) { $('#ivc').value = '0'; ivcDefaulted = true; }
    },
    destroy() { clearInterval(ivTimer); },
  };
};

// ---------- cílař ----------
VIEWS.cil = () => {
  keepAwake();
  const stopped = new Map(); // runKey -> čas zápisu (šedý řádek "dojela")
  main.innerHTML = `
    <div id="pinbox"></div>
    <button class="big stop" id="blind">STOP bez čísla</button>
    <div class="muted small center">Zapíše čas hned, číslo posádky doplníš potom. Hodí se bez signálu.</div>
    <div id="unassigned"></div>
    <h3>Na trati – klepni na STOP</h3>
    <div id="course" class="course"></div>
    <div class="card row">
      <input id="other" inputmode="numeric" placeholder="jiné č.">
      <button class="btn stop" id="otherstop">STOP</button>
    </div>
    <h3>Moje stopy</h3><div class="list" id="mine"></div>
    <h3>Výsledné časy</h3><div class="list" id="res"></div>
    <div class="center" id="closebox"></div>`;

  const record = (crew, run, t) => {
    const st = needRace(); if (!st) return toast('Vyber závod.', true);
    if (!guardWrite(st)) return;
    const d = { race: cfg.race, t, crew: crew ? String(crew) : '' };
    if (run) { d.disc = run.disc; d.round = run.round; stopped.set(run.key, Date.now()); }
    addEvent('finish', d);
    vibrate(80);
    toast(crew ? `CÍL ${crew} · ${fmtClock(t)}` : `Čas ${fmtClock(t)} – doplň číslo`);
  };
  pinInit('cas');
  $('#blind').addEventListener('pointerdown', e => { e.preventDefault(); record('', null, now()); });
  $('#otherstop').addEventListener('pointerdown', e => {
    e.preventDefault(); const t = now();
    const n = $('#other').value.trim(); if (!n) return toast('Zadej číslo.', true);
    record(n, null, t); $('#other').value = '';
  });
  $('#course').addEventListener('pointerdown', e => {
    const b = e.target.closest('[data-stop]'); if (!b) return;
    e.preventDefault(); const t = now();
    const st = needRace(); const run = st && st.runs.get(b.dataset.stop);
    if (run) record(run.crew, run, t);
  });
  $('#course').addEventListener('click', e => {
    const b = e.target.closest('[data-dnf]'); if (!b) return;
    const st = needRace(); const run = st && st.runs.get(b.dataset.dnf);
    if (run && guardWrite(st) && confirm(`Posádka ${run.crew} nedojela (DNF)?`)) addEvent('dnf', { race: cfg.race, disc: run.disc, round: run.round, crew: run.crew });
  });
  $('#unassigned').addEventListener('change', e => {
    const inp = e.target.closest('[data-assign]'); if (!inp || !inp.value.trim()) return;
    addEvent('assign', { race: cfg.race, ref: inp.dataset.assign, crew: inp.value.trim() });
  });
  $('#unassigned').addEventListener('click', e => {
    const id = e.target.dataset.del; if (id && confirm('Smazat tento čas?')) addEvent('del', { race: cfg.race, ref: id });
  });
  $('#mine').onclick = e => { const id = e.target.dataset.del; if (id && confirm('Smazat tento zápis?')) addEvent('del', { race: cfg.race, ref: id }); };
  $('#res').onclick = e => {
    const k = e.target.dataset.fix; if (!k) return;
    const st = needRace(); const r = st && st.runs.get(k); if (!r) return;
    const v = prompt(`Opravit výsledný čas posádky ${r.crew} (s, např. 137,28 nebo 2:17,28):`, r.time != null ? fmtSec(r.time) : '');
    if (v == null) return;
    const m = v.trim().replace(',', '.').match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
    if (!m) return toast('Neplatný čas.', true);
    const sec = (+(m[1] || 0)) * 60 + +m[2];
    addEvent('fix', { race: cfg.race, disc: r.disc, round: r.round, crew: r.crew, sec, old: r.time });
  };
  $('#closebox').onclick = e => {
    const st = needRace(); if (!st) return;
    if (e.target.id === 'close' && confirm('Uzavřít závod? Pak už nejde nic zapsat.')) addEvent('close', { race: cfg.race });
    if (e.target.id === 'reopen' && confirm('Znovu otevřít závod?')) addEvent('reopen', { race: cfg.race });
  };

  return {
    update(st) {
      pinRender('cas');
      if (!st || !st.race) { $('#course').innerHTML = '<div class="muted">Vyber závod.</div>'; return; }
      const t = Date.now();
      for (const [k, at] of stopped) if (t - at > 30000) stopped.delete(k);
      const runs = onCourse(st);
      const keys = new Set(runs.map(r => r.key));
      const gray = [...stopped.keys()].filter(k => !keys.has(k)).map(k => st.runs.get(k)).filter(Boolean);
      const all = [...runs, ...gray].sort((a, b) => a.start - b.start);
      $('#course').innerHTML = all.map(r => stopped.has(r.key) && !keys.has(r.key)
        ? `<div class="crow done"><div class="ci">č. ${esc(r.crew)} – dojela</div></div>`
        : `<div class="crow"><div class="ci"><div><b class="num">${esc(r.crew)}</b> ${esc(crewName(st, r.crew))}</div>
             <div class="small"><span class="tag">${DISCS[r.disc]} · ${r.round}. kolo</span> <span class="mono" data-run="${r.start}"></span></div></div>
             <button class="dnf" data-dnf="${r.key}">DNF</button><button class="stopb" data-stop="${r.key}">STOP</button></div>`).join('')
        || '<div class="muted">Nikdo na trati. Bez signálu použij „STOP bez čísla“.</div>';
      $('#unassigned').innerHTML = st.unassigned.length ? `<div class="card warnbox"><b>Časy bez čísla</b>${st.unassigned.map(f => `
        <div class="li"><span class="mono">${fmtClock(f.t)}</span><span class="small">${esc(f.who)}</span>
        <input data-assign="${f.ev.id}" inputmode="numeric" placeholder="č." size="4"><button class="x" data-del="${f.ev.id}">×</button></div>`).join('')}</div>` : '';
      const mine = st.finishes.filter(f => f.dev === cfg.dev).slice(-25).reverse();
      const myDnf = st.dnfs.filter(d => d.dev === cfg.dev).slice(-10).reverse();
      $('#mine').innerHTML = [
        ...mine.map(f => `<div class="li"><b>${esc(f.crew || '?')}</b><span class="mono">${fmtClock(f.t)}</span><span class="small muted">${f.run ? esc(f.run.split('|').slice(0, 2).map((x, i) => i ? x + '. kolo' : DISCS[x]).join(' · ')) : ''}</span><button class="x" data-del="${f.assignEv ? f.assignEv.id : f.ev.id}">×</button></div>`),
        ...myDnf.map(d => `<div class="li"><b>${esc(d.crew)}</b><span>DNF</span><span class="small muted">${DISCS[d.disc]} · ${d.round}. kolo</span><button class="x" data-del="${d.id}">×</button></div>`),
      ].join('') || '<div class="muted">Zatím nic.</div>';
      const done = [...st.runs.values()].filter(r => r.done).sort((a, b) => b.start - a.start).slice(0, 40);
      $('#res').innerHTML = done.map(r => `<div class="li"><b>${esc(r.crew)}</b><span class="small">${DISCS[r.disc]} ${r.round}.</span>
        <span class="mono">${r.dnf ? 'DNF' : fmtSec(r.time)}${r.fix ? ' ✱' : ''}</span>
        <span class="small ${r.spread > 1.5 ? 'bad' : 'muted'}">${r.n}× · ${r.spread.toFixed(2)} s</span>
        ${r.dnf ? '' : `<button class="x" data-fix="${r.key}">✎</button>`}</div>`).join('') || '<div class="muted">Zatím žádné.</div>';
      $('#closebox').innerHTML = st.closed ? '<p class="bad">Závod je uzavřený.</p><button class="btn" id="reopen">Znovu otevřít závod</button>' : '<button class="btn bad" id="close">Uzavřít závod</button>';
    },
  };
};

// ---------- brankový rozhodčí ----------
VIEWS.branky = () => {
  let sel = ui.gateSel || null; // {crew, round}
  let tab = 'zapis';
  main.innerHTML = `
    <div id="pinbox"></div>
    <div class="seg" id="tabs"><button data-v="zapis" class="on">Zápis</button><button data-v="soupis">Soupis</button></div>
    <div id="zapis">
      <div class="fixbar" id="fixbar">
        <div class="chips scroll" id="oncourse"></div>
        <div id="selline"></div>
      </div>
      <div id="gates"></div>
      <div class="card row">
        <input id="man" inputmode="numeric" placeholder="Posádka č.">
        <div class="seg sm" id="mround"><button data-v="1" class="on">1.</button><button data-v="2">2.</button></div>
        <button class="btn" id="manok">Vybrat</button>
      </div>
      <p class="small muted center">Posádka chybí v liště? Zadej její číslo ručně.</p>
    </div>
    <div id="soupis" hidden></div>`;
  let mround = 1;
  pinInit('branky');
  $('#tabs').onclick = e => { if (!e.target.dataset.v) return; tab = e.target.dataset.v; main.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.v === tab)); $('#zapis').hidden = tab !== 'zapis'; $('#soupis').hidden = tab !== 'soupis'; refresh(); };
  $('#mround').onclick = e => { if (!e.target.dataset.v) return; mround = +e.target.dataset.v; main.querySelectorAll('#mround button').forEach(b => b.classList.toggle('on', +b.dataset.v === mround)); };
  const pick = s => { sel = s; ui.gateSel = s; saveUi(); refresh(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  $('#manok').onclick = () => { const n = $('#man').value.trim(); if (n) { pick({ crew: n, round: mround }); $('#man').value = ''; } };
  $('#oncourse').onclick = e => { const c = e.target.closest('[data-crew]'); if (c) pick({ crew: c.dataset.crew, round: +c.dataset.round }); };
  const onPen = e => {
    const st = needRace(); if (!st || !sel) return;
    const b = e.target.closest('[data-g]');
    if (b) { if (!guardWrite(st)) return; addEvent('pen', { race: cfg.race, round: sel.round, crew: sel.crew, gate: +b.dataset.g, v: +b.dataset.v }); vibrate(20); return; }
    if (e.target.id === 'rest') {
      if (!guardWrite(st)) return;
      const p = penOf(st, sel.round, sel.crew);
      p.gates.forEach((v, i) => { if (v == null) addEvent('pen', { race: cfg.race, round: sel.round, crew: sel.crew, gate: i + 1, v: 0 }); });
    }
  };
  $('#gates').onclick = onPen;
  $('#selline').onclick = onPen;
  return {
    update(st) {
      pinRender('branky');
      if (!st || !st.race) { $('#gates').innerHTML = '<div class="muted">Vyber závod.</div>'; return; }
      const runs = onCourse(st, 'slalom');
      $('#oncourse').innerHTML = runs.length ? runs.map(r => `<span class="chip ${sel && sel.crew === r.crew && sel.round === r.round ? 'on' : ''}" data-crew="${esc(r.crew)}" data-round="${r.round}">${esc(r.crew)}<sup>${r.round}</sup></span>`).join('') : '<span class="muted small">Na trati (slalom) nikdo není.</span>';
      if (!sel) {
        $('#selline').innerHTML = '<div class="muted small">Vyber posádku v liště nahoře.</div>';
        $('#gates').innerHTML = '';
      } else {
        const p = penOf(st, sel.round, sel.crew);
        const live = runs.some(r => r.crew === sel.crew && r.round === sel.round);
        // zafixovaný pruh: vždy vidět, kdo se zapisuje, i při posunu k bráně 10
        $('#selline').innerHTML = `<div class="selfix">
            <div class="selwho"><b class="num">${esc(sel.crew)}</b><sup>${sel.round}</sup> <span>${esc(crewName(st, sel.crew))}</span>
              <div class="small ${live ? '' : 'muted'}">${sel.round}. kolo${live ? '' : ' · už není na trati'}</div></div>
            <div class="selsum"><b>${p.sum} s</b><div class="small muted">${p.cnt}/${GATES}</div></div>
            <button class="btn sm" id="rest" ${p.cnt === GATES ? 'disabled' : ''}>Zbytek 0</button>
          </div>`;
        $('#gates').innerHTML = `<div class="card">
          ${p.gates.map((v, i) => `<div class="gate"><span class="gn">${i + 1}</span>
            ${[0, 5, 50].map(x => `<button data-g="${i + 1}" data-v="${x}" class="pv p${x} ${v === x ? 'on' : ''}">${x}</button>`).join('')}</div>`).join('')}
          <div class="small muted center">${p.touches}× dotek (5) · zapsáno ${p.cnt}/${GATES}</div></div>`;
      }
      if (tab === 'soupis') {
        const crews = new Set([...st.crews.keys(), ...[...st.pens.values()].map(p => String(p.crew))]);
        const rows = [...crews].sort((a, b) => a - b).map(c => { const a = penOf(st, 1, c), b = penOf(st, 2, c); return { c, a, b }; }).filter(r => r.a.cnt || r.b.cnt || st.crews.has(r.c));
        $('#soupis').innerHTML = `<table class="tbl"><tr><th>č.</th><th>posádka</th><th>1. kolo</th><th>2. kolo</th><th>celkem</th></tr>${rows.map(r => `<tr><td>${esc(r.c)}</td><td>${esc(crewName(st, r.c))}</td><td>${r.a.cnt ? r.a.sum + (r.a.cnt < GATES ? ` <small>(${r.a.cnt}/${GATES})</small>` : '') : '–'}</td><td>${r.b.cnt ? r.b.sum + (r.b.cnt < GATES ? ` <small>(${r.b.cnt}/${GATES})</small>` : '') : '–'}</td><td><b>${r.a.sum + r.b.sum}</b></td></tr>`).join('')}</table>`;
      }
    },
  };
};

// ---------- mezičasy ----------
VIEWS.mez = () => {
  keepAwake();
  main.innerHTML = `
    <div id="pinbox"></div>
    <h3>Na trati (sjezd)</h3><div id="course" class="course"></div>
    <div class="card row"><input id="other" inputmode="numeric" placeholder="jiné č."><button class="btn stop" id="otherbtn">MEZIČAS</button></div>
    <h3>Zapsané mezičasy</h3><div class="list" id="splits"></div>
    <h3>Pořadí na mezičase</h3><div class="list" id="order"></div>`;
  pinInit('cas');
  const rec = (crew, round, t) => { const st = needRace(); if (!st || !guardWrite(st)) return; addEvent('split', { race: cfg.race, crew: String(crew), round, t }); vibrate(60); toast(`Mezičas ${crew}`); };
  $('#course').addEventListener('pointerdown', e => { const b = e.target.closest('[data-split]'); if (!b) return; e.preventDefault(); rec(b.dataset.split, +b.dataset.round, now()); });
  $('#otherbtn').addEventListener('pointerdown', e => { e.preventDefault(); const t = now(); const n = $('#other').value.trim(); if (n) { rec(n, undefined, t); $('#other').value = ''; } });
  $('#splits').onclick = e => { const id = e.target.dataset.del; if (id && confirm('Smazat mezičas?')) addEvent('del', { race: cfg.race, ref: id }); };
  return {
    update(st) {
      pinRender('cas');
      if (!st || !st.race) return;
      const runs = onCourse(st, 'sjezd').filter(r => !r.split);
      $('#course').innerHTML = runs.map(r => `<div class="crow"><div class="ci"><b class="num">${esc(r.crew)}</b> ${esc(crewName(st, r.crew))}<div class="small mono" data-run="${r.start}"></div></div><button class="stopb" data-split="${esc(r.crew)}" data-round="${r.round}">MEZIČAS</button></div>`).join('') || '<div class="muted">Nikdo na trati.</div>';
      $('#splits').innerHTML = st.splits.slice(-30).reverse().map(s => `<div class="li"><b>${esc(s.crew)}</b><span class="mono">${fmtClock(s.t)}</span><button class="x" data-del="${s.id}">×</button></div>`).join('') || '<div class="muted">Zatím nic.</div>';
      const rows = [...st.runs.values()].filter(r => r.disc === 'sjezd' && r.split).map(r => ({ crew: r.crew, s: (r.split.t - r.start) / 1000 })).sort((a, b) => a.s - b.s);
      $('#order').innerHTML = rows.map((r, i) => `<div class="li"><span>${i + 1}.</span><b>${esc(r.crew)}</b><span>${esc(crewName(st, r.crew))}</span><span class="mono">${fmtSec(r.s)}</span></div>`).join('') || '<div class="muted">–</div>';
    },
  };
};

// ---------- výsledky ----------
function resultTable(st, disc, compact) {
  const groups = results(st, disc);
  if (!groups.length) return '';
  const two = disc !== 'sjezd' || groups.some(g => g.rows.some(r => r.r[2]));
  return `<h3>${DISCS[disc]}</h3>` + groups.map(g => `
    <div class="cat">${esc(g.cat)}</div>
    <table class="tbl"><tr><th>#</th><th>č.</th><th>posádka</th>${compact ? '' : `<th>1. kolo</th>${two ? '<th>2. kolo</th>' : ''}`}<th>${disc === 'sprint' ? 'součet' : 'výsledek'}</th></tr>
    ${g.rows.map(r => `<tr class="${r.dnf ? 'dnfrow' : ''}"><td>${r.place ?? ''}</td><td>${esc(r.crew)}</td><td>${esc(r.name)}</td>
      ${compact ? '' : [1, ...(two ? [2] : [])].map(k => { const x = r.r[k]; if (!x) return '<td>–</td>'; if (x.dnf) return '<td>DNF</td>'; return `<td class="mono">${fmtSec(x.time)}${x.pen ? `<small> +${x.pen}</small>` : ''}${x.spread > 1.5 ? ' <span class="bad">!</span>' : ''}</td>`; }).join('')}
      <td class="mono"><b>${r.dnf ? 'DNF' : fmtSec(r.total)}</b>${r.partial ? ' <small>(1 kolo)</small>' : ''}</td></tr>`).join('')}
    </table>`).join('');
}
function resultRows(st) {
  const out = {};
  for (const disc of Object.keys(DISCS)) {
    const rows = [['Kategorie', 'Pořadí', 'Číslo', 'Posádka', 'Členové', '1. kolo čas', '1. kolo trest', '2. kolo čas', '2. kolo trest', 'Výsledek', 'Mezičas']];
    for (const g of results(st, disc)) for (const r of g.rows) {
      const a = r.r[1] || {}, b = r.r[2] || {};
      rows.push([g.cat, r.place ?? '', r.crew, r.name, r.members.join(', '), a.dnf ? 'DNF' : fmtSec(a.time), a.pen ?? '', b.dnf ? 'DNF' : (r.r[2] ? fmtSec(b.time) : ''), b.pen ?? '', r.dnf ? 'DNF' : fmtSec(r.total), a.split != null ? fmtSec(a.split) : '']);
    }
    if (rows.length > 1) out[DISCS[disc]] = rows;
  }
  const times = [['Disciplína', 'Kolo', 'Číslo', 'Start', 'Cíl (průměr)', 'Čas [s]', 'Cílařů', 'Rozptyl [s]', 'Cílaři', 'DNF', 'Oprava']];
  for (const r of st.runs.values()) times.push([DISCS[r.disc], r.round, r.crew, fmtClock(r.start, 2), r.finish ? fmtClock(r.finish, 2) : '', r.time != null ? r.time.toFixed(2).replace('.', ',') : '', r.n, r.spread.toFixed(2).replace('.', ','), r.judges.map(j => `${j.who}: ${fmtClock(j.t, 2)}`).join(' | '), r.dnf ? 'DNF' : '', r.fix ? 'ano' : '']);
  out['Časy'] = times;
  return out;
}
function downloadCsv(name, rows) {
  const csv = '﻿' + rows.map(r => r.map(v => { const s = String(v ?? ''); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
VIEWS.vysledky = () => {
  main.innerHTML = `<div class="row wrap"><button class="btn" id="csv">Stáhnout CSV</button><button class="btn" id="gs">Výsledky do Google Tabulky</button></div><div id="gslink"></div><div id="res"></div>`;
  $('#csv').onclick = () => {
    const st = needRace(); if (!st) return;
    for (const [name, rows] of Object.entries(resultRows(st))) downloadCsv(`${st.race.name} - ${name}.csv`.replace(/[\\/:*?"<>|]/g, '_'), rows);
  };
  $('#gs').onclick = async () => {
    const st = needRace(); if (!st) return;
    if (!cfg.api) return toast('Není nastavený server.', true);
    $('#gs').disabled = true;
    try {
      const r = await apiPost({ a: 'export', pins: pins(), admin: cfg.admin, race: cfg.race, name: st.race.name, tables: resultRows(st) });
      $('#gslink').innerHTML = `<p><a href="${esc(r.url)}" target="_blank" rel="noopener">Otevřít tabulku</a></p>`;
    } catch (e) { toast('Export selhal: ' + e.message, true); }
    $('#gs').disabled = false;
  };
  return { update(st) { $('#res').innerHTML = st && st.race ? (Object.keys(DISCS).map(d => resultTable(st, d)).join('') || '<div class="muted">Zatím žádné výsledky.</div>') : '<div class="muted">Vyber závod.</div>'; } };
};

// ---------- monitor ----------
VIEWS.tv = () => {
  // Monitor pro diváky – velká obrazovka 16:9. Volitelně #/tv?race=ID
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  if (q.get('race')) { cfg.race = q.get('race'); saveCfg(); }
  main.innerHTML = `
    <div class="tv2">
      <header class="tvhead">
        <div class="brand"><span class="logodisc"><img src="icons/svocr-logo.svg" alt="SVoČR" width="64" height="64"></span><span class="btxt"><span class="org">Svaz vodáků ČR</span><span class="sub">měření času</span></span></div>
        <div class="tvtitle"><div class="namewrap"><div id="tvname" class="name"></div><select class="racepick" title="Vybrat závod"></select></div><div id="tvdisc" class="disc"></div></div>
        <div class="tvclock"><span class="live" id="tvlive">● LIVE</span><span data-clock class="clock"></span></div>
      </header>
      <section class="pane course">
        <h2><span>Na trati</span><em id="tvcount"></em></h2>
        <div id="tvcourse" class="cards"></div>
      </section>
      <section class="pane finish">
        <h2><span>V cíli</span><em>poslední dojezdy</em></h2>
        <div id="tvfin" class="finlist"></div>
      </section>
      <section class="pane podium">
        <h2><span>Nejlepší tři</span><em id="tvprevcat"></em></h2>
        <div id="tvtop" class="toplist"></div>
      </section>
      <footer class="tvfoot"><span id="tvstat"></span><span>${esc(location.host)}${esc(location.pathname)}</span></footer>
    </div>`;
  main.querySelector('.tv2').addEventListener('dblclick', () => document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => {}));

  const sig = {};
  const put = (id, html) => { if (sig[id] !== html) { sig[id] = html; $('#' + id).innerHTML = html; return true; } };
  // zobrazí jen tolik řádků, kolik se vejde na obrazovku; zbytek shrne poznámkou
  const fit = (id, moreText) => {
    const box = $('#' + id); if (!box) return;
    const items = [...box.children].filter(el => !el.classList.contains('more'));
    items.forEach(el => el.hidden = false);
    box.querySelector('.more')?.remove();
    const limit = box.getBoundingClientRect().bottom;
    let hidden = 0;
    for (const el of items) if (el.getBoundingClientRect().bottom > limit + 1) { el.hidden = true; hidden++; }
    if (hidden && moreText) {
      const m = document.createElement('div'); m.className = 'more'; m.textContent = moreText(hidden); box.appendChild(m);
      const vis = items.filter(el => !el.hidden);
      if (m.getBoundingClientRect().bottom > limit + 1 && vis.length > 1) { vis[vis.length - 1].hidden = true; m.textContent = moreText(hidden + 1); }
    }
  };
  const refit = () => { fit('tvcourse', n => `… a dalších ${n} na trati`); fit('tvfin'); };
  window.addEventListener('resize', refit);
  document.fonts && document.fonts.ready.then(refit);
  const fitTimer = setInterval(refit, 2000); // písmo / velikost okna se může změnit kdykoli
  const catShort = c => String(c || '').replace(/^P5\s*-\s*/, '');
  const medal = p => p === 1 ? 'gold' : p === 2 ? 'silver' : p === 3 ? 'bronze' : '';

  // posádka -> řádek výsledků v její disciplíně (pořadí v kategorii, celkový čas, ztráta)
  const standing = (st, disc) => {
    const map = new Map();
    for (const g of results(st, disc)) {
      const lead = g.rows.find(r => r.place === 1);
      for (const r of g.rows) map.set(r.crew, { ...r, cat: g.cat, behind: lead && r.total != null && !r.partial ? r.total - lead.total : null });
    }
    return map;
  };

  return {
    update(st) {
      if (!st || !st.race) { put('tvname', 'Žádný závod'); return; }
      put('tvname', esc(st.race.name));
      const runs = onCourse(st);
      const discs = [...new Set(runs.map(r => DISCS[r.disc]))];
      const done = [...st.runs.values()].filter(r => r.done).map(r => ({ r, at: r.finish || (r.dnf && r.dnf.t) || (r.dnf && r.dnf.at) || r.start })).sort((a, b) => b.at - a.at);
      const lastDisc = done[0] ? DISCS[done[0].r.disc] : '';
      put('tvdisc', st.closed ? '<span class="chip end">Závod ukončen</span>' : (discs.length ? discs : (lastDisc ? [lastDisc] : [])).map(d => `<span class="chip">${esc(d)}</span>`).join(''));
      $('#tvlive').classList.toggle('off', !!status.error);

      // --- na trati ---
      put('tvcount', runs.length ? `${runs.length}` : '');
      put('tvcourse', runs.length ? runs.slice(0, 8).map(r => {
        const c = st.crews.get(r.crew) || {};
        const p = r.disc === 'slalom' ? penOf(st, r.round, r.crew) : null;
        return `<article class="tvcard">
          <div class="bib">${esc(r.crew)}</div>
          <div class="who">
            <div class="cname">${esc(c.name || 'Posádka ' + r.crew)}</div>
            <div class="members">${esc((c.members || []).join(' · '))}</div>
            <div class="tags"><span class="tag cat">${esc(catShort(catOf(r.crew, st)))}</span><span class="tag">${DISCS[r.disc]} · ${r.round}. kolo</span>${r.split ? `<span class="tag split">mezičas ${fmtSec((r.split.t - r.start) / 1000)}</span>` : ''}</div>
            ${p ? `<div class="gates">${p.gates.map((v, i) => `<i class="g${v ?? 'x'}"><b>${i + 1}</b>${v ?? ''}</i>`).join('')}<span class="pensum">${p.sum ? '+' + p.sum : ''}</span></div>` : ''}
          </div>
          <div class="run mono" data-run="${r.start}"></div>
        </article>`;
      }).join('')
        : `<div class="empty">${st.closed ? 'Závod je ukončen. Děkujeme!' : 'Na trati právě nikdo není'}</div>`);

      // --- poslední dojezdy ---
      const stand = {};
      const standOf = d => (stand[d] ||= standing(st, d));
      const recent = done.slice(0, 6);
      const fresh = recent[0] && now() - recent[0].at < 20000 ? recent[0].r.key : null;
      put('tvfin', recent.length ? recent.map(({ r }) => {
        const c = st.crews.get(r.crew) || {};
        const s = standOf(r.disc).get(r.crew) || {};
        const pen = r.disc === 'slalom' ? penOf(st, r.round, r.crew).sum : 0;
        const runT = r.dnf ? null : (r.time ?? 0) + pen;
        return `<div class="fin ${r.key === fresh ? 'fresh' : ''} ${r.dnf ? 'dnf' : ''}">
          <div class="rank ${medal(s.place)}">${r.dnf ? '–' : (s.place ? s.place + '.' : '')}</div>
          <div class="bib sm">${esc(r.crew)}</div>
          <div class="who"><div class="cname">${esc(c.name || 'Posádka ' + r.crew)}</div>
            <div class="sub"><span class="tag cat">${esc(catShort(s.cat || catOf(r.crew, st)))}</span>${DISCS[r.disc]} · ${r.round}. kolo${pen ? ` · trest <b>${pen} s</b>` : ''}</div></div>
          <div class="time"><div class="t mono">${r.dnf ? 'DNF' : fmtSec(runT)}</div>
            <div class="d mono">${r.dnf ? 'nedokončila' : (s.place === 1 ? 'vede' : (s.behind != null ? '+' + fmtSec(s.behind) : ''))}</div></div>
        </div>`;
      }).join('') : '<div class="empty">Zatím nikdo nedojel</div>');

      // --- nejlepší tři z předchozí kategorie ---
      let curCat = recent[0] ? catOf(recent[0].r.crew, st) : null;
      const curDisc = recent[0] ? recent[0].r.disc : null;
      let prevCat = null;
      for (const { r } of done) { if (r.disc !== curDisc) continue; const c = catOf(r.crew, st); if (c !== curCat) { prevCat = c; break; } }
      const showCat = prevCat || curCat;
      let topHtml = '<div class="empty">Výsledky se zobrazí po prvních dojezdech</div>';
      if (showCat && curDisc) {
        const g = results(st, curDisc).find(x => x.cat === showCat);
        const top = g ? g.rows.filter(r => r.place && r.place <= 3) : [];
        put('tvprevcat', `${esc(catShort(showCat))} · ${DISCS[curDisc]}${prevCat ? '' : ' · průběžně'}`);
        if (top.length) topHtml = top.map(r => `<div class="top ${medal(r.place)}">
          <div class="medal">${r.place}</div><div class="bib sm">${esc(r.crew)}</div>
          <div class="who"><div class="cname">${esc(r.name || 'Posádka ' + r.crew)}</div><div class="members">${esc(r.members.join(' · '))}</div></div>
          <div class="t mono">${fmtSec(r.total)}</div></div>`).join('');
      } else put('tvprevcat', '');
      put('tvtop', topHtml);

      const total = st.crews.size;
      const fin = new Set(done.map(d => d.r.crew)).size;
      refit();
      put('tvstat', `${total ? `Dojelo ${fin} z ${total} posádek` : ''}${status.lastSync ? ` · aktualizováno ${fmtClock(status.lastSync, 0)}` : ''}`);
    },
    destroy() { window.removeEventListener('resize', refit); clearInterval(fitTimer); },
  };
};

// ---------- monitor startu ----------
// Velká obrazovka u startu: kdo startuje, odpočet do startu, zvuk posledních 5 s, další na řadě.
// Řídí se plánem intervalového startu, který spustil startér.
VIEWS.startmon = () => {
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  if (q.get('race')) { cfg.race = q.get('race'); saveCfg(); }
  let sound = false;
  main.innerHTML = `
    <div class="tv2 smon">
      <header class="tvhead">
        <div class="brand"><span class="logodisc"><img src="icons/svocr-logo.svg" alt="SVoČR" width="64" height="64"></span><span class="btxt"><span class="org">Svaz vodáků ČR</span><span class="sub">start</span></span></div>
        <div class="tvtitle"><div class="namewrap"><div id="smname" class="name"></div><select class="racepick" title="Vybrat závod"></select></div><div id="smdisc" class="disc"></div></div>
        <div class="tvclock"><button class="snd" id="smsnd" title="zvuk">🔇 zvuk vypnutý</button><span data-clock class="clock"></span></div>
      </header>
      <section class="pane smmain" id="smmain">
        <div class="smlabel">Startuje</div>
        <div class="smcrew" id="smcrew"></div>
        <div class="smcount" id="smcount"><svg viewBox="0 0 100 100" class="ring"><circle cx="50" cy="50" r="46" class="bg"/><circle cx="50" cy="50" r="46" class="fg" id="smring"/></svg><span id="smnum"></span></div>
        <div class="smat" id="smat"></div>
      </section>
      <section class="pane smnext">
        <h2><span>Další na řadě</span><em id="smleft"></em></h2>
        <div id="smlist" class="smlist"></div>
      </section>
      <div class="smsound" id="smsoundbox"><button id="smsoundbtn">🔊 Klepni pro zapnutí zvuku</button><div>Zvuk odpočtu posledních 5 sekund se ozve z tohoto zařízení.</div></div>
    </div>`;
  const root = main.querySelector('.smon');
  root.addEventListener('dblclick', () => document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => {}));
  const setSound = on => { sound = on; if (on) unlockAudio(); $('#smsoundbox').hidden = on; $('#smsnd').textContent = on ? '🔊 zvuk' : '🔇 zvuk vypnutý'; };
  $('#smsoundbtn').onclick = () => setSound(true);
  $('#smsnd').onclick = () => setSound(!sound);
  const sig = {};
  const put = (id, html) => { if (sig[id] !== html) { sig[id] = html; $('#' + id).innerHTML = html; } };
  const catShort = c => String(c || '').replace(/^P5\s*-\s*/, '');
  let slots = [], plan = null, stRef = null, wasPaused = false;

  const tick = () => {
    const t = now();
    const main_ = $('#smmain'); if (!main_) return;
    if (!plan) return;
    if (plan.paused) { main_.dataset.state = 'paused'; put('smnum', 'STOP'); $('#smring').style.strokeDashoffset = '289'; return; }
    // aktuální = první posádka, která ještě nestartovala (nebo startovala před chvílí -> „START!“)
    const k = slots.findIndex(x => x.crew && x.t > t - 2000);
    const cur = slots[k];
    let state = 'idle';
    if (cur) {
      const left = (cur.t - t) / 1000;
      if (left <= 0) state = 'go';
      else if (left <= 5) state = 'hot';
      else if (left <= 10) state = 'warn';
      else state = 'wait';
      put('smnum', state === 'go' ? 'START!' : (left >= 60 ? fmtSec(Math.ceil(left), 0) : String(Math.ceil(left))));
      // kruh: ubývá během posledního intervalu
      const span = Math.max(5, (plan.int || 60));
      const frac = Math.max(0, Math.min(1, left / span));
      $('#smring').style.strokeDashoffset = String(289 * (1 - frac));
      if (sound) scheduleCountdown(cur.t, `mon|${plan.disc}|${plan.round}|${cur.crew}|${cur.t}`);
    }
    main_.dataset.state = state;
  };
  const timer = setInterval(tick, 100);

  return {
    update(st) {
      stRef = st;
      if (!st || !st.race) { put('smname', 'Žádný závod'); return; }
      put('smname', esc(st.race.name));
      const p = st.ivplan && !st.ivplan.stopped ? st.ivplan : null;
      plan = p;
      if (!p) {
        slots = [];
        put('smdisc', '');
        put('smcrew', '<div class="smidle">Intervalový start zatím neběží</div><div class="smidle2">Startér ho spustí v aplikaci startéra (Intervalový start → Zahájit start).</div>');
        put('smnum', ''); put('smat', ''); put('smlist', ''); put('smleft', '');
        $('#smmain').dataset.state = 'idle';
        return;
      }
      slots = ivSchedule(p, st);
      if (p.paused) {
        if (!wasPaused) cancelCountdowns();
        wasPaused = true;
        const nx = slots.filter(x => x.crew && !x.started);
        const c0 = nx[0] && (st.crews.get(nx[0].crew) || {});
        put('smdisc', `<span class="chip end">Start přerušen</span><span class="chip ghost">${DISCS[p.disc]} · ${p.round}. kolo</span>`);
        put('smcrew', nx[0] ? `<div class="bib xl">${esc(nx[0].crew)}</div><div class="who"><div class="cname">${esc(c0.name || 'Posádka ' + nx[0].crew)}</div><div class="members">${esc((c0.members || []).join(' · '))}</div><div><span class="tag split">čeká na pokyn startéra</span></div></div>` : '');
        put('smat', `start přerušen${p.pausedAt ? ' v <b class="mono">' + fmtClock(p.pausedAt, 0) + '</b>' : ''} – vyčkejte`);
        put('smleft', nx.length ? `zbývá ${nx.length} posádek` : '');
        put('smlist', nx.slice(1, 8).map(x => { const cc = st.crews.get(x.crew) || {}; return `<div class="smrow"><div class="bib sm">${esc(x.crew)}</div><div class="who"><div class="cname">${esc(cc.name || 'Posádka ' + x.crew)}</div><div class="sub"><span class="tag cat">${esc(catShort(catOf(x.crew, st)))}</span></div></div><div class="time"><div class="t mono">–</div><div class="d">čeká</div></div></div>`; }).join(''));
        tick();
        return;
      }
      wasPaused = false;
      const catGap = (p.cat || 0) > p.int; // značit novou kategorii jen když je mezi nimi delší pauza
      put('smdisc', `<span class="chip">${DISCS[p.disc]} · ${p.round}. kolo</span><span class="chip ghost">interval ${fmtSec(p.int, 0)}</span>`);
      const t = now();
      const k = slots.findIndex(x => x.crew && x.t > t - 2000);
      const cur = slots[k];
      if (!cur) {
        put('smcrew', '<div class="smidle">Všechny posádky odstartovaly</div>');
        put('smnum', ''); put('smat', ''); put('smlist', ''); put('smleft', '');
        return;
      }
      const c = st.crews.get(cur.crew) || {};
      put('smcrew', `<div class="bib xl">${esc(cur.crew)}</div><div class="who">
          <div class="cname">${esc(c.name || 'Posádka ' + cur.crew)}</div>
          <div class="members">${esc((c.members || []).join(' · '))}</div>
          <div><span class="tag cat">${esc(catShort(catOf(cur.crew, st)))}</span>${cur.newCat && catGap ? '<span class="tag split">nová kategorie</span>' : ''}</div></div>`);
      put('smat', `start v <b class="mono">${fmtClock(cur.t, 0)}</b>`);
      const next = slots.slice(k + 1).filter(x => x.crew);
      put('smleft', next.length ? `zbývá ${next.length + 1} posádek` : 'poslední posádka');
      put('smlist', next.slice(0, 7).map(x => {
        const cc = st.crews.get(x.crew) || {};
        return `<div class="smrow ${x.newCat && catGap ? 'newcat' : ''}">
          <div class="bib sm">${esc(x.crew)}</div>
          <div class="who"><div class="cname">${esc(cc.name || 'Posádka ' + x.crew)}</div><div class="sub"><span class="tag cat">${esc(catShort(catOf(x.crew, st)))}</span>${x.newCat && catGap ? 'nová kategorie' : ''}</div></div>
          <div class="time"><div class="t mono">${fmtClock(x.t, 0)}</div><div class="d mono">za ${fmtSec(Math.max(0, Math.round((x.t - t) / 1000)), 0)}</div></div>
        </div>`;
      }).join('') || '<div class="empty">Žádné další posádky</div>');
      tick();
    },
    destroy() { clearInterval(timer); },
  };
};
// „za m:ss“ v seznamu dalších posádek se mění každou sekundu
setInterval(() => { if (document.body.dataset.view === 'startmon' && view && view.update) view.update(cfg.race ? derive(cfg.race) : null); }, 1000);

// ---------- správce ----------
VIEWS.admin = () => {
  main.innerHTML = `
    <div class="card" id="login" ${cfg.admin ? 'hidden' : ''}><p>Přihlas se kódem správce.</p>
      <div class="row"><input id="acode" type="password" placeholder="kód správce"><button class="btn" id="alog">Přihlásit</button></div></div>
    <div id="adm" ${cfg.admin ? '' : 'hidden'}>
      <div class="right"><button class="btn sm" id="alogout">Odhlásit</button></div>
      <div class="card"><h3>Závody</h3><div class="row"><input id="rname" placeholder="název nového závodu"><button class="btn go" id="radd">Založit</button></div><div class="list" id="rlist"></div></div>
      <div class="card"><h3>Startovní listina</h3><p class="small muted">Jedna posádka na řádek: číslo; název; člen 1; … člen 5 (středník nebo tabulátor). Platí pro závod vybraný nahoře.</p>
        <label class="btn">Načíst soubor CSV<input type="file" id="slfile" accept=".csv,.txt,text/csv" hidden></label>
        <p class="small muted">Umí i export startovky SVoČR (pořadí, kategorie, posádka, členové #…). Posádky se pak očíslují 1, 2, 3… v pořadí souboru.</p>
        <textarea id="sl" rows="10" placeholder="1;Kotva Plzeň A;Jan Novák;Petr Svoboda"></textarea><div id="slprev" class="small muted"></div><button class="btn" id="slsave">Uložit startovku</button></div>
      <div class="card"><h3>PINy</h3><p class="small muted">Startér a cílař mají jiný PIN než brankoví rozhodčí. Prázdný PIN = role se nehlídá. Kód správce platí všude.</p>
        <label class="small">Startér, cílař, mezičasy</label><div class="row"><input id="newpincas" inputmode="numeric" placeholder="PIN časomíry"><button class="btn" data-pinset="cas">Nastavit</button></div>
        <label class="small">Brankoví rozhodčí</label><div class="row"><input id="newpinbranky" inputmode="numeric" placeholder="PIN rozhodčích"><button class="btn" data-pinset="branky">Nastavit</button></div></div>
      <div class="card"><h3>Odkazy</h3><div class="list small" id="links"></div></div>
    </div>`;
  $('#alog').onclick = async () => {
    const code = $('#acode').value.trim(); if (!code) return;
    if (cfg.api) {
      try { await apiPost({ a: 'checkAdmin', admin: code }); }
      catch (e) {
        // bez signálu přihlásit, kód ověří server až při odeslání zápisů
        if (e instanceof TypeError) toast('Bez spojení – kód se ověří později.');
        else return toast(e.message, true);
      }
    }
    cfg.admin = code; saveCfg(); route();
  };
  $('#alogout').onclick = () => { cfg.admin = ''; saveCfg(); route(); };
  $('#radd').onclick = () => {
    const n = $('#rname').value.trim(); if (!n) return;
    const ev = addEvent('race', { name: n }); // id závodu = id této události
    cfg.race = ev.id; saveCfg(); $('#rname').value = ''; toast('Závod založen');
  };
  $('#rlist').onclick = e => {
    const id = e.target.dataset.rdel;
    if (id && confirm('Smazat závod? Zmizí ze všech aplikací.')) addEvent('race.del', { race: id, ref: id });
  };
  const preview = () => {
    const crews = parseStartlist($('#sl').value);
    const cats = [...new Set(crews.map(c => c.cat).filter(Boolean))];
    $('#slprev').textContent = crews.length ? `${crews.length} posádek${cats.length ? ' · kategorie: ' + cats.join(', ') : ''}` : '';
  };
  $('#sl').oninput = preview;
  $('#slfile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    $('#sl').value = await readTextFile(f); e.target.value = ''; preview();
  };
  $('#slsave').onclick = () => {
    const st = needRace(); if (!st) return toast('Vyber závod nahoře.', true);
    const crews = parseStartlist($('#sl').value);
    if (!crews.length) return toast('Startovka je prázdná.', true);
    addEvent('startlist', { race: cfg.race, crews }); toast(`Uloženo ${crews.length} posádek`);
  };
  main.querySelectorAll('[data-pinset]').forEach(b => b.onclick = async () => {
    if (!cfg.api) return toast('Bez serveru se PIN nehlídá.', true);
    const role = b.dataset.pinset, v = $('#newpin' + role).value.trim();
    try { await apiPost({ a: 'setPin', admin: cfg.admin, role, pin: v }); toast(v ? 'PIN nastaven' : 'PIN zrušen'); }
    catch (e) { toast(e instanceof TypeError ? 'Bez spojení – zkus to znovu se signálem.' : e.message, true); }
  });
  let lastRace = null;
  return {
    update(st) {
      $('#rlist').innerHTML = races().map(r => `<div class="li"><span>${esc(r.name)}</span><span class="small muted">${new Date(r.at).toLocaleDateString('cs-CZ')}</span><button class="x" data-rdel="${r.id}">Smazat</button></div>`).join('') || '<div class="muted">Žádné závody.</div>';
      if (st && st.race && lastRace !== st.race.id) {
        lastRace = st.race.id;
        const cs = [...st.crews.values()];
        $('#sl').value = cs.some(c => c.cat)
          ? cs.map(c => [c.ord || c.n, 0, c.cat || '', c.name || '', (c.members || []).join('#'), c.club || ''].map(v => /[,"#]/.test(String(v)) || v === c.name ? '"' + String(v).replace(/"/g, '""') + '"' : v).join(',')).join('\n')
          : cs.map(c => [c.n, c.name, ...(c.members || [])].join(';')).join('\n');
        preview();
      }
      const base = location.href.split('#')[0];
      $('#links').innerHTML = Object.entries(ROLES).filter(([k]) => k !== 'admin').map(([k, v]) => `<div class="li"><span>${v.title}</span><a href="${base}#/${k}">${esc(base)}#/${k}</a></div>`).join('');
    },
  };
};

// ---------- nastavení ----------
VIEWS.nastaveni = () => {
  main.innerHTML = `
    <div class="card"><h3>Kdo jsem</h3><div class="row"><input id="who" value="${esc(cfg.who)}" placeholder="jméno a příjmení"><button class="btn" id="whosave">Uložit</button></div></div>
    <div class="card"><h3>Server</h3><p class="small muted">Adresa webové aplikace Google Apps Script (končí na /exec). Bez ní aplikace funguje jen v tomto telefonu.</p>
      <input id="api" value="${esc(cfg.api)}" placeholder="https://script.google.com/macros/s/…/exec">
      <label class="small">PIN startér / cílař</label><input id="pincas" value="${esc(cfg.pinCas)}" placeholder="PIN časomíry" inputmode="numeric">
      <label class="small">PIN brankový rozhodčí</label><input id="pinbranky" value="${esc(cfg.pinBranky)}" placeholder="PIN rozhodčích" inputmode="numeric">
      <button class="btn" id="apisave">Uložit a připojit</button>
      <p class="small" id="tinfo"></p></div>
    <div class="card"><h3>Záloha a přenos bez internetu</h3>
      <p class="small muted">Stáhni všechny zápisy do souboru a pošli ho (WhatsApp, e-mail, Bluetooth) do jiného telefonu. Tam ho načti – zápisy se sloučí, nic se nezdvojí.</p>
      <div class="row wrap"><button class="btn" id="exp">Stáhnout zápisy</button><label class="btn">Načíst soubor<input type="file" id="imp" accept=".json,application/json" hidden></label></div></div>
    <div class="card"><h3>Vymazat tento telefon</h3><p class="small muted">Smaže zápisy uložené v telefonu. Co už je na serveru, zůstane.</p><button class="btn bad" id="wipe">Vymazat</button></div>
    <p class="small muted center">Zařízení ${esc(cfg.dev)} · verze ${window.APP_VERSION || ''}</p>`;
  $('#whosave').onclick = () => { cfg.who = $('#who').value.trim(); saveCfg(); toast('Uloženo'); renderChrome(); };
  $('#apisave').onclick = async () => {
    cfg.api = $('#api').value.trim(); cfg.pinCas = $('#pincas').value.trim(); cfg.pinBranky = $('#pinbranky').value.trim(); status.error = ''; status.pinNeed = {}; saveCfg();
    if (!cfg.api) return refresh();
    try { await timeSync(); await sync(); toast(status.error ? 'Chyba: ' + status.error : 'Připojeno', !!status.error); } catch (e) { toast('Nelze se připojit: ' + e.message, true); }
  };
  $('#exp').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ app: 'svocr-mereni-casu', events: exportEvents() })], { type: 'application/json' }));
    a.download = `zapisy-${(cfg.who || 'telefon').replace(/\s+/g, '_')}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
    a.click();
  };
  $('#imp').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try { const j = JSON.parse(await f.text()); const n = importEvents(j.events || j); toast(`Načteno ${n} nových zápisů`); } catch { toast('Soubor nejde přečíst.', true); }
    e.target.value = '';
  };
  $('#wipe').onclick = () => { if (pendingCount() && !confirm(`${pendingCount()} zápisů ještě není na serveru! Opravdu smazat?`)) return; if (confirm('Vymazat zápisy v tomto telefonu?')) { resetLocal(); toast('Vymazáno'); } };
  return { update() { $('#tinfo').textContent = cfg.offsetAt ? `Čas srovnán se serverem ${new Date(cfg.offsetAt).toLocaleTimeString('cs-CZ')} (posun ${cfg.offset} ms, přesnost ±${cfg.offsetErr} ms).` : 'Čas zatím nebyl srovnán se serverem – použije se čas telefonu.'; } };
};

// ---------- start ----------
if (!cfg.who) setTimeout(() => { if (!location.hash.includes('tv')) askName(); }, 400);
route();
sync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
