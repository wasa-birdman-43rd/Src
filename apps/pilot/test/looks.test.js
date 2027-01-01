// 見せ方の案と設定、偽データの場面。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const Frame = require('../web/frame.js');
const Looks = require('../web/looks.js');
const { Demo, scenesOf } = require('../web/demo.js');
const { biwa } = require('./helpers.js');

test('案：どれも使える値だけでできていて、互いに違う', () => {
  for (const p of Looks.PLANS) {
    const s = Looks.planOf(p.key);
    assert.deepEqual(Looks.clean(s), s);
    assert.equal(Looks.planFor(s), p.key);
  }
});

test('設定：1つ変えると案から外れ、残した設定はそのまま読める', () => {
  const s = { ...Looks.planOf('2'), color: 'dark' };
  assert.equal(Looks.planFor(s), null);
  assert.deepEqual(Looks.clean(JSON.parse(JSON.stringify(s))), s);
  assert.equal(Looks.planFor({ ...Looks.planOf('2'), voice: '1', slow: '1' }), '2', '声と「遅い」は、見た目の案に含めない');
  assert.equal(Looks.planFor({ ...Looks.planOf('2'), warn: 'inside' }), null);
});

test('案：選び直しても、声と「遅い」の設定は残る', () => {
  const now = { ...Looks.planOf('5'), color: 'dark', voice: '1', slow: '1' };
  assert.deepEqual(Looks.choose(now, '2'), { ...Looks.planOf('2'), voice: '1', slow: '1' });
});

test('設定：声の設定も残る。「全体」では北が上で、案4と同じ見え方になる', () => {
  assert.equal(Looks.clean({ voice: '1' }).voice, '1');
  const s = { ...Looks.planOf('1'), range: 'all' };
  assert.equal(Looks.shown(s).up, 'north');
  assert.equal(Looks.planFor(s), '4');
  assert.equal(s.up, 'track', '範囲を戻したら、選んだ向きに戻る');
});

test('設定：壊れた設定や知らない値は使わない', () => {
  for (const bad of [null, undefined, 5, 'x', [], { layout: 'zzz', more: 1 }]) assert.deepEqual(Looks.clean(bad), Looks.planOf(Looks.FIRST));
});

// 場面を、符号化から判定まで通す
const play = (site, key, sec) => {
  const d = new Demo(site, key);
  const store = new Core.Store(site);
  const zone = new Core.Zone(site);
  const words = [];
  for (let i = 1; i <= sec * 10; i++) {
    d.step(0.1);
    for (const f of d.frames()) store.push(Frame.decode(f), i / 10);
    const v = store.read(i / 10);
    const w = Core.notice(v, zone.update(v), 'inside')?.word || '';
    if (words.at(-1) !== w) words.push(w);
  }
  return { d, words };
};

for (const venue of Object.values(Venues)) {
  const site = new Core.Site(venue, Lake);
  test(`場面：${venue.name}の全部が動き、知らせは決まった場面だけで出る`, () => {
    for (const { key } of scenesOf(venue.type)) {
      const { words } = play(site, key, 180);
      const want = { zone: ['', '禁止区域の中', ''], nopos: ['', '位置なし'], nolink: ['', '受信なし'] }[key] || [''];
      assert.deepEqual(words, want, key);
    }
  });
}

test('通し：琵琶湖を最後まで飛んでも、禁止区域の知らせは出ない', () => {
  const { d, words } = play(biwa, 'launch', 6500);
  assert.ok(d.done);
  assert.deepEqual(words, ['']);
});

test('初めの案：速度重視で、風と回転数は消してあり、予報はパイロットの設定に無い', () => {
  const s = Looks.clean(null);
  assert.equal(Looks.planFor(s), Looks.FIRST);
  assert.deepEqual([s.layout, s.wind, s.rpm, s.lean, s.warn, s.slow, s.voice], ['speed', '0', '0', '1', 'ahead', '0', '0']);
  for (const p of Looks.PLANS) if (p.key !== Looks.FIRST) assert.deepEqual([Looks.planOf(p.key).wind, Looks.planOf(p.key).warn], ['1', 'early']);
  assert.ok(!Looks.SETTINGS.some((x) => x.key === 'mesh'));
});
