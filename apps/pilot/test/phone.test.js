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
