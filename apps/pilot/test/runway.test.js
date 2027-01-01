const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');

const field = new Core.Site(Venues.fujikawa);
const quiet = { top: null, zone: null };
const at = (pos, track, more = {}) => ({ now: 0, pos, gs: 7, track, heading: track, speed: 7.2, alt: 3, link: true, ...more });

// ---- 富士川：滑走路 ----

const CHOICES = Venues.fujikawa.choices.map((c) => c.key);
const onRun = (key) => {
  const n = Core.makeNav(field, key);
  n.flying = true;
  const r = n.run;
  const put = (ahead, side, yaw = 0, more = {}) => at(Core.move(Core.move(r.from, r.dir, ahead), r.dir + 90, side), r.dir + yaw, { gs: 7, alt: 1.5, ...more });
  return { n, r, put };
};

test('滑走路：長さと向きが、滑走路18/36、850 mと合う', () => {
  for (const [key, dir] of [['south-full', 170], ['north-full', 350]]) {
    const { r } = onRun(key);
    assert.ok(Math.abs(r.length - 850) < 20, `${r.length}`);
    assert.ok(Math.abs(Core.norm180(r.dir - dir)) < 3, `${r.dir}`);
  }
});

for (const key of CHOICES) {
  test(`滑走路：${key}で、どちらへずれても中心へ戻る側を出す`, () => {
    for (const side of [-5.5, 5.5]) {
      const { n, put } = onRun(key);
      const v = put(150, side);
      const out = n.update(v);
      assert.equal(out.cmd, side > 0 ? -1 : 1);
      assert.ok(Math.abs(out.off - side) < 0.01);
      assert.equal(Core.panel(v, out, quiet).word, side > 0 ? '左へ' : '右へ');
    }
  });
  test(`滑走路：${key}の端に近づいたら、中心へ戻る側の警報を出す`, () => {
    for (const side of [-10, 10]) {
      const { n, put } = onRun(key);
      const z = n.update(put(150, side)).zone;
      assert.equal(z.level, 'warning');
      assert.equal(z.dir, side > 0 ? -1 : 1);
      assert.deepEqual([z.way.name, Math.round(z.way.dist)], ['中心', 10]);
      assert.doesNotMatch(`${z.way.name}${z.sub || ''}`, /右|左/, '指示と逆の向きの字を並べない');
    }
  });
}

test('滑走路：曲がり終えて「直進」になったら、赤い枠のままにしない', () => {
  const { n, put } = onRun('north-full');
  const v = put(150, 9.5);
  const out = n.update(v);
  const p = (zone) => Core.panel(v, out, { top: 'zoneWarn', zone });
  assert.equal(p({ level: 'caution', dir: 0 }).tone, 'caution');
  assert.equal(p({ level: 'warning', dir: -1 }).tone, 'warning');
  assert.equal(p({ level: 'warning', dir: 0, stop: true }).tone, 'warning');
});

test('滑走路：まだ中心にいても、外へ速く向かっていれば早めに知らせる', () => {
  const { n, put } = onRun('south-full');
  assert.equal(n.update(put(150, 2, 0)).zone, null);
  assert.equal(n.update(put(150, 2, 20)).zone.dir, -1);
});

test('滑走路：減速の位置までの距離を出し、過ぎたら減速に変わる', () => {
  for (const key of CHOICES) {
    const { n, r, put } = onRun(key);
    let v = put(r.slow - 120, 0);
    let out = n.update(v);
    assert.deepEqual([out.way.name, Math.round(out.way.dist)], ['減速', 120]);
    assert.equal(Core.panel(v, out, quiet).tone, 'quiet');
    v = put(r.slow + 1, 0);
    out = n.update(v);
    assert.equal(Core.panel(v, out, quiet).word, '減速');
    assert.equal(out.way.name, '滑走路の端');
  }
});

test('滑走路：半分の試験では、横道の手前で減速する', () => {
  const half = field.proj.toXY({ lat: 35.121 - 13 / 111195, lon: 138.6317 });
  for (const key of ['north-half', 'south-half']) {
    const { r } = onRun(key);
    const [ahead] = Core.along(half, r.from, r.dir);
    assert.ok(Math.abs(ahead - r.slow - 30) < 15, `${key} ${ahead - r.slow}`);
  }
});

test('滑走路：端が近いのに速いままなら、止まるを出す', () => {
  const { n, r, put } = onRun('north-full');
  const a = new Core.Alarms();
  const v = put(r.length - 45, 0);
  a.update(v, n.update(v), Venues.fujikawa);
  const w = { ...v, now: 1 };
  const out = n.update(w);
  const p = Core.panel(w, out, a.update(w, out, Venues.fujikawa));
  assert.deepEqual([p.word, p.tone], ['止まる', 'warning']);
});

test('滑走路：滑走中と着陸の間は、速度が低くても警報を出さない', () => {
  const { n, put } = onRun('north-full');
  const a = new Core.Alarms();
  for (let t = 0; t < 5; t++) {
    const v = put(50 + t * 4, 0, 0, { now: t, gs: 4, speed: 4, alt: 0.3 });
    assert.equal(a.update(v, n.update(v), Venues.fujikawa).top, null);
  }
  let top;
  for (let t = 5; t < 8; t++) {
    const v = put(80 + t * 4, 0, 0, { now: t, gs: 5, speed: 5, alt: 1.5 });
    top = a.update(v, n.update(v), Venues.fujikawa).top;
  }
  assert.equal(top, 'speedLow');
});
