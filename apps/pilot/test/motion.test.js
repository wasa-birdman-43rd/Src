// 傾き、区域に向かっているかの判定、記録、姿勢と操舵のデータの形。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Frame = require('../web/frame.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const { Session } = require('../web/session.js');

const near = (a, b, e, name = '') => assert.ok(Math.abs(a - b) <= e, `${name} ${a} と ${b}`);
const site = new Core.Site(Venues.biwa, Lake);

test('形：姿勢と操舵も20バイトで、往復しても値と符号が変わらない。無い値はnull', () => {
  const m = { roll: -3.25, pitch: 1.5, turn: -4.99, climb: -0.35, load: 0.98, temp: -2.5 };
  const c = { rudderCmd: -12.3, rudder: 11.1, elevatorCmd: 0, elevator: -325.1, rudderAmp: 0.18, elevatorAmp: -1.2, servoBattery: 12.3 };
  for (const [enc, d, type] of [[Frame.encodeMotion, m, 'motion'], [Frame.encodeControl, c, 'control']]) {
    const b = enc({ seq: 7, t: 123456, ...d });
    assert.equal(b.byteLength, 20);
    const r = Frame.decode(b);
    assert.deepEqual([r.type, r.seq, r.t], [type, 7, 123456]);
    for (const k of Object.keys(d)) near(r[k], d[k], 0.051, k);
    for (const k of Object.keys(d)) {
      const q = Frame.decode(enc({ seq: 7, t: 1, ...d, [k]: null }));
      assert.equal(q[k], null, k);
      assert.equal(Object.keys(d).filter((x) => q[x] === null).length, 1, k);
    }
  }
});

test('傾き：古い値と、時刻の進まない値は消える', () => {
  const s = new Core.Store(site);
  s.push(Frame.decode(Frame.encodeMotion({ seq: 1, t: 100, roll: 5 })), 0);
  assert.equal(s.read(0.5).roll, 5);
  assert.equal(s.read(1.5).roll, null);
  s.push(Frame.decode(Frame.encodeMotion({ seq: 2, t: 100, roll: 5 })), 1.5);
  assert.equal(s.read(1.6).roll, null, '基板の時刻が止まっている');
});

test('形：右の傾き、機首上げ、右旋回、上昇は、正の数として送る', () => {
  const b = Frame.encodeMotion({ seq: 1, t: 1, roll: 1, pitch: 2, turn: 3, climb: 4 });
  assert.deepEqual([8, 10, 12, 14].map((i) => b.getInt16(i, true)), [100, 200, 300, 400]);
  assert.deepEqual([b.getUint8(0), b.getUint16(6, true)], [0x30, 15]);
});

test('操舵：割合を舵面の角度に直す。正と負で別の値を使い、向きは変えない', () => {
  const read = (d) => {
    const s = new Core.Store(site);
    s.push(Frame.decode(Frame.encodeControl({ seq: 1, t: 100, ...d })), 0);
    s.read(0.1);
    return s.read(0.1); // 2回読んでも、2回は掛けない
  };
  const was = structuredClone(Core.STEER);
  Object.assign(Core.STEER.rudder, { plus: 20, minus: 10 });
  Object.assign(Core.STEER.elevator, { plus: 12, minus: 16 });
  try {
    const v = read({ rudder: 50, rudderCmd: -50, elevator: -100, elevatorCmd: 100, rudderAmp: 0.5 });
    assert.deepEqual([v.rudder, v.rudderCmd, v.elevator, v.elevatorCmd, v.rudderAmp], [10, -5, -16, 12, 0.5]);
    near(read({ elevator: 425 }).elevator, 51, 1e-9, 'トリムで100 %を超える');
  } finally {
    Object.assign(Core.STEER.rudder, was.rudder);
    Object.assign(Core.STEER.elevator, was.elevator);
  }
  const v = read({ rudder: 0 });
  assert.deepEqual([v.rudder, v.rudderCmd], [0, null], '0と、値が無いことを分ける');
  assert.equal(read({ elevator: 4000 }).elevator, null, '入りきらない値は、端の値にせず無効にする');
});

test('操舵：言葉。ラダーは正が右、エレベーターは正が上', () => {
  assert.deepEqual([5, -5, 0, -0.2, null].map((x) => Core.rudderWord(x)), ['右 5°', '左 5°', '0°', '0°', '—']);
  assert.deepEqual([5, -5, 0, 0.2, null].map((x) => Core.elevatorWord(x)), ['上 5°', '下 5°', '0°', '0°', '—']);
  assert.equal(Core.rudderWord(-1.26, 1), '左 1.3°');
});

test('操舵：偽データでは、左右とも、入力と同じ向きに舵が付いて動き、機体が曲がる', () => {
  const n = { 1: 0, [-1]: 0 };
  for (const [venue, scene, sec] of [['biwa', 'zone', 120], ['fujikawa', 'side', 60]]) {
    const s = new Session(new Core.Site(Venues[venue], Lake), scene);
    let held = 0; // 同じ向きの入力が続いた時間 [s]
    let side = 0;
    for (let t = 0; t < sec; t += 0.1) {
      const { v } = s.step(0.1);
      near(v.elevator - v.elevatorCmd, 1.2, 0.8, 'トリムの分');
      const now = Math.abs(v.rudderCmd) > 2 ? Math.sign(v.rudderCmd) : 0;
      held = now === side ? held + 0.1 : 0;
      side = now;
      if (!side || held < 2) continue;
      n[side]++;
      assert.deepEqual([Math.sign(v.rudder), Math.sign(v.turn)], [side, side], `${venue} ${t}`);
    }
  }
  assert.ok(n[1] > 10 && n[-1] > 10, JSON.stringify(n));
});

test('操舵：古い値は消える', () => {
  const s = new Core.Store(site);
  s.push(Frame.decode(Frame.encodeControl({ seq: 1, t: 100, rudder: 5, rudderCmd: 6, elevator: 1, elevatorCmd: 2, rudderAmp: 0.1, elevatorAmp: 0.2, servoBattery: 12.1 })), 0);
  near(s.read(0.5).rudder, (5 * Core.STEER.rudder.plus) / 100, 1e-9);
  const v = s.read(1.5);
  for (const k of ['rudder', 'rudderCmd', 'elevator', 'elevatorCmd', 'rudderAmp', 'elevatorAmp', 'servoBattery']) assert.equal(v[k], null, k);
});

test('抜けたデータ：飛行データの連番だけで数え、送り直しと再起動は数えない', () => {
  const s = new Core.Store(site);
  const f = (seq, t) => s.push(Frame.decode(Frame.encodeFlight({ seq, t, pitot: 7 })), t / 1000);
  f(250, 100);
  f(253, 400); // 2個抜けた
  for (let i = 0; i < 10; i++) f(253, 400); // 同じ内容
  f(1, 800); // 254、255、0の3個が抜けた
  s.push(Frame.decode(Frame.encodeMotion({ seq: 1, t: 100, roll: 1 })), 0.8);
  s.push(Frame.decode(Frame.encodeMotion({ seq: 9, t: 900, roll: 1 })), 0.9);
  f(0, 10); // 再起動
  assert.equal(s.read(1).lost, 5);
});

test('傾き：右が下がれば正。端で止まり、分からなければnull', () => {
  const pick = (k) => k && { right: k.right, level: k.level };
  const one = (roll) => pick(new Core.Lean().push(roll, 0));
  assert.equal(one(null), null);
  assert.deepEqual(one(0), { right: 0, level: 0 });
  assert.deepEqual(one(5), { right: 0.5, level: 1 });
  assert.deepEqual(one(-5), { right: -0.5, level: 1 });
  assert.deepEqual(one(40), { right: 1, level: 2 });
  const l = new Core.Lean();
  l.push(8, 0);
  assert.equal(l.push(null, 0.1), null);
  assert.deepEqual(pick(l.push(0, 0.2)), { right: 0, level: 0 }, '途切れたら、前の値を混ぜない');
});

test('傾き：境目の近くでゆれても、色が行き来しない', () => {
  const l = new Core.Lean();
  let n = 0;
  let raw = 0;
  let old = null;
  for (let i = 0; i < 600; i++) {
    const roll = 3 + 0.5 * Math.sin(i / 7) + noise();
    const { level } = l.push(roll, i / 10);
    if (old && level !== old[0]) n++;
    if (old && roll >= 3 !== old[1]) raw++;
    old = [level, roll >= 3];
  }
  assert.ok(raw > 60 && n <= 5, `60 sで${n}回。そのまま区切ると${raw}回`);
  for (let i = 0; i < 20; i++) l.push(1, 60 + i / 10);
  assert.equal(l.level, 0);
});

test('傾き：偽データでは、右へ曲がるときに右が下がる', () => {
  const s = new Session(site, 'zone');
  let n = 0;
  for (let t = 0; t < 120; t += 0.1) {
    const { v } = s.step(0.1);
    if (Math.abs(v.turn) < 3) continue;
    n++;
    assert.equal(Math.sign(v.roll), Math.sign(v.turn), `${t}`);
  }
  assert.ok(n > 20, `${n}`);
});

// 毎回同じ並びになる、標準偏差およそ0.3の雑音
let seed = 1;
function noise() {
  let x = 0;
  for (let i = 0; i < 12; i++) x += (seed = (seed * 16807) % 2147483647) / 2147483647;
  return (x - 6) * 0.3;
}

// 東西にのびる、まっすぐな区域。南の端がy=0。入る時刻と場所を、手で計算できる。
const flat = (() => {
  const proj = Core.makeProj({ lat: 35, lon: 136 });
  const ring = [[-9000, 0], [9000, 0], [9000, 2000], [-9000, 2000]].map(proj.toLL);
  return { proj, shore: null, venue: { zone: { areas: [ring], near: 150, ahead: 30 } } };
})();
// [x, y]からtrackへまっすぐ飛ぶ。editで、途中の値を変える。
const fly = (from, track, gs, sec, edit = () => {}) => {
  const z = new Core.Zone(flat);
  const list = [];
  for (let i = 0; i < sec * 10; i++) {
    const v = { now: i / 10, link: true, pos: Core.move(from, track, (gs * i) / 10), track, gs };
    edit(v, i);
    const danger = z.update(v);
    list.push({ t: v.now, danger, ahead: z.ahead, word: Core.notice(v, danger, 'early', z.ahead)?.word ?? '' });
  }
  return list;
};
const changes = (list) => list.filter((x, i) => i && x.word !== list[i - 1].word).length;

test('区域：入る時刻と場所が、計算と合う。左右の斜めでも', () => {
  for (const track of [0, 50, -50]) {
    const gs = 7;
    const reach = 300 / Math.cos((track * Math.PI) / 180); // 端までの道のり [m]
    const list = fly([0, -300], track, gs, 75);
    const first = list.find((x) => x.danger === 'toward');
    const inside = list.find((x) => x.danger === 'inside');
    near(first.t, reach / gs - 30 + 0.5, 0.5, '知らせ始め');
    near(first.ahead.time, 29.5, 0.9, '入るまでの時間');
    near(first.ahead.spot[0], 300 * Math.tan((track * Math.PI) / 180), 8, '入る場所の東西');
    near(first.ahead.spot[1], 0, 8, '入る場所の南北');
    near(inside.t, reach / gs + 0.5, 0.3, '入った時刻');
  }
});

test('区域：平行、離れる、低速、進路が分からないときは「向かっている」にしない', () => {
  for (const [track, gs] of [[90, 7], [-90, 7], [180, 7], [0, 1], [null, 7]]) {
    const list = fly([0, -100], track ?? 0, gs, 10, (v) => (v.track = track));
    assert.ok(list.every((x) => x.danger !== 'toward'), `${track} ${gs}`);
    assert.ok(list.some((x) => x.danger === 'near'), `${track} ${gs}`);
  }
  assert.ok(fly([0, -7 * 34], 0, 7, 3).every((x) => x.danger === ''), '30 sより先');
});

test('区域：秒は5 sごとに減り、最後は「まもなく」になる', () => {
  const words = [...new Set(fly([0, -300], 0, 7, 50).map((x) => x.word))];
  assert.deepEqual(words, ['', '禁止区域が近い', '区域まで 25秒', '区域まで 20秒', '区域まで 15秒', '区域まで 10秒', '区域まで 5秒', 'まもなく区域', '禁止区域の中'].filter((w) => words.includes(w)));
  for (const w of ['区域まで 25秒', '区域まで 5秒', 'まもなく区域', '禁止区域の中']) assert.ok(words.includes(w), w);
});

test('区域：進路と速度に雑音があっても、知らせが行き来しない', () => {
  const rough = (v) => {
    v.track += noise() * 3;
    v.gs += noise() / 3;
  };
  const straight = changes(fly([0, -260], 0, 7, 42, rough));
  assert.ok(straight <= 9, `正面 ${straight}回`);
  const slant = changes(fly([0, -260], 60, 7, 80, rough));
  assert.ok(slant <= 12, `斜め ${slant}回`);
  const graze = fly([0, -60], 85, 7, 60, rough);
  let short = 0;
  let last = 0;
  graze.forEach((x, i) => {
    if (!i || x.word === graze[i - 1].word) return;
    if (x.t - last < 0.45) short++;
    last = x.t;
  });
  assert.ok(short <= 2, `かすめる ${short}回`);
});

test('区域：進路が1回だけ取れなくても、知らせは消えない', () => {
  const list = fly([0, -150], 0, 7, 10, (v, i) => {
    if (i === 40) v.track = null;
  });
  assert.ok(list.slice(10).every((x) => x.danger === 'toward'));
});

test('区域：位置が取れない間は消し、3 sを超えて途切れたら始めからやり直す', () => {
  const cut = (n) => fly([0, -200], 0, 7, 15, (v, i) => {
    if (i >= 40 && i < 40 + n) v.pos = null;
  });
  const a = cut(10);
  assert.ok(a.slice(40, 50).every((x) => x.danger === '' && x.ahead === null && x.word === '位置なし'));
  assert.equal(a[50].danger, 'toward');
  const b = cut(35);
  assert.notEqual(b[75].danger, 'toward');
  assert.equal(b[82].danger, 'toward');
});

// 場面を通して、知らせの移り変わりを集める
const tones = (key, sec) => {
  const s = new Session(site, key);
  const list = [];
  for (let t = 0; t < sec; t += 0.1) {
    const { v, danger, ahead } = s.step(0.1);
    const k = Core.notice(v, danger, 'early', ahead)?.tone ?? '';
    if (list.at(-1) !== k) list.push(k);
  }
  return list;
};

test('区域：偽データの場面では、入る前に知らせ、ふつうの飛行では知らせない', () => {
  const list = tones('zone', 60);
  assert.ok(list.includes('toward') && list.indexOf('toward') < list.indexOf('warning'), `${list}`);
  for (const k of ['cruise', 'late', 'lean']) assert.ok(!tones(k, 60).includes('toward'), k);
});

test('区域：発進位置の近くでも、700 mより先で区域に入る向きなら知らせる', () => {
  const base = site.proj.toXY(Venues.biwa.base);
  const z = new Core.Zone(site);
  let found = 0;
  for (let a = 0; a < 360; a += 10) {
    const pos = Core.move(base, a, 600);
    // 答えは、1 mずつ進めて調べたもの
    let want = null;
    for (let d = 0; d <= 210 && want === null; d++) if (z.clearance(Core.move(pos, a, d)) <= 0) want = d / 7;
    const e = z.entry({ pos, track: a, gs: 7 }, 30);
    assert.equal(!!e, want !== null, `${a}`);
    if (!e) continue;
    found++;
    near(e.time, want, 3, `${a}`);
  }
  assert.ok(found > 0 && found < 30, `${found}`);
});

test('区域：入る前から知らせない設定では、中だけを出す', () => {
  const v = { link: true, pos: [0, 0] };
  assert.equal(Core.notice(v, 'toward', 'inside', { time: 20, sec: 20 }), null);
  assert.equal(Core.notice(v, 'near', 'inside', null), null);
  assert.equal(Core.notice(v, 'inside', 'inside', null).tone, 'warning');
});

test('記録：間引き、古い分を捨て、離れた時刻の値は返さない', () => {
  const log = new Core.Log(['a'], { every: 0.2, keep: 60 });
  for (let i = 0; i < 2000; i++) log.push(i / 10, { a: i % 7 ? i : undefined });
  assert.ok(log.rows.length < 360 && log.rows.length >= 300, `${log.rows.length}`);
  assert.ok(log.rows.every((r) => r.a === null || Number.isFinite(r.a)));
  near(log.near(190).now, 190, 0.11);
  assert.equal(log.near(100), null);
  assert.equal(log.recent(199.9, 10).length, 50);
});

test('グラフの範囲：値を全部含み、切りがよく、狭すぎない', () => {
  for (const list of [[7.1, 7.3], [0, 0], [-8, 3], [90, 95, null], [12.34], [3, 130]]) {
    const [a, b] = Core.range(list, 2);
    const v = list.filter(Number.isFinite);
    assert.ok(a <= Math.min(...v) && b >= Math.max(...v) && b - a >= 2, `${list} → ${a} ${b}`);
  }
  assert.deepEqual(Core.range([null], 5), [0, 5]);
});

test('速さ：区域の先読みを入れても、1回の計算が重くならない', () => {
  const z = new Core.Zone(site);
  let p = site.proj.toXY({ lat: 35.2487, lon: 136.1516 });
  while (z.clearance(p) > 60) p = Core.move(p, 135, 20); // 岸の近く。先読みの計算が一番多い
  const n = 2000;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) z.update({ now: i / 10, pos: p, track: i, gs: 8 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / n;
  assert.ok(ms < 2, `1回 ${ms} ms`);
});
