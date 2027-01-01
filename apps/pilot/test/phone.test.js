const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const { Phone, rollOf } = require('../web/phone.js');
const { Session } = require('../web/session.js');

const biwa = new Core.Site(Venues.biwa, Lake);
const fuji = new Core.Site(Venues.fujikawa);
const near = (a, b, d, m) => assert.ok(Math.abs(a - b) <= d, `${m || ''} ${a} ${b}`);

// 遠い所を、向きbrgへ、毎秒v [m] で歩く。tは1秒ごと
function walk(site, { brg, v, gain = 1, seconds, from = { lat: 43, lon: 141 } }) {
  let now = 1000;
  const phone = new Phone(site, () => now);
  phone.gain = gain;
  const s = new Session(site, phone);
  const proj = Core.makeProj(from);
  const seen = [];
  for (let i = 0; i < seconds; i++) {
    phone.fix({ ...proj.toLL(Core.move([0, 0], brg, v * i)), acc: 5, gs: v, track: brg, at: now - 0.2 });
    s.step(1);
    now += 1;
    seen.push(s.last);
  }
  return { phone, s, seen };
}

test('スマホ：会場の外では、歩き出した向きを発進の向きに合わせて、発進位置から動く', () => {
  const base = biwa.proj.toXY(Venues.biwa.base);
  for (const brg of [0, 95, 260]) {
    const { s, seen } = walk(biwa, { brg, v: 1.4, gain: 5, seconds: 60 });
    const { v, dir } = s.last;
    near(Core.dist(base, v.pos), 1.4 * 59 * 5, 3, '距離は倍率の分だけ伸びる');
    near(Core.bearing(base, v.pos), Venues.biwa.base.dir, 1, '発進の向き');
    near(v.gs, 7, 0.02);
    near(dir, Venues.biwa.base.dir, 0.5);
    assert.ok(seen.slice(1).every((x) => x.v.pos), '1秒ごとの測位で、位置が途切れない');
    near(s.flown, 1.4 * 59 * 5, 12, '道のり');
  }
});

test('スマホ：富士川では滑走路の端から、会場の中ではそのままの場所で動く', () => {
  const south = fuji.proj.toXY(Venues.fujikawa.runway.south);
  const far = walk(fuji, { brg: 200, v: 2, seconds: 40 });
  near(Core.dist(south, far.s.last.v.pos), 30 + 78, 2);
  const from = { lat: 35.12, lon: 138.632 };
  const here = walk(fuji, { brg: 90, v: 2, gain: 5, seconds: 10, from });
  const p = fuji.proj.toLL(here.s.last.v.pos);
  near(p.lat, from.lat, 1e-5);
  near((p.lon - from.lon) * 91000, 18, 0.5, '会場の中では、動きを倍にしない');
  assert.equal(here.s.last.v.gs, 2);
});

test('スマホ：対地速度をGPSと名乗って出し、対気速度と風は出さない。測位が止まれば消す', () => {
  const { s } = walk(biwa, { brg: 30, v: 6, seconds: 40 });
  const { v, wind } = s.last;
  assert.deepEqual([v.speed, v.speedFrom, v.pitot, v.wind, wind], [6, 'GPS', null, null, null]);
  s.step(5);
  assert.deepEqual([s.last.v.pos, s.last.v.speed, s.last.v.speedFrom], [null, null, null]);
  assert.ok(s.last.v.link, '高度などは出し続ける');
});

test('スマホ：左右の傾きは、寝かせて置いても、画面を回しても同じに読む', () => {
  near(rollOf(90, 0), 0, 1e-9);
  near(rollOf(45, 0), 0, 1e-9, '寝かせただけでは、傾かない');
  // 立てたスマホを、見ている人から見て時計回り（右が下）に10度回したときの角度
  // 真上の向きは、スマホの右向きに-sin10、上向きにcos10
  const turn = (roll, back) => {
    // backは寝かせた角度（0で直立）。右向き、上向き、手前向きの、真上の成分
    const R = Math.PI / 180;
    const x = -Math.sin(roll * R);
    const y = Math.cos(roll * R) * Math.cos(back * R);
    const z = Math.cos(roll * R) * Math.sin(back * R);
    const beta = Math.asin(y) / R; // gammaは±90度の範囲
    const gamma = Math.atan2(-x, z) / R;
    return [beta, gamma];
  };
  for (const back of [10, 30, 45, 70]) for (const roll of [-12, -3, 0, 5, 15]) near(rollOf(...turn(roll, back)), roll, 1e-6, `${back} ${roll}`);
  // 横置き（スマホの上が左。画面の回転は90度）では、スマホの右が真上になる。右へ10度傾けると、真上はスマホの上向きへ寄る
  const R = Math.PI / 180;
  const beta = Math.asin(Math.sin(10 * R) * 1) / R;
  const gamma = -90;
  near(rollOf(beta, gamma, 90), 10, 1e-6);
  assert.equal(rollOf(null, 3), null);
});

test('スマホ：「今を水平にする」で、取付けの傾きを引く', () => {
  const phone = new Phone(biwa, () => 0);
  const s = new Session(biwa, phone);
  assert.equal(s.last.v.roll, null);
  phone.tilt(4);
  s.step(1);
  near(s.last.v.roll, 4, 0.01);
  phone.level();
  phone.tilt(9);
  s.step(1);
  near(s.last.v.roll, 5, 0.01);
});

// 測位を1秒ごとに渡す。linesは [東, 北, 誤差, 対地速度, 測った時刻の遅れ]
function feed(site, lines, gain = 5, from = { lat: 43, lon: 141 }) {
  let now = 1000;
  const phone = new Phone(site, () => now);
  phone.gain = gain;
  const s = new Session(site, phone);
  const proj = Core.makeProj(from);
  const out = [];
  for (const [x, y, acc, gs = null, late = 0.2] of lines) {
    phone.fix({ ...proj.toLL([x, y]), acc, gs, track: null, at: now - late });
    s.step(1);
    now += 1;
    out.push(s.last);
  }
  return { phone, s, out };
}
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('スマホ：測り始めの粗い位置では始めず、その後の補正を、歩き出したとみなさない', () => {
  const base = biwa.proj.toXY(Venues.biwa.base);
  const north = times(60, (i) => [0, 1.4 * i, 5, 1.4]);
  for (const first of [[600, 0, 1000], [20, 0, 35], [14, 0, 19]]) {
    for (const gs of [0, null]) {
      const { s, out } = feed(biwa, [first, ...times(60, () => [0, 0, 5, gs]), ...north.map((k) => [...k.slice(0, 3), gs === null ? null : 1.4])]);
      const still = out[59].v.pos;
      assert.ok(Core.dist(base, still) < 1, `${first} ${gs} 歩く前に動いた ${Core.dist(base, still)}`);
      near(Core.bearing(base, s.last.v.pos), Venues.biwa.base.dir, 3, '向き');
      near(Core.dist(base, s.last.v.pos), 1.4 * 59 * 5, 15, '距離');
    }
  }
  const { phone } = feed(biwa, times(5, () => [0, 0, 60]));
  assert.equal(phone.count, 0);
  assert.equal(phone.acc, 60);
});

test('スマホ：会場の中で始めれば、初めの測位が粗くても、会場の中と分かる', () => {
  const from = { lat: 35.1185, lon: 138.6322 };
  const { phone, s } = feed(fuji, [[700, 0, 1000], ...times(20, (i) => [0, 2 * i, 5, 2])], 5, from);
  assert.equal(phone.real, true);
  near(s.last.v.gs, 2, 0.01);
});

test('スマホ：速度が届かない端末では、止まっているときの揺れを速度にしない。歩けば、およその速さが出る', () => {
  let seed = 1;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  let [x, y] = [0, 0];
  const shake = times(600, () => [(x += -x / 20 + 3 * rand()), (y += -y / 20 + 3 * rand()), 8]);
  const { s, out } = feed(biwa, shake);
  assert.ok(out.every((k) => !(k.v.gs > 0)), String(Math.max(...out.map((k) => k.v.gs || 0))));
  assert.equal(s.flown, 0);
  const walk = feed(biwa, times(60, (i) => [0, 1.4 * i, 5]));
  near(walk.s.last.v.gs, 7, 0.5);
});

test('スマホ：前に測った古い位置は使わない。時計がずれた端末では、ずれを引いて使う', () => {
  const old = feed(biwa, [[300, 0, 5, 0, 300], ...times(5, () => [0, 0, 5, 0])]);
  assert.equal(old.out[0].v.pos, null);
  near(Core.dist(biwa.proj.toXY(Venues.biwa.base), old.s.last.v.pos), 0, 0.5);
  const { out } = feed(biwa, times(10, () => [0, 0, 5, 0, 300]));
  assert.equal(out[1].v.pos, null);
  assert.ok(out.slice(3).every((k) => k.v.pos));
});

test('傾きが分からないときに「今を水平にする」を押しても、前に合わせた水平を残す', () => {
  const p = new Phone(biwa);
  p.tilt(4);
  p.level();
  p.tilt(null);
  p.level();
  assert.equal(p.zero, 4);
});
