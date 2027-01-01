// 画面に出た左右だけを見て操舵したとき、安全な側へ戻れるか。レビューで見つかった不具合を、ここに残す。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');

const lake = new Core.Site(Venues.biwa, Lake);
const field = new Core.Site(Venues.fujikawa);
const quiet = { top: null, zone: null };

// 画面の向き（p.dir）だけで操舵する。delayは反応の遅れ [s]、rateは旋回の速さ [度/s]。
function pilot(site, choice, { p, psi, rate = 5, delay = 0.5, limit = 120, speed = 7.2, alt = 2, wind = [0, 0], setup, stop }) {
  const n = Core.makeNav(site, choice);
  n.flying = true;
  n.since = -60;
  setup?.(n);
  const a = new Core.Alarms();
  const seen = [];
  const log = [];
  let turn = 0;
  for (let t = 0; t < limit; t += 0.1) {
    const from = p;
    p = Core.move(p, psi, speed * 0.1);
    p = [p[0] + wind[0] * 0.1, p[1] + wind[1] * 0.1];
    const v = { now: t, pos: p, gs: Core.dist(from, p) * 10, track: Core.bearing(from, p), heading: psi, speed, alt, rpm: 90, link: true };
    const out = n.update(v);
    const s = Core.panel(v, out, a.update(v, out, site.venue));
    seen.push(s.dir || 0);
    const want = (seen[seen.length - 1 - Math.round(delay * 10)] || 0) * rate;
    turn += (want - turn) * Math.min(1, 0.1 / 0.6);
    psi = Core.norm360(psi + turn * 0.1);
    log.push({ t, p, psi, out, s, leg: n.leg });
    if (stop?.(log.at(-1), n)) break;
  }
  return { n, log, end: log.at(-1) };
}

test('滑走路：画面どおりに操舵すると、どちらの端からも中心へ戻り、反対へ飛び出さない', () => {
  for (const key of ['north-full', 'south-full']) {
    for (const rate of [3, 5, 8]) {
      for (const side of [-10, -7, 7, 10]) {
        for (const delay of [0, 0.5, 1]) {
          const r = Core.makeNav(field, key).run;
          const p = Core.move(Core.move(r.from, r.dir, 60), r.dir + 90, side);
          const { log } = pilot(field, key, { p, psi: r.dir, rate, delay, limit: 70 });
          const off = Math.max(...log.filter((l) => l.t > 15).map((l) => Math.abs(l.out.off)));
          assert.ok(off < 6, `${key} 毎秒${rate}度 ${side} m 遅れ${delay}：${off.toFixed(1)} m`);
        }
      }
    }
  }
});

test('滑走路：中心へ戻っている間の警報は、普段の案内と逆の側を出さない', () => {
  for (const key of ['north-full', 'south-full']) {
    for (const side of [-7, 7]) {
      const n = Core.makeNav(field, key);
      n.flying = true;
      const r = n.run;
      const track = r.dir - Math.sign(side) * 14; // 中心へ、急な角度で向かっている
      const out = n.update({ now: 0, pos: Core.move(Core.move(r.from, r.dir, 200), r.dir + 90, side), gs: 7, track, heading: track, alt: 2 });
      assert.equal(out.cmd, Math.sign(side), '行き過ぎないように、反対側を出す');
      assert.equal(out.zone.dir, out.cmd);
    }
  }
});

test('湖：禁止区域に入っても、画面どおりに操舵すれば出られる', () => {
  const shore = lake.shore;
  const n = Core.makeNav(lake, 'south');
  const limit = Venues.biwa.zone.shore;
  // 最初の区間の途中から岸へ寄せて、決めた深さまで入る
  const mid = Core.move(n.route.start, Core.bearing(n.route.start, n.route.list[0].aim), 4000);
  let best = null;
  for (let a = 0; a < 360; a += 10) {
    const d = shore.signed(Core.move(mid, a, 1500));
    if (!best || d < best.d) best = { a, d };
  }
  for (const depth of [30, 100, 200]) {
    let p = mid;
    while (shore.signed(p) > limit - depth) p = Core.move(p, best.a, 5);
    for (const rate of [3, 5, 8]) {
      for (const off of [-60, 0, 60]) {
        const { end } = pilot(lake, 'south', { p, psi: best.a + off, rate, limit: 150, stop: (l) => shore.signed(l.p) > limit + 10 });
        assert.ok(shore.signed(end.p) > limit, `奥${depth} m 毎秒${rate}度 ${off}度：150 sで出られない`);
      }
    }
  }
});

test('湖：発進直後の範囲を出た後は、発進直後の扱いに戻さない', () => {
  const n = Core.makeNav(lake, 'south');
  n.flying = true;
  const b = n.route.list[0].in;
  const near = Core.move(n.route.start, b, 300);
  assert.equal(n.inLaunch(near), true);
  n.update({ now: 0, pos: Core.move(n.route.start, b, 900), gs: 7, track: b, heading: b });
  assert.equal(n.inLaunch(near), false);
});

// 決まった順に並ぶ乱数。毎回同じ条件で試す。
const random = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

test('湖：岸の近くのどこから飛んでも、警報の左右が入れ替わらず、禁止区域に入らない', () => {
  const r = random(7);
  for (let n = 0; n < 60; ) {
    const key = r() < 0.5 ? 'south' : 'north';
    const leg = Math.floor(r() * 4);
    const w = Core.makeNav(lake, key).route.list[leg];
    const p = Core.move(w.at, r() * 360, r() * 9000);
    const shore = lake.shore.signed(p);
    if (shore < 450 || shore > 1000) continue;
    n++;
    const o = { p, psi: r() * 360, rate: [3, 5, 8][Math.floor(r() * 3)], delay: r() * 1.5, wind: Core.move([0, 0], r() * 360, r() * 3) };
    const { log } = pilot(lake, key, { ...o, limit: 200, setup: (m) => Object.assign(m, { leg, launched: true, departed: true }), stop: (_, m) => m.arrived });
    const where = JSON.stringify({ key, leg, ...o });
    const hot = (l) => l.s.tone === 'warning' || l.s.tone === 'caution';
    let words = 0;
    log.forEach((l, i) => {
      const q = log[i - 1];
      if (!q) return;
      if (l.s.word !== q.s.word) words++;
      assert.ok(!(hot(l) && hot(q) && l.s.dir && l.s.dir === -q.s.dir), `${l.t.toFixed(1)} sで左右が反転 ${where}`);
    });
    assert.ok(words <= 20, `言葉が${words}回変わる ${where}`);
    // 岸へ向いて始まったものは、曲がり切れないことがある
    if (log.length > 5 && !hot(log[5])) assert.ok(log.every((l) => lake.shore.signed(l.p) > 350), `禁止区域に入った ${where}`);
  }
});

test('湖：発進から同じ針路で飛んでも、言葉がちらつかない', () => {
  for (const key of ['south', 'north']) {
    for (let off = -60; off <= 60; off += 5) {
      const n = Core.makeNav(lake, key);
      const { log } = pilot(lake, key, { p: n.route.start, psi: n.route.list[0].in + off, rate: 0, limit: 160, setup: (m) => (m.since = 0), stop: (l) => lake.shore.signed(l.p) < 0 && l.t > 5 });
      const words = log.filter((l, i) => i && l.s.word !== log[i - 1].s.word).length;
      assert.ok(words <= 6, `${key} ${off}度：${words}回`);
      for (const l of log) if (l.s.tone === 'warning') assert.notEqual(l.s.word, '直進', `${key} ${off}度 ${l.t.toFixed(1)} s`);
    }
  }
});

test('湖：運搬で動いた後でも、発進位置で止まれば発進前に戻る', () => {
  for (const far of [300, 1500]) {
    const n = Core.makeNav(lake, 'south');
    const a = new Core.Alarms();
    const b = n.route.list[0].in;
    const see = (now, pos, gs, track, speed) => {
      const v = { now, pos, gs, track, heading: track, speed, alt: 9, link: true };
      const out = n.update(v);
      return Core.panel(v, out, a.update(v, out, lake.venue));
    };
    let t = 0;
    for (let d = far; d > 0; d -= 0.5) see((t += 0.1), Core.move(n.route.start, b, d), 5, b + 180, 0);
    for (let i = 0; i < 100; i++) see((t += 0.1), n.route.start, 0.1, b, 0);
    assert.equal(n.flying, false);
    let p = n.route.start;
    let s;
    for (let i = 0; i < 30; i++) s = see((t += 0.1), (p = Core.move(p, b + 45, 0.5)), 5, b + 45, 5);
    assert.deepEqual([s.word, s.tone], ['左へ', 'warning'], `${far} m`);
  }
});

test('湖：旋回点の手前から回り始めるまで、回る向きと逆の案内を出さない', () => {
  for (const key of ['south', 'north']) {
    for (const leg of [0, 1, 2]) {
      for (const side of [-60, -20, -5, 0, 5, 20, 60]) {
        const w = Core.makeNav(lake, key).route.list[leg];
        const p = Core.move(Core.move(w.aim, w.in, -58), w.in + 90, side);
        const { log } = pilot(lake, key, { p, psi: w.in, setup: (m) => (m.leg = leg), limit: 30, stop: (l) => l.leg > leg });
        const words = [...new Set(log.filter((l) => l.leg === leg).map((l) => l.s.word))];
        assert.deepEqual(words, ['直進'], `${key} 区間${leg} 横${side} m`);
        assert.equal(log.at(-1).s.word, '右旋回', `${key} 区間${leg} 横${side} m`);
      }
    }
  }
});

test('湖：どの向きから旋回点へ戻っても、同じ所を回り続けない', () => {
  const open = { venue: lake.venue, proj: lake.proj, shore: { signed: () => 5000 } }; // 岸の影響を除く
  const w = Core.makeNav(open, 'south').route.list[0];
  for (const rate of [3, 5]) {
    for (let a = 0; a < 360; a += 15) {
      for (const yaw of [-4, 4]) {
        const p = Core.move(w.aim, a + 180, 1500);
        const { end } = pilot(open, 'south', { p, psi: a + yaw, rate, limit: 700, setup: (m) => (m.departed = true), stop: (l) => l.leg > 0 });
        assert.equal(end.leg, 1, `毎秒${rate}度 ${a}度から`);
      }
    }
  }
});

test('湖：次に回る向きと逆へ直している間は、旋回の予告を出さない', () => {
  const n = Core.makeNav(lake, 'south');
  n.flying = true;
  const w = n.route.list[0];
  const v = { now: 0, pos: Core.move(w.aim, w.in, -400), gs: 7, track: w.in + 25, heading: w.in + 25, link: true };
  let s = Core.panel(v, n.update(v), quiet);
  assert.deepEqual([s.word, s.next], ['左へ', null]);
  const u = { ...v, now: 1, track: w.in, heading: w.in };
  s = Core.panel(u, n.update(u), quiet);
  assert.deepEqual([s.word, s.next], ['直進', 1]);
});

test('湖：向かい風で遅くなっても、左右がちらつかない', () => {
  const w = Core.makeNav(lake, 'south').route.list[0];
  for (const gs of [1.25, 2.5]) {
    const n = Core.makeNav(lake, 'south');
    n.flying = true;
    const words = [];
    for (let i = 0; i < 600; i++) {
      const v = { now: i / 10, pos: Core.move(w.aim, w.in, -5000), gs: gs + 0.2 * Math.sin(i), track: w.in + 15, heading: w.in, link: true };
      const s = Core.panel(v, n.update(v), quiet).word;
      if (words.at(-1) !== s) words.push(s);
    }
    assert.ok(words.length <= 2, `${gs} m/s：${words.length}回`);
  }
});

test('湖：対地速度が2.3 m/sでも、禁止区域に近づけば警報を出す', () => {
  const n = Core.makeNav(lake, 'south');
  n.flying = true;
  const shore = lake.shore;
  let p = Core.move(n.route.start, n.route.list[0].in, 4000);
  let dir = 0;
  for (let a = 0, low = Infinity; a < 360; a += 10) {
    const d = shore.signed(Core.move(p, a, 1500));
    if (d < low) [low, dir] = [d, a];
  }
  while (shore.signed(p) > Venues.biwa.zone.shore + 20) p = Core.move(p, dir, 5);
  const out = n.update({ now: 0, pos: p, gs: 2.3, track: dir, heading: dir });
  assert.equal(out.zone.level, 'warning');
});

test('湖：飛行中にアプリが再起動しても、残した内容があれば続きから案内する', () => {
  const a = Core.makeNav(lake, 'north');
  Object.assign(a, { flying: true, since: 100, leg: 2 });
  const s = JSON.parse(JSON.stringify(a.snapshot(900)));
  const b = Core.makeNav(lake, 'south');
  assert.equal(b.restore(s, 5, 3), true);
  assert.deepEqual([b.choice.key, b.leg, b.flying, 3 - b.since], ['north', 2, true, 805]);
  assert.equal(Core.makeNav(lake).restore(s, 3600 * 24, 0), false, '前の飛行の区間は使わない');
  assert.equal(Core.makeNav(lake).restore({ ...s, venue: 'fujikawa' }, 5, 0), false);
  assert.equal(Core.makeNav(lake).restore(null, 5, 0), false);
});

test('湖：途中から起動して区間が分からないときは、左右を出さない', () => {
  const at = (far) => {
    const n = Core.makeNav(lake, 'south');
    let s;
    for (let t = 0; t < 3; t += 0.1) {
      const v = { now: t, pos: Core.move(n.route.start, n.route.list[0].in, far), gs: 7, track: 40, heading: 40, speed: 7, alt: 3, link: true };
      s = Core.panel(v, n.update(v), quiet);
    }
    return s;
  };
  assert.deepEqual([at(5000).word, at(5000).tone, at(5000).dir || 0], ['区間不明', 'none', 0]);
  assert.notEqual(at(100).word, '区間不明');
});

test('湖：旋回の間ずっと位置が途切れても、回り終えていれば次の区間へ進む', () => {
  const n = Core.makeNav(lake, 'south');
  n.flying = true;
  const w = n.route.list[0];
  const v = (now, p, dir) => ({ now, pos: p, gs: 7, track: dir, heading: dir, link: true });
  n.update(v(0, Core.move(w.aim, w.in, -150), w.in));
  n.update({ now: 30, pos: null, gs: null, track: null, heading: 0 });
  const p = Core.move(w.aim, w.in, -250);
  const out = n.update(v(60, p, Core.bearing(p, n.route.list[1].aim)));
  assert.deepEqual([n.leg, out.cmd], [1, 0]);
});
