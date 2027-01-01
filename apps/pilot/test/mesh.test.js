// 風の予報：格子の並び、向き、時刻、APIの返事の読み方。
const test = require('node:test');
const assert = require('node:assert/strict');
const Venues = require('../web/venues.js');
const Sample = require('../web/mesh-sample.js');
const { Mesh, Forecast, sound } = require('../web/mesh.js');

const near = (a, b, e, name = '') => assert.ok(Math.abs(a - b) <= e, `${name} ${a} と ${b}`);
const box = { lat: [35, 35.05], lon: [136, 136.125] }; // 2 × 3点
// APIの返事の形をまねる。(k番目の点, i時間目) → [風速, 吹いてくる向き]
const reply = (fn, more = {}) => {
  const list = [];
  for (const latitude of [35, 35.05]) {
    for (const longitude of [136, 136.0625, 136.125]) {
      const k = list.length;
      const w = [0, 1, 2].map((i) => fn(k, i));
      list.push({
        latitude,
        longitude,
        hourly_units: { time: 'unixtime', wind_speed_10m: 'm/s', wind_direction_10m: '°' },
        hourly: { time: [7200, 10800, 14400], wind_speed_10m: w.map((x) => x[0]), wind_direction_10m: w.map((x) => x[1]) },
        ...more,
      });
    }
  }
  return list;
};

test('予報：風向は来る側で届く。北西の風は、南東へ吹く', () => {
  const m = new Mesh(Mesh.parse(box, reply(() => [4, 315])));
  const w = m.at(9000, { lat: 35.02, lon: 136.03 });
  near(w.speed, 4, 0.02);
  near(w.to, 135, 0.5);
});

test('予報：点の並びを取り違えない。点の上では、その点の値になる', () => {
  const m = new Mesh(Mesh.parse(box, reply((k) => [k + 1, 270])));
  const g = m.grid(7200);
  assert.equal(g.length, 6);
  for (const p of g) near(p.speed, m.at(7200, p).speed, 0.01);
  near(g.find((p) => p.lat === 35 && p.lon === 136.125).speed, 3, 0.01);
  near(g.find((p) => p.lat === 35.05 && p.lon === 136).speed, 4, 0.01);
  near(m.at(7200, { lat: 35.025, lon: 136.03125 }).speed, 3, 0.02, '4点の真ん中');
});

test('予報：時刻の間は混ぜる。範囲の外は出さない', () => {
  const m = new Mesh(Mesh.parse(box, reply((k, i) => [2 + i * 2, 180])));
  const p = { lat: 35.01, lon: 136.01 };
  near(m.at(7200, p).speed, 2, 0.01);
  near(m.at(9000, p).speed, 3, 0.01);
  near(m.at(14400, p).speed, 6, 0.01, '最後の時刻');
  for (const t of [7199, 14401, NaN]) {
    assert.equal(m.at(t, p), null);
    assert.deepEqual(m.grid(t), []);
  }
  for (const q of [{ lat: 34.99, lon: 136.01 }, { lat: 35.01, lon: 136.2 }]) assert.equal(m.at(9000, q), null, '格子の外');
});

test('予報：欠けた値は0にせず、その点を出さない', () => {
  const m = new Mesh(Mesh.parse(box, reply((k) => (k === 1 ? [null, null] : [3, 90]))));
  assert.equal(m.grid(7200).length, 5);
  assert.equal(m.at(7200, { lat: 35.01, lon: 136.01 }), null);
});

test('予報：頼んだものと違う返事は使わない', () => {
  const ok = reply(() => [3, 90]);
  assert.ok(Mesh.parse(box, ok));
  assert.throws(() => Mesh.parse(box, ok.slice(1)), /点の数/);
  assert.throws(() => Mesh.parse(box, { error: true, reason: 'x' }), /点の数/);
  assert.throws(() => Mesh.parse(box, [...ok].reverse()), /場所/);
  assert.throws(() => Mesh.parse(box, reply(() => [3, 90], { hourly_units: { wind_speed_10m: 'km/h' } })), /単位/);
  const t = structuredClone(ok);
  t[2].hourly.time = [3600, 7200, 10800];
  assert.throws(() => Mesh.parse(box, t), /時刻/);
});

test('予報：頼む点は、メソモデルの格子の上にあり、会場の「全体」を覆う', () => {
  for (const v of Object.values(Venues)) {
    const q = new URL(Mesh.url(v.mesh)).searchParams;
    const la = q.get('latitude').split(',').map(Number);
    const lo = q.get('longitude').split(',').map(Number);
    assert.equal(la.length, lo.length);
    assert.ok(la.length <= 120, `${la.length}`);
    for (const a of la) near(((a - 22.4) / 0.05) % 1, Math.round(((a - 22.4) / 0.05) % 1), 1e-6);
    for (const a of lo) near(((a - 120) / 0.0625) % 1, 0, 1e-6);
    assert.ok(Math.min(...la) < v.all.sw.lat && Math.max(...la) > v.all.ne.lat, v.key);
    assert.ok(Math.min(...lo) < v.all.sw.lon && Math.max(...lo) > v.all.ne.lon, v.key);
    assert.equal(q.get('cell_selection'), 'nearest');
  }
});

test('見本：会場の範囲と合い、見本だと分かる名前で出す', () => {
  for (const v of Object.values(Venues)) {
    assert.deepEqual({ lat: Sample[v.key].lat, lon: Sample[v.key].lon }, v.mesh);
    const f = new Forecast();
    f.open(v, 100);
    assert.equal(f.label(100), '見本の予報 8/1 15時');
    assert.ok(f.grid(100).every((p) => p.speed < 15));
    assert.ok(f.at(100, v.all.sw));
    assert.equal(f.label(100 + 10 * 3600), '予報なし');
  }
});

// 端末の保存と通信をまねて、Forecastを動かす
const withPhone = async (fn) => {
  const box = {};
  const keep = { localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), fetch: globalThis.fetch };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k) => box[k] ?? null, setItem: (k, v) => (box[k] = v) } });
  try {
    await fn(box);
  } finally {
    if (keep.localStorage) Object.defineProperty(globalThis, 'localStorage', keep.localStorage);
    else delete globalThis.localStorage;
    globalThis.fetch = keep.fetch;
  }
};
const hour = () => Math.floor(Date.now() / 3600e3) * 3600;
const answer = (speed) => async (url) => {
  const q = new URL(url).searchParams;
  const lon = q.get('longitude').split(',').map(Number);
  const time = Array.from({ length: 37 }, (_, i) => hour() - 3600 + i * 3600);
  const fill = (x) => time.map(() => x);
  return {
    ok: true,
    json: async () => q.get('latitude').split(',').map((a, k) => ({ latitude: +a, longitude: lon[k], hourly_units: { wind_speed_10m: 'm/s' }, hourly: { time, wind_speed_10m: fill(speed), wind_direction_10m: fill(speed === null ? null : 270) } })),
  };
};

test('保存：取った予報は開き直しても残り、取れないときと値が無いときは前の予報を使い続ける', () =>
  withPhone(async () => {
    const f = new Forecast();
    f.open(Venues.biwa, 0);
    globalThis.fetch = answer(5);
    assert.equal(await f.load(), '');
    for (const bad of [answer(null), async () => ({ ok: false, status: 500 }), async () => Promise.reject(new Error('圏外'))]) {
      globalThis.fetch = bad;
      assert.equal(await f.load(), '取れない');
      near(f.at(0, Venues.biwa.base).speed, 5, 0.01);
    }
    const g = new Forecast();
    g.open(Venues.biwa, 0);
    assert.match(g.label(0), /^予報 \d+:\d\d$/);
    near(g.at(0, Venues.biwa.base).speed, 5, 0.01);
  }));

test('保存：期限が切れた予報を、見本に替えない', () =>
  withPhone(async (box) => {
    const f = new Forecast();
    f.open(Venues.biwa, 0);
    globalThis.fetch = answer(5);
    await f.load();
    const d = JSON.parse(box['pilot-mesh-biwa']);
    box['pilot-mesh-biwa'] = JSON.stringify({ ...d, start: d.start - 50 * 3600 });
    f.open(Venues.biwa, 0);
    assert.equal(f.label(0), '予報なし');
    assert.deepEqual(f.grid(0), []);
    assert.equal(f.at(0, Venues.biwa.base), null);
  }));

test('保存：壊れた予報は捨てる', () =>
  withPhone(async (box) => {
    const ok = { ...Sample.biwa, got: 1 };
    assert.ok(sound(ok, Venues.biwa.mesh));
    for (const bad of [null, 5, {}, { ...ok, v: undefined }, { ...ok, v: [] }, { ...ok, u: [null, null] }, { ...ok, got: undefined }, { ...ok, lat: [35, 35.5] }, { ...ok, u: ok.u.map((r) => r.slice(1)) }]) {
      box['pilot-mesh-biwa'] = JSON.stringify(bad);
      const f = new Forecast();
      f.open(Venues.biwa, 0);
      assert.match(f.label(0), /^見本/);
    }
  }));

test('取得：途中で会場を替えたら、画面の予報は新しい会場のまま', () =>
  withPhone(async () => {
    const f = new Forecast();
    f.open(Venues.biwa, 0);
    globalThis.fetch = answer(5);
    const p = f.load();
    f.open(Venues.fujikawa, 0);
    assert.equal(await p, null);
    assert.match(f.label(0), /^見本/);
  }));
