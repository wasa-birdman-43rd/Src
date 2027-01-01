// 偽データで、発進から終わりまで飛ばす。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const { Demo, scenesOf } = require('../web/demo.js');
const Frame = require('../web/frame.js');

const site = new Core.Site(Venues.biwa, Lake);
const field = new Core.Site(Venues.fujikawa);
const CHOICES = Venues.fujikawa.choices.map((c) => c.key);

const fly = (s, key, limit) => {
  const d = new Demo(s, key);
  const store = new Core.Store(s);
  const n = Core.makeNav(s, key);
  const a = new Core.Alarms();
  const alarms = new Set();
  const legs = [0];
  const words = [];
  let t = 0;
  for (; t < limit && !n.arrived; t += 0.1) {
    d.step(0.1);
    for (const f of d.frames()) store.push(Frame.decode(f), t);
    const v = store.read(t);
    const out = n.update(v);
    const r = a.update(v, out, s.venue);
    if (r.top) alarms.add(r.top);
    if (legs.at(-1) !== n.leg) legs.push(n.leg);
    const w = Core.panel(v, out, r).word;
    if (words.at(-1) !== w) words.push(w);
  }
  return { n, d, t, legs, words, alarms: [...alarms] };
};

for (const order of ['south', 'north']) {
  test(`通し：琵琶湖を${order}から回り、警報なしで着水区域に着く`, () => {
    const r = fly(site, order, 9000);
    assert.ok(r.n.arrived, `t=${r.t} leg=${r.n.leg}`);
    assert.deepEqual(r.legs, [0, 1, 2, 3]);
    assert.deepEqual(r.alarms, []);
    assert.equal(r.words.filter((w) => w === '右旋回').length, 3, r.words.join('→'));
  });
}

for (const key of CHOICES) {
  test(`通し：富士川を${key}で飛び、警報なしで滑走路の中に止まる`, () => {
    const r = fly(field, key, 600);
    assert.ok(r.n.arrived, `t=${r.t}`);
    assert.deepEqual(r.alarms, []);
    const [ahead, right] = Core.along(r.d.p, r.n.run.from, r.n.run.dir);
    assert.ok(ahead < r.n.run.length && Math.abs(right) < 5, `${ahead} ${right}`);
    assert.ok(r.words.includes('減速'), r.words.join('→'));
  });
}

test('すべての場面が、両方の会場で、例外なく動く', () => {
  for (const s of [site, field]) {
    for (const c of s.venue.choices) {
      const d = new Demo(s, c.key);
      for (const scene of scenesOf(s.venue.type)) {
        d.set(scene.key);
        for (let i = 0; i < 200; i++) {
          d.step(0.1);
          d.frames().forEach((f) => assert.ok(Frame.decode(f)));
        }
      }
    }
  }
});
