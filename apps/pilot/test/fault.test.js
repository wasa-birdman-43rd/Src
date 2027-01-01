// 受けたデータが欠けたり、止まったり、怪しかったりするときの表示と警報。
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const Frame = require('../web/frame.js');

const lake = new Core.Site(Venues.biwa, Lake);
const field = new Core.Site(Venues.fujikawa);
const flight = (d) => Frame.decode(Frame.encodeFlight(d));

// 符号化から画面の内容までを通す。listの中で、時刻、飛行、位置を順に渡す。
const feed = (site, key, list) => {
  const store = new Core.Store(site);
  const n = Core.makeNav(site, key);
  const a = new Core.Alarms();
  let r;
  let stopped = false; // 途中で一度でも停止になったか
  list((t, f, p) => {
    const seq = Math.round(t * 10);
    if (f) store.push(flight({ seq, t: t * 1000, ...f }), t);
    if (p) store.push(Frame.decode(Frame.encodePosition({ seq, ...p })), t);
    const v = store.read(t);
    const out = n.update(v);
    const alarm = a.update(v, out, site.venue);
    stopped ||= n.arrived;
    r = { v, out, alarm, s: Core.panel(v, out, alarm), stopped };
    return r;
  });
  return { n, ...r };
};
const run = Core.makeNav(field, 'north-full').run;
const spot = (ahead, side = 0, more = {}) => ({ fix: 4, age: 0.05, ...field.proj.toLL(Core.move(Core.move(run.from, run.dir, ahead), run.dir + 90, side)), gs: 7, track: run.dir, acc: 0.5, ...more });
const during = (from, to, fn) => {
  for (let i = from * 10; i < to * 10; i++) fn(i / 10);
};

test('位置の形：対地速度、向き、誤差が無いときは、0でなく無効と分かる', () => {
  const m = Frame.decode(Frame.encodePosition(spot(100, 0, { gs: null, track: null, acc: null })));
  assert.deepEqual([m.gs, m.track, m.acc], [null, null, null]);
  const z = Frame.decode(Frame.encodePosition(spot(100, 0, { gs: 0, track: 0, acc: 0 })));
  assert.deepEqual([z.gs, z.track, z.acc], [0, 0, 0]);
});

test('滑走路：対地速度が1回欠けても、0になっても、停止にしない', () => {
  for (const gs of [null, 0]) {
    const r = feed(field, 'north-full', (push) => during(0, 6, (t) => push(t, { pitot: 7.2, alt: 1.8, heading: run.dir }, spot(100 + t * 7, 0, t === 3 ? { gs } : {}))));
    assert.equal(r.stopped, false);
    assert.equal(r.s.word, '直進');
  }
});

test('滑走路：止まった後の2回目の飛行でも、警報が出る', () => {
  const r = feed(field, 'north-full', (push) => {
    during(0, 5, (t) => push(t, { pitot: 7.2, alt: 1.8 }, spot(200 + t * 7)));
    during(5, 10, (t) => push(t, { pitot: 0, alt: 0.3 }, spot(240, 0, { gs: 0.1 })));
    during(10, 15, (t) => push(t, { pitot: 5, alt: 1.8 }, spot(50 + (t - 10) * 7)));
  });
  assert.equal(r.alarm.top, 'speedLow');
});

test('滑走路：飛行中に高度計が途切れても、速度の警報は出る。減速に入ったら出さない', () => {
  const at = (ahead) =>
    feed(field, 'north-full', (push) => {
      during(0, 3, (t) => push(t, { pitot: 7.2, alt: 1.8 }, spot(ahead)));
      during(3, 6, (t) => push(t, { pitot: 5, alt: null }, spot(ahead)));
    }).alarm.top;
  assert.equal(at(200), 'speedLow');
  assert.equal(at(run.slow + 5), null);
});

test('湖：位置が取れないまま発進しても、速度と高度の警報は出る', () => {
  const at = (rpm) => feed(lake, 'south', (push) => during(0, 30, (t) => push(t, { pitot: 5.5, alt: 0.5, rpm }, { fix: 0 })));
  assert.deepEqual(at(90).alarm.active, ['speedLow', 'altLow']);
  assert.equal(at(0).n.flying, false, 'こいでいなければ、待っている間の向かい風とみなす');
});

test('位置：誤差が大きい位置では、左右を出さない', () => {
  const r = feed(field, 'north-full', (push) => during(0, 3, (t) => push(t, { pitot: 7.2, alt: 1.8 }, spot(200, 12, { acc: 12 }))));
  assert.equal(r.s.word, '位置なし');
  assert.ok(!r.s.dir);
});

test('位置：誤差が上限の前後で揺れても、表示が点滅しない', () => {
  const words = [];
  feed(field, 'north-full', (push) =>
    during(0, 30, (t) => {
      const s = push(t, { pitot: 7.2, alt: 1.8 }, spot(200, 10, { acc: 3 + 0.15 * Math.sin(t * 7) })).s;
      if (words.at(-1) !== s.word) words.push(s.word);
    }),
  );
  assert.ok(words.length <= 3, words.join('→'));
});

test('位置：一瞬欠けても、戻ればすぐに警報を出す', () => {
  const seen = [];
  feed(field, 'north-full', (push) =>
    during(0, 10, (t) => {
      const lost = t > 2 && Math.round(t * 10) % 5 === 0;
      const s = push(t, { pitot: 7.2, alt: 1.8 }, lost ? { fix: 0 } : spot(200, 10)).s;
      if (t > 3 && !lost) seen.push(s.tone);
    }),
  );
  assert.ok(seen.every((x) => x === 'warning'), seen.join());
});

test('位置：基板が同じ内容を送り続けたら、位置も古い値とみなす', () => {
  for (const same of [true, false]) {
    const r = feed(field, 'north-full', (push) => {
      during(0, 2, (t) => push(t, { pitot: 7.2, alt: 1.8 }, spot(200 + t * 7)));
      during(2, 5, (t) => push(t, { pitot: 7.2, alt: 1.8, t: 1900 }, spot(213, 0, same ? { seq: 19 } : {})));
    });
    assert.equal(r.v.pos, null);
  }
});

test('滑走路：2回目の飛行で位置が取れなくても、速度の警報は出る', () => {
  const r = feed(field, 'north-full', (push) => {
    during(0, 5, (t) => push(t, { pitot: 7.2, alt: 1.8 }, spot(200 + t * 7)));
    during(5, 10, (t) => push(t, { pitot: 0, alt: 0.3, rpm: 0 }, spot(240, 0, { gs: 0.1 })));
    during(10, 20, (t) => push(t, { pitot: 5.6, alt: 2, rpm: 90 }, { fix: 0 }));
  });
  assert.equal(r.alarm.top, 'speedLow');
});

test('データ：基板の時刻が進まなくなったら、届き続けていても古い値とみなす', () => {
  const store = new Core.Store(field);
  during(0, 2, (t) => store.push(flight({ t: 1000, pitot: 7.2, alt: 2 }), t));
  assert.deepEqual([store.read(2).speed, store.read(2).link], [null, false]);
  store.push(flight({ t: 50, pitot: 7.2 }), 2.1); // 基板の再起動で時刻が戻っても、新しい値として読む
  assert.equal(store.read(2.1).speed, 7.2);
});

test('データ：飛行のデータだけが届かないときも、途切れた時間が増える。読めないデータも区別する', () => {
  const store = new Core.Store(field);
  assert.deepEqual([store.read(0).silence, store.read(0).unreadable], [Infinity, false]);
  store.push(null, 0);
  assert.equal(store.read(0).unreadable, true);
  store.push(flight({ t: 1, pitot: 7 }), 1);
  store.push(Frame.decode(Frame.encodePosition(spot(200))), 9);
  assert.equal(store.read(9).silence, 8);
});

test('データ：ピトー管と風車の差が続いたら知らせ、値は切り替えない', () => {
  const at = (wind, sec) => feed(field, 'north-full', (push) => during(0, sec, (t) => push(t, { pitot: 7.2, wind, alt: 2 }, spot(200)))).v;
  const v = at(5.5, 5);
  assert.deepEqual([v.speedDiffers, v.speed, v.speedFrom], [true, 7.2, 'ピトー管']);
  assert.equal(at(5.5, 2).speedDiffers, false);
  assert.equal(at(7.4, 5).speedDiffers, false);
});

test('警報：止んでから消えるまでの間も、前の左右を残さない', () => {
  const a = new Core.Alarms();
  const nav = (zone, cmd) => ({ flying: true, arrived: false, watch: {}, zone, cmd });
  const v = (now) => ({ now, pos: [0, 0] });
  const zone = { level: 'warning', dir: -1 };
  a.update(v(0), nav(zone, -1), Venues.biwa);
  assert.equal(a.update(v(1), nav(zone, -1), Venues.biwa).zone.dir, -1);
  assert.equal(a.update(v(1.5), nav(null, 1), Venues.biwa).zone.dir, 1);
});

test('枠の色：赤は警報が出ている間だけ。見ない間は白。境目で入れ替わり続けない', () => {
  const c = Venues.biwa.speed;
  const see = { low: true, high: true };
  const b = new Core.TileBand(0.2);
  assert.equal(b.update(5, c, see, {}), 'lowish');
  assert.equal(b.update(5, c, see, { low: true }), 'low');
  assert.equal(b.update(5, c, {}, {}), 'ok');
  assert.equal(b.update(null, c, see, {}), 'none');
  const bands = [];
  for (let i = 0; i < 200; i++) {
    const now = b.update(6.6 + 0.09 * Math.sin(i), c, see, {});
    if (now !== bands.at(-1)) bands.push(now);
  }
  assert.ok(bands.length <= 2, `${bands.length}回`);
});

test('枠の色：滑走と減速の間は、速度の枠に色を付けない', () => {
  for (const ahead of [30, run.slow + 20]) {
    const { out } = feed(field, 'north-full', (push) => during(0, 3, (t) => push(t, { pitot: 4.5, alt: 0.3 }, spot(ahead))));
    assert.ok(!out.watch.speed && !out.watch.speedTile);
  }
});
