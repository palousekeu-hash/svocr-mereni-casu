const store = {};
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
globalThis.window = { addEventListener() {} };
const core = await import('../js/core.js');
const { addEvent, derive, results, onCourse, fmtSec, parseStartlist, cfg } = core;
let fail = 0; const eq = (a, b, m) => { const ok = JSON.stringify(a) === JSON.stringify(b); if (!ok) { fail++; console.log('FAIL', m, a, b); } else console.log('ok', m); };

cfg.who = 'Start';
const race = addEvent('race', { name: 'Test' });
eq(race.race, race.id, 'race id');
addEvent('startlist', { race: race.id, crews: parseStartlist('1;Kotva A;Jan;Petr\n2\tVltava\n12 Ženy B\n61;Žáci') });
const T = 1_700_000_000_000;
addEvent('start', { race: race.id, disc: 'slalom', round: 1, crews: ['1'], t: T });
addEvent('start', { race: race.id, disc: 'slalom', round: 1, crews: ['2', '12'], t: T + 5000 });
// cílaři
cfg.who = 'A'; cfg.dev = 'd1'; addEvent('finish', { race: race.id, crew: '1', disc: 'slalom', round: 1, t: T + 100000 });
cfg.who = 'B'; cfg.dev = 'd2'; addEvent('finish', { race: race.id, crew: '1', disc: 'slalom', round: 1, t: T + 100400 });
cfg.who = 'C'; cfg.dev = 'd3'; addEvent('finish', { race: race.id, crew: '1', disc: 'slalom', round: 1, t: T + 104000 }); // mimo
// slepý stop a dodatečné přiřazení
const blind = addEvent('finish', { race: race.id, crew: '', t: T + 95000 });
let st = derive(race.id);
eq(st.unassigned.length, 1, 'unassigned');
addEvent('assign', { race: race.id, ref: blind.id, crew: '2' });
// penalizace
addEvent('pen', { race: race.id, round: 1, crew: '1', gate: 3, v: 5 });
addEvent('pen', { race: race.id, round: 1, crew: '1', gate: 3, v: 50 }); // přepis
addEvent('pen', { race: race.id, round: 1, crew: '2', gate: 1, v: 5 });
addEvent('dnf', { race: race.id, disc: 'slalom', round: 1, crew: '12' });
st = derive(race.id);
const r1 = st.runs.get('slalom|1|1');
eq(r1.used, 2, 'outlier excluded');
eq(+r1.time.toFixed(2), 100.2, 'avg time');
eq(+r1.spread.toFixed(1), 4, 'spread');
eq(st.unassigned.length, 0, 'assigned');
eq(+st.runs.get('slalom|1|2').time.toFixed(1), 90, 'blind assigned time');
// 2. kolo
addEvent('start', { race: race.id, disc: 'slalom', round: 2, crews: ['1'], t: T + 300000 });
addEvent('finish', { race: race.id, crew: '1', t: T + 390000 }); // bez kola -> poslední start
st = derive(race.id);
eq(+st.runs.get('slalom|2|1').time.toFixed(1), 90, 'round 2 resolved by time');
eq(onCourse(st).length, 0, 'nobody on course');
const res = results(st, 'slalom');
console.log(JSON.stringify(res.map(g => [g.cat, g.rows.map(r => [r.place, r.crew, r.total, r.dnf])])));
eq(res[0].cat, 'Muži', 'cat order');
eq(res[0].rows.map(r => r.crew), ['1', '2'], 'order muži'); // 1: min(150.2, 90)=90 ; 2: 95
eq(res[1].rows[0].dnf, true, 'dnf ženy');
// smazání startu
const s = addEvent('start', { race: race.id, disc: 'sprint', round: 1, crews: ['61'], t: T });
addEvent('del', { race: race.id, ref: s.id });
st = derive(race.id);
eq(st.runs.has('sprint|1|61'), false, 'deleted start');
// fix
addEvent('fix', { race: race.id, disc: 'slalom', round: 1, crew: '2', sec: 88.5 });
st = derive(race.id);
eq(st.runs.get('slalom|1|2').time, 88.5, 'fix');
eq([fmtSec(137.284), fmtSec(5.3), fmtSec(59.999)], ['2:17,28', '5,30', '1:00,00'], 'fmt');
process.exit(fail ? 1 : 0);
