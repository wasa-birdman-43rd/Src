// 想定フライト。筋書きどおりに飛び、画面の値が計算した飛行と合うか。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const { Mesh, Forecast } = require('../web/mesh.js');
const { missions, makeDemo } = require('../web/mission.js');
const { Session } = require('../web/session.js');
const { biwa: site } = require('./helpers.js');

const fly = (key, more, each = () => {}) => {
  const s = new Session(site, key);
  let end = null;
  for (let i = 0; i < 20000 && (end === null || s.demo.t < end + more); i++) {
    const last = s.step(0.1);
    end ??= s.demo.events.splash ?? null;
    each(s, last);
  }
  return s;
};

test('想定フライトは、会場のパイロンでなく、自分の架空の点を回る', () => {
  const { at, dir } = site.start;
  const pins = makeDemo(site, 'plan').pins;
  const seen = pins.map((k) => [k.name, Math.round(Core.bearing(at, k.at)), Math.round(Core.dist(at, k.at))]);
  assert.deepEqual(seen, [['パイロン1', 278, 5000], ['パイロン2', 320, 6000]]);
  for (const k of site.venue.pylons) assert.ok(!pins.some((p) => p.name === k.name), k.name);
  // 台の先端へ、まっすぐ走り出す
  const s = new Session(site, 'plan');
  while (!s.demo.events.launch) s.step(0.1);
  assert.ok(Math.abs(Core.norm180(Core.bearing(at, s.demo.p) - dir)) < 0.1);
});

test('想定：西へ出て、左へパイロンを回り、疲れて、帰る途中で着水する', () => {
  const words = [];
  let turned = 0; // 旋回中に曲がった角度
  let psi = null;
  let low = Infinity;
  let high = 0;
  const s = fly('plan', 15, ({ demo: d }, { v, danger, ahead }) => {
    const w = Core.notice(v, danger, 'early', ahead)?.word || '';
    if (words.at(-1) !== w) words.push(w);
    if (d.phase === 'turn' && psi !== null) turned += Core.norm180(d.psi - psi);
    psi = d.psi;
    if (d.events.launch && !d.done) {
      low = Math.min(low, d.speed);
      high = Math.max(high, d.speed);
    }
  });
  const e = s.demo.events;
  const order = ['run', 'launch', 'chase', 'level', 'turn', 'home', 'tired', 'low', 'splash'].map((k) => e[k]);
  assert.ok(order.every((t, i) => t > (order[i - 1] ?? 0)), JSON.stringify(e));
  assert.ok(turned < -130 && turned > -220, `曲がった角度 ${turned}`);
  assert.ok(low > 4 && high < 9.5, `対気速度 ${low}〜${high}`);
  const home = Core.dist(s.demo.p, s.demo.base);
  assert.ok(home > 1000 && home < 4500, `着水した所から発進位置まで ${home}`);
  assert.ok(site.shore.signed(s.demo.p) > 350);
  assert.deepEqual(words, ['', '受信なし'], '途中で余計な知らせを出さず、着水して基板が止まったら知らせる');
  assert.ok(s.seen.pos && Core.dist(s.seen.pos, s.demo.p) < 5, '受信が途切れても、着水した所が残る');
});

test('想定：計算した風は、置いた風と0.6 m/s以内で合う', () => {
  let n = 0;
  const past = [];
  fly('plan', 0, ({ demo: d }, { wind }) => {
    past.push([...d.wind]);
    if (past.length > 300) past.shift();
    if (!wind || d.t % 10 > 0.1 || past.length < 300 || d.t - (d.events.turn ?? d.t) > 0 && d.t - d.events.turn < 90) return;
    const mean = [0, 1].map((i) => past.reduce((a, w) => a + w[i], 0) / past.length);
    const p = Core.move([0, 0], wind.to, wind.speed);
    assert.ok(Math.hypot(p[0] - mean[0], p[1] - mean[1]) < 0.6, `${d.t}`);
    n++;
  });
  assert.ok(n > 50, `${n}`);
});

test('想定：途中から始めても、通しと同じ飛行になり、軌跡が残る', () => {
  const end = fly('plan', 0).demo;
  for (const { key } of missions.slice(1)) {
    const s = new Session(site, key);
    assert.ok(s.trail.parts.flat().length > 50, key);
    const d = fly(key, 0).demo;
    assert.ok(Math.abs(d.events.splash - end.events.splash) < 0.15 && Core.dist(d.p, end.p) < 2, key);
  }
});

test('想定：予報は、端末に残した予報や見本より先に、想定のものを使い、そう名乗る', () => {
  const s = new Session(site, 'plan');
  const f = new Forecast();
  f.open(site.venue, 100);
  f.saved = { mark: 1, ...s.demo.mesh };
  f.stage(s.demo.mesh, 100);
  assert.equal(f.label(100), '想定の予報 7:30');
  const w = f.at(100, site.venue.base);
  assert.deepEqual([Math.round(w.speed * 10), Core.windFrom(w, 278).side], [13, '右前']);
  assert.ok(new Mesh(s.demo.mesh).grid(7.5 * 3600).length > 50);
  // 場所によって、向きも強さも違う
  const lake = new Mesh(s.demo.mesh).grid(7.8 * 3600).filter((k) => site.shore.signed(site.proj.toXY(k)) > 0);
  const turn = lake.map((k) => Core.norm180(k.to - f.at(100, site.venue.base).to));
  const speed = lake.map((k) => k.speed);
  assert.ok(Math.max(...turn) - Math.min(...turn) > 60, `${turn}`);
  assert.ok(Math.max(...speed) > 2 * Math.min(...speed) && Math.max(...speed) < 5, `${speed}`);
  f.stage(undefined, 100);
  assert.equal(f.saved.mark, 1, '場面を替えても、取った予報を消さない');
  f.saved = null;
  f.stage(undefined, 100);
  assert.match(f.label(100), /^見本/);
  // 途中から始めても、予報の時刻は通しと同じ
  for (const { key } of missions) {
    const { demo } = new Session(site, key);
    assert.ok(Math.abs(demo.mesh.at - 7.5 * 3600 - demo.from) < 1e-9 && (key === 'plan') === (demo.from === 0), key);
  }
});

test('想定：旋回、傾き、舵の向きがそろい、値が跳ばない', () => {
  let n = 0;
  let old = null;
  fly('plan', 3, ({ demo: d }, { v }) => {
    if (d.phase === 'turn' && d.t - d.events.turn > 20) {
      for (const k of ['turn', 'roll', 'rudder', 'rudderCmd']) assert.ok(v[k] < 0, `${k} ${v[k]}`);
      n++;
    }
    const g = { speed: d.speed, pitch: d.gauge().pitch, track: d.track };
    if (old && !d.done) assert.ok(Math.abs(g.speed - old.speed) < 0.35 && Math.abs(Core.norm180(g.track - old.track)) < 3, `${d.t} ${JSON.stringify([old, g])}`);
    if (old && d.phase !== 'out') assert.ok(Math.abs(g.pitch - old.pitch) < 2, `${d.t} ${old.pitch} ${g.pitch}`);
    old = g;
  });
  assert.ok(n > 200);
});

test('想定：追い風が増えた分だけ対気速度が下がり、一定の風の中で曲がるだけでは下がらない', () => {
  // 飛行中の1刻みで、風の変え方だけを替えて比べる
  const step = (change, turn = 0) => {
    const { demo: d } = new Session(site, 'planTurn');
    d.turn = turn;
    const calm = [...d.air];
    const u = Core.move([0, 0], d.psi, change);
    d.blow = () => (d.wind = [calm[0] + u[0], calm[1] + u[1]]);
    d.step(0.1);
    return d.speed;
  };
  assert.ok(Math.abs(step(1) - step(0) + 0.7) < 0.05 && Math.abs(step(-1) - step(0) - 0.7) < 0.05);
  assert.ok(Math.abs(step(0, 30) - step(0)) < 0.02);
});

test('想定：高さと速さの増え方が、力の過不足と合う', () => {
  // 10 sごとに、高さに直した勢い（h + v²/2g）の増え方を、力の差と、風でもらった分の合計と比べる
  let sum = 0;
  let from = null;
  let n = 0;
  let wind = null;
  const energy = (d) => d.alt + d.speed ** 2 / 19.6;
  fly('plan', 0, ({ demo: d }) => {
    if (!d.events.level || d.done) return;
    if (wind) sum += (d.power - d.need()) * 0.2 * 0.1 + 0.06 * d.wave(11, 4.3) * 0.1 - (0.7 * d.speed * d.along([d.wind[0] - wind[0], d.wind[1] - wind[1]])) / 9.8;
    wind = [...d.wind];
    from ??= { t: d.t, e: energy(d) };
    if (d.t - from.t < 10) return;
    assert.ok(Math.abs(energy(d) - from.e - sum) < 0.15, `${d.t} ${energy(d) - from.e} ${sum}`);
    from = { t: d.t, e: energy(d) };
    sum = 0;
    n++;
  });
  assert.ok(n > 80);
});

test('想定：沈むときと速いときは機首が下がり、ボートは右後ろ約25 mにつく', () => {
  const sum = { down: [0, 0], up: [0, 0] };
  fly('plan', 0, ({ demo: d }) => {
    if (!d.events.launch || d.done) return;
    const k = d.t - d.events.launch < 15 ? 'down' : d.events.tired ? 'up' : null;
    if (k) sum[k] = [sum[k][0] + d.gauge().pitch, sum[k][1] + 1];
    if (!d.events.level || d.phase === 'turn' || d.t < d.events.level + 30 || d.t - d.events.home < 60) return;
    const a = Core.norm360(Core.bearing(d.p, d.boat) - d.track);
    assert.ok(a > 120 && a < 180 && Math.abs(Core.dist(d.p, d.boat) - 25) < 8, `${d.t} ${a}`);
  });
  const mean = ([s, n]) => s / n;
  assert.ok(mean(sum.down) < 0 && mean(sum.up) > 2, JSON.stringify(sum));
});

test('道のり：受信が抜けても、途中から始めても、飛んだ道のりと合う', () => {
  let real = 0;
  let old = null;
  const s = fly('plan', 15, ({ demo: d }) => {
    if (old) real += Core.dist(old, d.p);
    old = d.p;
  });
  assert.ok(real > 7000 && Math.abs(s.flown - real) < 0.005 * real, `${s.flown} と ${real}`);
  assert.ok(Math.abs(fly('planEnd', 15).flown - real) < 0.01 * real);
  // 60 s途切れても、戻ったら、その間の分が足される
  const cut = new Session(site, 'plan');
  while (cut.demo.t < 200) cut.step(0.1);
  const { drops } = cut.demo;
  const from = { p: cut.demo.p, flown: cut.flown };
  cut.demo.drops = () => true;
  cut.step(60);
  assert.ok(cut.last.v.pos === null && cut.flown - from.flown < 15, '途切れている間は増えない');
  cut.demo.drops = drops;
  cut.step(2);
  const far = Core.dist(from.p, cut.demo.p);
  assert.ok(Math.abs(cut.flown - from.flown - far) < 10, `${cut.flown - from.flown} と ${far}`);
});
