// 実行：node --test apps/pilot/test/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const Frame = require('../web/frame.js');

const site = new Core.Site(Venues.biwa, Lake);
const shore = site.shore;
const Course = Venues.biwa;
// 岸のない広い水面。案内だけを見る試験に使う。
const open = { signed: () => 1e6 };

const nav = (order = 'south', s = shore) => {
  const n = Core.makeNav(site, order);
  n.shore = s;
  n.flying = true;
  return n;
};
const quiet = { top: null, zone: null };
const at = (pos, track, more = {}) => ({ now: 0, pos, gs: 7, track, heading: track, speed: 7.2, alt: 3, link: true, ...more });
const midLeg = (n, leg, side = 0) => {
  const w = n.route.list[leg];
  const from = leg ? n.route.list[leg - 1].aim : n.route.start;
  const b = Core.bearing(from, w.aim);
  n.leg = leg;
  return { b, p: Core.move(Core.move(w.aim, b, -4000), b + 90, side) };
};

// ---- 左右の向き。逆に出すと危険なので、行きと帰り、北と南の両方で見る ----

for (const order of ['south', 'north']) {
  for (const leg of [0, 1, 2, 3]) {
    test(`左右：${order}の区間${leg}で、どちらへずれても戻る側を出す`, () => {
      for (const side of [-1500, 1500]) {
        const n = nav(order, open);
        const { b, p } = midLeg(n, leg, side);
        const out = n.update(at(p, b));
        assert.equal(out.cmd, side > 0 ? -1 : 1);
        const panel = Core.panel(at(p, b), out, quiet);
        assert.equal(panel.word, side > 0 ? '左へ' : '右へ');
        assert.equal(panel.tone, 'act');
      }
    });
    test(`直進：${order}の区間${leg}で、ずれていなければ何も求めない`, () => {
      const n = nav(order, open);
      const { b, p } = midLeg(n, leg);
      const out = n.update(at(p, b + 5));
      assert.equal(out.cmd, 0);
      assert.equal(Core.panel(at(p, b), out, quiet).tone, 'quiet');
    });
  }
}

test('北をまたぐ角度でも左右が逆にならない', () => {
  const n = nav('south', open);
  n.route.list[0].aim = [0, 5000];
  assert.equal(n.update(at([0, 0], 340)).cmd, 1);
  const m = nav('south', open);
  m.route.list[0].aim = [0, 5000];
  assert.equal(m.update(at([0, 0], 20)).cmd, -1);
});

test('横風では、機首でなく進んでいる向きで案内する', () => {
  const n = nav('south', open);
  const { b, p } = midLeg(n, 0);
  assert.equal(n.update(at(p, b, { heading: b + 25 })).cmd, 0);
});

test('遅いときは機首方位で案内し、どちらもなければ矢印を出さない', () => {
  const n = nav('south', open);
  const { b, p } = midLeg(n, 0);
  assert.equal(n.update(at(p, b + 90, { gs: 1, heading: b })).cmd, 0);
  const out = n.update(at(p, b, { gs: 1, heading: null }));
  assert.equal(out.ok, false);
  assert.equal(Core.panel(at(p, b), out, quiet).word, '向き不明');
});

test('小さなゆれで「右へ」と「直進」が入れ替わり続けない', () => {
  const n = nav('south', open);
  const { b, p } = midLeg(n, 0);
  const got = [13, 11, 13, 9, 7, 5, 7, 11].map((e) => n.update(at(p, b - e)).cmd);
  assert.deepEqual(got, [1, 1, 1, 1, 1, 0, 0, 0]);
});

test('真後ろの近くで左右が入れ替わり続けない', () => {
  const n = nav('south', open);
  const { b, p } = midLeg(n, 0);
  const got = [170, 179, 181, 185, 179].map((e) => n.update(at(p, b - e)).cmd);
  assert.deepEqual(got, [1, 1, 1, 1, 1]);
});

// ---- 旋回点 ----

test('旋回点の真横を過ぎるまで、次へ切り替えない', () => {
  const n = nav('south', open);
  const w = n.route.list[0];
  n.update(at(Core.move(w.aim, w.in, -5), w.in));
  assert.equal(n.leg, 0);
  n.update(at(Core.move(w.aim, w.in, Course.pass.beyond + 5), w.in));
  assert.equal(n.leg, 1);
});

test('遠く離れて通り過ぎても、回ったことにしない', () => {
  const n = nav('south', open);
  const w = n.route.list[0];
  const p = Core.move(Core.move(w.at, w.in, 200), w.in + 90, 900);
  n.update(at(p, w.in));
  assert.equal(n.leg, 0);
});

test('旋回点を左に見て通ったら左旋回、右に見て通ったら右旋回', () => {
  for (const [side, cmd, word] of [[1, -1, '左旋回'], [-1, 1, '右旋回']]) {
    const n = nav('south', open);
    const w = n.route.list[0];
    const p = Core.move(Core.move(w.at, w.in, 50), w.in + 90, side * 100);
    const v = at(p, w.in);
    const out = n.update(v);
    assert.equal(out.cmd, cmd);
    assert.equal(Core.panel(v, out, quiet).word, word);
  }
});

// ---- 禁止区域 ----

test('発進直後に左へそれたら、赤で右へを出す', () => {
  const n = nav();
  const w = n.route.list[0];
  const p = Core.move(n.route.start, w.in, 150);
  const out = n.update(at(p, w.in - 50));
  assert.equal(out.zone.level, 'warning');
  assert.equal(out.zone.dir, 1);
});

test('まっすぐ発進したときは、岸の近くでも警報を出さない', () => {
  for (const order of ['south', 'north']) {
    const n = nav(order);
    const w = n.route.list[0];
    for (let d = 0; d < 1500; d += 20) {
      assert.equal(n.update(at(Core.move(n.route.start, w.in, d), w.in, { now: d / 7 })).zone, null, `${order} ${d} m`);
    }
  }
});

test('岸へ向かうと注意から警報に変わり、岸と反対の側を出す', () => {
  const n = nav();
  n.leg = 1;
  // 東側の湖岸に沿って南へ飛びながら、少しずつ岸（左）へ寄る
  const start = site.proj.toXY({ lat: 35.33, lon: 136.24 });
  assert.ok(shore.signed(start) > 500);
  const seen = [];
  for (let d = 0; d < 3000; d += 7) {
    const out = n.update(at(Core.move(start, 135, d), 135, { now: d / 7 }));
    if (out.zone) seen.push([out.zone.level, out.zone.dir]);
    if (out.zone && out.zone.clear < 0) break;
  }
  assert.equal(seen[0][0], 'caution');
  assert.equal(seen.at(-1)[0], 'warning');
  assert.ok(seen.every((s) => s[1] === 1), '南東へ飛んで東の岸に近づくので、いつも右へ');
});

test('目標への直線が禁止区域にかかる間は、そちらへ曲がらせない', () => {
  const n = nav();
  n.leg = 1;
  const wall = { signed: (p) => 1000 - p[0] }; // 東側が岸
  n.shore = wall;
  n.route.list[1].aim = [3000, 2000];
  const out = n.update(at([400, 0], 0));
  assert.equal(out.zone, null);
  assert.equal(out.detour, true);
  assert.notEqual(out.cmd, 1, '岸は右にある');
});

// ---- 古い値を、今の値として出さない ----

test('届かなくなった値は消える', () => {
  const s = new Core.Store(site);
  s.push(Frame.decode(Frame.encodeFlight({ seq: 1, t: 0, pitot: 7.1, alt: 3, rpm: 90, heading: 10 })), 100);
  s.push(Frame.decode(Frame.encodePosition({ seq: 1, fix: 4, age: 0.1, lat: 35.3, lon: 136.1, gs: 7, track: 10 })), 100);
  let v = s.read(100.5);
  assert.equal(v.speed, 7.1);
  assert.ok(v.pos);
  v = s.read(101.2);
  assert.equal(v.speed, null);
  assert.equal(v.alt, null);
  assert.ok(v.pos);
  v = s.read(101.6);
  assert.equal(v.pos, null);
  assert.equal(v.track, null);
});

test('基板の中で古くなった位置も消える', () => {
  const s = new Core.Store(site);
  s.push(Frame.decode(Frame.encodePosition({ seq: 1, fix: 4, age: 2, lat: 35.3, lon: 136.1, gs: 7, track: 10 })), 100);
  assert.equal(s.read(100).pos, null);
});

test('ピトー管だけが切れたら風車の値を出し、どちらの値かを示す', () => {
  const s = new Core.Store(site);
  s.push(Frame.decode(Frame.encodeFlight({ seq: 1, t: 0, pitot: 0, wind: 7.3 })), 0);
  assert.deepEqual([s.read(0).speed, s.read(0).speedFrom], [0, 'ピトー管']);
  s.push(Frame.decode(Frame.encodeFlight({ seq: 2, t: 0, wind: 7.3 })), 0);
  assert.deepEqual([s.read(0).speed, s.read(0).speedFrom], [7.3, '風車']);
});

test('数字はならすが、読めなくなったらすぐ消す', () => {
  const s = new Core.Steady(0.5);
  assert.equal(s.push(7, 0), 7);
  assert.equal(s.push(8, 0.1), 7);
  assert.equal(s.push(null, 0.2), null);
  assert.equal(s.push(6, 0.3), 6);
});

test('位置も受信もないときは、矢印を出さない', () => {
  const n = nav();
  const v = { now: 0, link: false, pos: null };
  const p = Core.panel(v, n.update(v), quiet);
  assert.equal(p.word, '受信なし');
  assert.equal(p.tone, 'none');
});

// ---- 警報の優先順位 ----

const all = { speed: true, altLow: true, altHigh: true };

test('速度が低いときは、禁止区域より先に出す', () => {
  const a = new Core.Alarms();
  const z = { level: 'warning', dir: 1, clear: 50, why: 'zone' };
  const v = { now: 0, speed: 5, alt: 3, pos: [0, 0] };
  const n = { flying: true, arrived: false, zone: z, watch: all };
  a.update(v, n, Course);
  const r = a.update({ ...v, now: 1 }, n, Course);
  assert.equal(r.top, 'speedLow');
  assert.ok(r.active.includes('zoneWarn'));
});

test('一瞬だけの値では警報を出さず、飛ぶ前は出さない', () => {
  const a = new Core.Alarms();
  const n = { flying: true, arrived: false, zone: null, watch: all };
  assert.equal(a.update({ now: 0, speed: 5, alt: 3 }, n, Course).top, null);
  assert.equal(a.update({ now: 0.2, speed: 7, alt: 3 }, n, Course).top, null);
  assert.equal(a.update({ now: 0.5, speed: 5, alt: 3 }, n, Course).top, null);
  const b = new Core.Alarms();
  const m = Core.makeNav(site, 'south');
  for (let t = 0; t < 30; t++) {
    const v = at(m.route.start, 240, { now: t, gs: 0, speed: 5, alt: 10 });
    assert.equal(b.update(v, m.update(v), Course).top, null);
  }
});

test('測れなくなった値の警報は残さない', () => {
  const a = new Core.Alarms();
  const n = { flying: true, arrived: false, zone: null, watch: all };
  a.update({ now: 0, speed: 5, alt: 3 }, n, Course);
  assert.equal(a.update({ now: 1, speed: 5, alt: 3 }, n, Course).top, 'speedLow');
  assert.equal(a.update({ now: 1.1, speed: null, alt: 3 }, n, Course).top, null);
});

test('境目がnullなら、その警報を出さない', () => {
  const c = { ...Course, speed: { low: null, min: null, max: null }, alt: { low: null, high: null } };
  const a = new Core.Alarms();
  const n = { flying: true, arrived: false, zone: null, watch: all };
  a.update({ now: 0, speed: 1, alt: 20 }, n, c);
  assert.equal(a.update({ now: 9, speed: 1, alt: 20 }, n, c).top, null);
});

// ---- 表示の桁 ----

test('速度と高度は3文字、距離は10 m刻みか0.1 km刻み', () => {
  assert.deepEqual([7.16, 9.94, 9.96, 10.2, 0, null].map(Core.fmtShort), ['7.2', '9.9', '10', '10', '0.0', '—']);
  assert.deepEqual([10421, 996, 994, 312, null].map((d) => Core.fmtDist(d).join('')), ['10.4km', '1.0km', '990m', '310m', '—']);
});

// ---- 湖岸までの距離 ----

test('束に分けた計算が、全部の線分を調べた結果と一致する', () => {
  const slow = (p) => {
    let best = Infinity;
    let inside = false;
    for (const r of shore.rings) {
      r.forEach((b, i) => {
        const a = r[(i + r.length - 1) % r.length];
        const d = [b[0] - a[0], b[1] - a[1]];
        const q = d[0] ** 2 + d[1] ** 2;
        const t = q ? Math.min(1, Math.max(0, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / q)) : 0;
        best = Math.min(best, Math.hypot(p[0] - a[0] - t * d[0], p[1] - a[1] - t * d[1]));
        if (a[1] > p[1] !== b[1] > p[1] && p[0] < a[0] + ((p[1] - a[1]) * d[0]) / d[1]) inside = !inside;
      });
    }
    return inside ? best : -best;
  };
  let water = 0;
  for (let x = -22000; x < 18000; x += 1370) {
    for (let y = -33000; y < 24000; y += 1930) {
      const d = slow([x, y]);
      water += d > 0;
      assert.ok(Math.abs(shore.signed([x, y]) - d) < 1e-6, `${x} ${y}`);
    }
  }
  assert.ok(water > 100);
  for (const m of Venues.biwa.landmarks) assert.ok(shore.signed(site.proj.toXY(m)) < 0, `${m.name}は陸`);
});
