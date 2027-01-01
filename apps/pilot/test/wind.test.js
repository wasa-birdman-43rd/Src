// 風の計算と、受信の割合。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const { Session } = require('../web/session.js');

const near = (a, b, e, name = '') => assert.ok(Math.abs(a - b) <= e, `${name} ${a} と ${b}`);
const turnTo = (a, b) => Math.abs(Core.norm360(a - b + 180) - 180);
// 風(東, 北)の中を、機首headへ対気速度speedで飛んだときの値。slipは横滑り [度]
const fly = (now, head, [wx, wy], { speed = 7, slip = 0, ...more } = {}) => {
  const a = Core.move([0, 0], head + slip, speed);
  const g = [a[0] + wx, a[1] + wy];
  return { now, speed, speedFrom: 'ピトー管', heading: Core.norm360(head), gs: Math.hypot(...g), track: Core.bearing([0, 0], g), ...more };
};
const run = (sec, make, w = new Core.Wind(), from = 0) => {
  for (let i = 0; i < sec * 10; i++) w.push(make(from + i / 10));
  return w;
};

test('風：どの向きへ飛んでも、同じ風を同じ向きで出す', () => {
  for (const head of [0, 45, 133, 200, 290, 359]) {
    for (const [wind, to] of [[[2, 0], 90], [[0, -3], 180], [[-1, 1], 315]]) {
      const w = run(20, (t) => fly(t, head, wind)).read(20);
      near(w.speed, Math.hypot(...wind), 0.01, `機首${head}`);
      assert.ok(turnTo(w.to, to) < 0.5, `機首${head} ${w.to} と ${to}`);
    }
  }
});

test('風：来る側の呼び方。左右を逆にしない', () => {
  const to = (d) => ({ speed: 2, to: d });
  // 北へ飛んでいて、東へ吹く風は、左（西）から来る
  assert.deepEqual(Core.windFrom(to(90), 0), { point: '西', side: '左' });
  assert.deepEqual(Core.windFrom(to(90), 180), { point: '西', side: '右' });
  assert.deepEqual(Core.windFrom(to(180), 0), { point: '北', side: '正面' });
  assert.deepEqual(Core.windFrom(to(180), 180), { point: '北', side: '後ろ' });
  assert.deepEqual(Core.windFrom(to(270), 45), { point: '東', side: '右前' });
  assert.equal(Core.windFrom(to(0), null).side, null);
});

test('風：値がたまるまでと、材料が1つでも欠けたときは出さない', () => {
  assert.equal(run(9, (t) => fly(t, 0, [2, 0])).read(9), null);
  for (const k of ['speed', 'heading', 'gs', 'track']) assert.equal(run(30, (t) => ({ ...fly(t, 0, [2, 0]), [k]: null })).read(30), null, k);
  assert.equal(run(30, (t) => fly(t, 0, [2, 0], { speed: 3 })).read(30), null, '遅いとき');
  assert.equal(run(30, (t) => fly(t, 0, [2, 0], { speedDiffers: true })).read(30), null, '2つの対気速度が食い違うとき');
});

test('風：材料が途切れたら、30 sで消える。古い風を出し続けない', () => {
  const w = run(20, (t) => fly(t, 0, [2, 0]));
  assert.ok(w.read(45));
  assert.equal(w.read(51), null);
});

test('風：長く途切れた後は、前の風を出さず、たまるまで待つ', () => {
  const w = run(60, (t) => fly(t, 0, [3, 0]));
  run(600, (t) => ({ ...fly(t, 0, [3, 0]), gs: null }), w, 60);
  run(9, (t) => fly(t, 0, [-3, 0]), w, 660);
  assert.equal(w.read(669), null);
  run(3, (t) => fly(t, 0, [-3, 0]), w, 669);
  assert.ok(turnTo(w.read(672).to, 270) < 1);
});

test('風：短い途切れの後は、前の風を途切れた分だけ薄める', () => {
  const w = run(60, (t) => fly(t, 0, [3, 0]));
  run(25, (t) => ({ ...fly(t, 0, [3, 0]), gs: null }), w, 60);
  run(5, (t) => fly(t, 0, [-3, 0]), w, 85);
  assert.ok(turnTo(w.read(90).to, 270) < 1, '5 sで新しい向きになる');
});

test('風：1 m/s以下では、向きを言い切らない', () => {
  assert.equal(Core.windClear(null), false);
  assert.equal(Core.windClear({ speed: 1.4 }), false);
  assert.equal(Core.windClear({ speed: 1.6 }), true);
  // 無風でも、横滑りが5度、対気速度のずれが0.3 m/sあると、風があるように見える
  const r = run(40, (t) => ({ ...fly(t, 0, [0, 0], { slip: 5 }), speed: 7.3 })).read(40);
  assert.ok(r.speed > 0.5 && !Core.windClear(r), `${r.speed}`);
});

test('風：旋回中は平均に入れない', () => {
  const w = run(20, (t) => fly(t, 0, [2, 0]));
  // 毎秒8度で回り、12度横滑りする
  run(15, (t) => fly(t, (t - 20) * 8, [2, 0], { slip: 12 }), w, 20);
  const r = w.read(35);
  near(r.speed, 2, 0.25);
  assert.ok(turnTo(r.to, 90) < 10, `${r.to}`);
});

test('風：測る物が替わったら、前の平均と混ぜない', () => {
  const w = run(20, (t) => fly(t, 0, [2, 0]));
  w.push(fly(20, 0, [2, 0], { speedFrom: '風車' }));
  assert.equal(w.read(20), null);
});

test('風：変わった風に、30 sほどで追いつく', () => {
  const w = run(60, (t) => fly(t, 0, [2, 0]));
  run(35, (t) => fly(t, 0, [-2, 0]), w, 60);
  const r = w.read(95);
  assert.ok(turnTo(r.to, 270) < 1 && r.speed > 1.4, JSON.stringify(r));
});

test('受信の割合：届いた数から出す。全部届かなければ0', () => {
  const r = new Core.Reception();
  assert.equal(r.read(0), null);
  for (let i = 0; i < 200; i++) r.push(i / 10);
  near(r.read(19.9), 100, 1);
  for (let i = 200; i < 300; i++) if (i % 2) r.push(i / 10);
  near(r.read(29.9), 50, 1);
  assert.equal(r.read(60), 0);
});

test('通し：偽データの風を、符号化を通しても当てる', () => {
  for (const [key, sec] of [['biwa', 60], ['fujikawa', 30]]) {
    const s = new Session(new Core.Site(Venues[key], Lake), 'cruise');
    const { wind, v } = s.step(sec);
    const [x, y] = s.demo.wind;
    near(wind.speed, Math.hypot(x, y), 0.4, key);
    assert.ok(turnTo(wind.to, Core.bearing([0, 0], [x, y])) < 20, `${key} ${wind.to}`);
    assert.ok(v.pos);
  }
});

test('通し：受信が悪い場面では割合が下がり、途切れた場面では0になる', () => {
  const site = new Core.Site(Venues.biwa, Lake);
  const r = (k) => new Session(site, k).step(30).reception;
  assert.ok(r('cruise') >= 99);
  near(r('weak'), 55, 6);
  assert.equal(r('nolink'), 0);
});

test('距離：5 mと10 mに丸める。位置が無い、古い、誤差が大きいときは出さない', () => {
  const me = { pos: [0, 0], acc: 4, at: 10 };
  assert.equal(Core.gap([18, 16], me, 10), 25);
  assert.equal(Core.gap([0, 2], me, 10), 0);
  assert.equal(Core.gap([0, 146], me, 10), 150);
  assert.equal(Core.gap(null, me, 10), null);
  assert.equal(Core.gap([0, 20], null, 10), null);
  assert.equal(Core.gap([0, 20], me, 12.5), null, '古い');
  for (const acc of [11, null, NaN]) assert.equal(Core.gap([0, 20], { ...me, acc }, 10), null);
});

test('通し：追走の距離は20〜30 mあたりで、受信が途切れたら消える', () => {
  const site = new Core.Site(Venues.biwa, Lake);
  const g = (k) => {
    const s = new Session(site, k);
    const { v } = s.step(40);
    return Core.gap(v.pos, s.chaser, v.now);
  };
  assert.ok(g('cruise') >= 20 && g('cruise') <= 30);
  assert.ok(g('weak') > 60);
  assert.equal(g('nolink'), null);
});

test('通し：受信の割合は、画面を描く間隔が変わっても同じ', () => {
  const site = new Core.Site(Venues.biwa, Lake);
  for (const d of [0.1, 0.1083, 0.1167, 0.15, 0.34]) {
    for (const [k, want] of [['weak', 55], ['cruise', 100]]) {
      const s = new Session(site, k);
      for (let t = 0; t < 40; t += d) s.step(d);
      near(s.last.reception, want, 6, `${k} ${d}`);
      near(s.last.v.now, 50, 1);
    }
  }
});
