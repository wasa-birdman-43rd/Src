// 外れたときだけ出す知らせ。遅い、下がり続けている、区域の早めの知らせ、傾き過ぎ。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const { Session } = require('../web/session.js');

const biwa = new Core.Site(Venues.biwa, Lake);
const near = (a, b, d, m) => assert.ok(Math.abs(a - b) <= d, `${m || ''} ${a} ${b}`);

test('遅い：境目を0.5 s下回ったら出し、戻る境目は上にする。止まっているときと、計器が食い違う間は出さない', () => {
  const s = new Core.Slow({ slow: 6.5, fast: 6.8 });
  let now = 0;
  const run = (speed, sec, more = {}) => {
    let x;
    for (let i = 0; i < sec * 10; i++) x = s.push({ now: (now += 0.1), speed, ...more });
    return x;
  };
  assert.equal(run(7, 2), false);
  assert.equal(run(6.4, 0.4), false, '一瞬では出さない');
  assert.equal(run(6.4, 0.4), true);
  assert.equal(run(6.7, 3), true, '境目の近くで出たり消えたりしない');
  assert.equal(run(6.9, 1), false);
  assert.equal(run(6.2, 3, { speedDiffers: true }), false);
  assert.equal(run(1, 3), false);
  assert.equal(run(null, 3), false);
});

test('下がり続けている：10 sで0.4 m下がったら出す。上下のゆれと、途切れの前後では出さない', () => {
  const play = (alt, sec) => {
    const k = new Core.Sink();
    const out = [];
    for (let i = 0; i <= sec * 10; i++) out.push(k.push(alt(i / 10), i / 10));
    return out;
  };
  assert.ok(play((t) => 3 + 0.15 * Math.sin(t / 1.5), 60).every((x) => !x), 'ゆれ');
  const down = play((t) => 3 - 0.05 * t, 30);
  assert.equal(down.indexOf(true) / 10 <= 12, true);
  assert.equal(down.at(-1), true);
  assert.ok(play((t) => 3 - 0.02 * t, 60).every((x) => !x), '10 sで0.2 mの沈みでは出ない');
  const level = play((t) => (t < 20 ? 3 - 0.05 * t : 2), 40);
  assert.equal(level.at(-1), false, '水平に戻ったら消える');
  const gap = play((t) => (t < 15 ? 5 : t < 20 ? null : 3), 30);
  assert.ok(gap.every((x) => !x));
});

test('区域：早めの知らせは45 s前から出し、近いだけでは言葉にしない', () => {
  const flat = { proj: Core.makeProj({ lat: 35.3, lon: 136.1 }), shore: { signed: (p) => 5000 - p[1] }, venue: { base: { lat: 35, lon: 136 }, zone: { ...Venues.biwa.zone } } };
  const first = (limit) => {
    const z = new Core.Zone(flat, limit);
    for (let t = 0, y = 3000; y < 4650; t += 0.1, y += 0.7) {
      const v = { now: t, link: true, pos: [0, y], track: 0, gs: 7 };
      const at = z.update(v);
      const say = Core.notice(v, at, 'ahead', z.ahead);
      if (say) return { left: (4650 - y) / 7, say };
    }
    return null;
  };
  near(first(undefined).left, 30, 1);
  const early = first(Venues.biwa.zone.early);
  near(early.left, 45, 1);
  assert.equal(early.say.tone, 'toward');
  const v = { link: true, pos: [0, 0] };
  assert.equal(Core.notice(v, 'near', 'ahead', null), null);
  assert.equal(Core.notice(v, 'inside', 'ahead', null).tone, 'warning');
});

test('区域：知らせる早さを変えると、飛んでいる途中からでも効く', () => {
  const s = new Session(biwa, 'cruise');
  assert.equal(s.zone.limit, 30);
  s.setLead(45);
  assert.equal(s.zone.limit, 45);
  s.step(1);
  s.restart('zone');
  assert.equal(s.zone.limit, 45, '場面を替えても残る');
  s.setLead(undefined);
  assert.equal(s.zone.limit, 30);
});

test('傾き過ぎ：4度を1 s超えたら。一瞬の揺れでは出さない', () => {
  const l = new Core.Lean();
  let now = 0;
  const run = (roll, sec) => {
    let x;
    for (let i = 0; i < sec * 10; i++) x = l.push(roll, (now += 0.1));
    return x;
  };
  assert.equal(run(2, 3).over, false);
  assert.equal(run(6, 0.6).over, false);
  run(2, 2);
  const k = run(-6, 3);
  assert.equal(k.over, true);
  near(k.roll, -6, 0.1);
  assert.equal(run(-1, 3).over, false);
});

test('場面「力が落ちた」：高度の▼が先に出て、その後に遅いが出る', () => {
  const s = new Session(biwa, 'fade');
  const at = {};
  for (let i = 0; i < 350; i++) {
    const { slow, sink } = s.step(0.1);
    if (sink) at.sink ??= i / 10;
    if (slow) at.slow ??= i / 10;
  }
  assert.ok(at.sink > 5 && at.sink < at.slow && at.slow < 30, JSON.stringify(at));
});
