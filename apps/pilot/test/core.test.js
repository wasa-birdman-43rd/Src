// 実行：node --test apps/pilot/test/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const Venues = require('../web/venues.js');
const Lake = require('../web/lake.js');
const { biwa: site, fuji: field, flight, position } = require('./helpers.js');

const shore = site.shore;
const located = (d) => position({ fix: 4, age: 0.05, lat: 35.121, lon: 138.6317, gs: 7, track: 10, acc: 0.5, ...d });
const during = (from, to, fn) => {
  for (let i = from * 10; i < to * 10; i++) fn(i / 10, i);
};

// ---- 古い値を、今の値として出さない ----

test('届かなくなった値は消える', () => {
  const s = new Core.Store(site);
  s.push(flight({ seq: 1, t: 0, pitot: 7.1, alt: 3, rpm: 90, heading: 10 }), 100);
  s.push(position({ seq: 1, fix: 4, age: 0.1, lat: 35.3, lon: 136.1, gs: 7, track: 10 }), 100);
  let v = s.read(100.5);
  assert.equal(v.speed, 7.1);
  assert.ok(v.pos);
  v = s.read(101.2);
  assert.equal(v.speed, null);
  assert.deepEqual([v.alt, v.rpm, v.heading, v.recording], [null, null, null, null]);
  assert.ok(v.pos);
  v = s.read(101.6);
  assert.equal(v.pos, null);
  assert.equal(v.track, null);
});

test('基板の中で古くなった位置も消える', () => {
  const s = new Core.Store(site);
  s.push(position({ seq: 1, fix: 4, age: 2, lat: 35.3, lon: 136.1, gs: 7, track: 10 }), 100);
  assert.equal(s.read(100).pos, null);
});

test('ピトー管だけが切れたら風車の値を出し、どちらの値かを示す', () => {
  const s = new Core.Store(site);
  s.push(flight({ seq: 1, t: 0, pitot: 0, wind: 7.3 }), 0);
  assert.deepEqual([s.read(0).speed, s.read(0).speedFrom], [0, 'ピトー管']);
  s.push(flight({ seq: 2, t: 0, wind: 7.3 }), 0);
  assert.deepEqual([s.read(0).speed, s.read(0).speedFrom], [7.3, '風車']);
});

test('数字はならすが、読めなくなったらすぐ消す', () => {
  const s = new Core.Steady(0.5);
  assert.equal(s.push(7, 0), 7);
  assert.equal(s.push(8, 0.1), 7);
  assert.equal(s.push(null, 0.2), null);
  assert.equal(s.push(6, 0.3), 6);
});

test('速度と高度は3文字までで出す', () => {
  assert.deepEqual([7.16, 9.94, 9.96, 10.2, 0, null].map(Core.fmtShort), ['7.2', '9.9', '10', '10', '0.0', '—']);
  // 止まっているときの計器のゆれを、「-0.0」と出さない
  assert.deepEqual([-0.04, -0.06].map(Core.fmtShort), ['0.0', '-0.1']);
  assert.deepEqual([Core.fix(-0.3, 0), Core.fix(-0.004, 2), Core.fix(-0.6, 0)], ['0', '0.00', '-1']);
});

test('位置：対地速度、向き、誤差が無いときは、0でなく無効と分かる', () => {
  const m = located({ gs: null, track: null, acc: null });
  assert.deepEqual([m.gs, m.track, m.acc], [null, null, null]);
  const z = located({ gs: 0, track: 0, acc: 0 });
  assert.deepEqual([z.gs, z.track, z.acc], [0, 0, 0]);
});

test('位置：誤差が大きい位置は使わず、上限の前後で揺れても点滅しない', () => {
  const store = new Core.Store(field);
  const seen = [];
  during(0, 30, (t, seq) => {
    store.push(flight({ seq, t: t * 1000 }), t);
    store.push(located({ seq, acc: 5 + 0.25 * Math.sin(t * 7) }), t);
    const ok = !!store.read(t).pos;
    if (seen.at(-1) !== ok) seen.push(ok);
  });
  assert.ok(seen.length <= 2, seen.join());
  assert.equal(seen.at(-1), false);
});

test('位置：基板が同じ内容を送り続けたら、位置も古い値とみなす', () => {
  for (const same of [true, false]) {
    const store = new Core.Store(field);
    during(0, 5, (t, seq) => {
      store.push(flight({ seq, t: Math.min(t, 2) * 1000, pitot: 7 }), t);
      store.push(located({ seq: same ? Math.min(seq, 20) : seq }), t);
    });
    assert.equal(store.read(4.9).pos, null);
  }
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
  store.push(located({ seq: 1 }), 9);
  assert.equal(store.read(9).silence, 8);
});

test('データ：ピトー管と風車の差が続いたら知らせ、値は切り替えない', () => {
  const at = (wind, sec) => {
    const store = new Core.Store(field);
    let v;
    during(0, sec, (t) => {
      store.push(flight({ t: t * 1000, pitot: 7.2, wind }), t);
      v = store.read(t);
    });
    return v;
  };
  const v = at(5.5, 5);
  assert.deepEqual([v.speedDiffers, v.speed, v.speedFrom], [true, 7.2, 'ピトー管']);
  assert.equal(at(5.5, 2).speedDiffers, false);
  assert.equal(at(7.4, 5).speedDiffers, false);
});

test('位置：誤差が大きくなった後は、良い値が1 s続いてから使い始める。途切れていた間は数えない', () => {
  const run = (acc) => {
    const store = new Core.Store(field);
    return (t, seq) => {
      store.push(flight({ seq, t: t * 1000 }), t);
      if (acc(t) !== 0) store.push(located({ seq, acc: acc(t) }), t);
      return !!store.read(t).pos;
    };
  };
  const seen = {};
  const a = run((t) => (t < 1 ? 9 : 3));
  during(0, 4, (t, i) => (seen[t] = a(t, i)));
  assert.deepEqual([seen[0.9], seen[1.8], seen[2.2]], [false, false, true]);
  const near = run((t) => (t < 1 ? 9 : 4.5)); // 上限5 mのすぐ下では、まだ使わない
  during(0, 5, (t, i) => assert.equal(near(t, i), false));
  const none = run((t) => (t < 1 ? 9 : NaN)); // 誤差が届かなくなっても、止まったままにしない
  during(0, 4, (t, i) => (seen[t] = none(t, i)));
  assert.deepEqual([seen[1.8], seen[2.2]], [false, true]);
  const gap = run((t) => (t === 0 ? 9 : t === 0.1 || t >= 20 ? 3 : 0));
  during(0, 22, (t, i) => (seen[t] = gap(t, i)));
  assert.deepEqual([seen[20], seen[20.9], seen[21.2]], [false, false, true]);
});

test('位置：位置の連番だけが進まなくなったら、約1.5 sで使わない', () => {
  const store = new Core.Store(field);
  const seen = {};
  during(0, 5, (t, seq) => {
    store.push(flight({ seq, t: t * 1000, pitot: 7 }), t);
    store.push(located({ seq: Math.min(seq, 20) }), t);
    seen[t] = store.read(t);
  });
  assert.ok(seen[3.3].pos);
  assert.equal(seen[3.7].pos, null);
  assert.ok(seen[4.9].speed !== null);
});

test('記録：異常があれば、記録中としない', () => {
  const store = new Core.Store(field);
  const see = (d, t) => (store.push(flight({ t: t * 1000, ...d }), t), store.read(t).recording);
  assert.deepEqual([see({ recording: true }, 1), see({ recording: true, recError: true }, 2), see({}, 3)], [true, false, false]);
});

test('数字：0.5 sの間の平均を出す', () => {
  const s = new Core.Steady(0.5);
  s.push(7, 0);
  for (const t of [0.1, 0.2, 0.3, 0.4]) s.push(8, t);
  assert.ok(Math.abs(s.push(6, 0.5) - 7.6) < 1e-9);
});

// ---- 向き ----

test('向き：進んでいる向きを使い、遅いときは機首方位にする。境目で入れ替わり続けない', () => {
  const f = new Core.Facing();
  assert.equal(f.read({ gs: 7, track: 20, heading: 5 }), 20);
  assert.equal(f.read({ gs: 0.3, track: 200, heading: 5 }), 5);
  assert.equal(f.read({ gs: null, track: null, heading: null }), null);
  let n = 0;
  let last;
  for (let i = 0; i < 200; i++) {
    const a = f.read({ gs: 1.25 + 0.2 * Math.sin(i), track: 20, heading: 5 });
    if (last !== undefined && a !== last) n++;
    last = a;
  }
  assert.ok(n <= 1, `${n}回`);
});

// ---- 軌跡 ----

const lakeTrail = { step: 10, slack: 30 };

test('軌跡：決めた間隔で残し、止まっている間は増えない', () => {
  const t = new Core.Trail(lakeTrail);
  during(0, 100, (now) => t.push([now * 7, 0], now));
  const n = t.parts[0].length;
  assert.ok(n > 60 && n <= 71, `${n}`);
  during(100, 200, (now) => t.push([700, 0], now));
  assert.ok(t.parts[0].length <= n + 1);
  assert.equal(t.parts.length, 1);
});

// 受けた位置を、Storeを通して軌跡にする。7 m/sで北へ進み、途中で位置だけが途切れる。
const broken = (where, sec) => {
  const store = new Core.Store(where);
  const t = new Core.Trail(where.venue.trail);
  during(0, 30, (now, seq) => {
    store.push(flight({ seq, t: now * 1000 }), now);
    if (now < 10 || now >= 10 + sec) store.push(located({ seq, lat: where.venue.origin.lat + (now * 7) / 111195, lon: where.venue.origin.lon }), now);
    const v = store.read(now);
    t.push(v.pos, v.posAt);
  });
  return t.parts.length;
};

test('軌跡：3 sを超える途切れはつながず、短い途切れはつなぐ', () => {
  for (const where of [site, field]) {
    assert.equal(broken(where, 2.5), 1);
    assert.equal(broken(where, 3.5), 2);
    assert.equal(broken(where, 15), 2);
  }
});

test('軌跡：位置が一瞬で飛んだら、つながない', () => {
  for (const [where, ok, far] of [[site, 25, 40], [field, 4, 10]]) {
    for (const [d, n] of [[ok, 1], [far, 2]]) {
      const t = new Core.Trail(where.venue.trail);
      during(0, 5, (now) => t.push([0, now * 7], now));
      during(5, 10, (now) => t.push([d, now * 7], now));
      assert.equal(t.parts.length, n, `${where.venue.name} ${d} m`);
    }
  }
});

test('軌跡：消すと、何も残らない', () => {
  const t = new Core.Trail(lakeTrail);
  during(0, 10, (now) => t.push([now * 7, 0], now));
  t.clear();
  assert.deepEqual(t.parts, []);
  t.push([500, 0], 11);
  assert.equal(t.parts.length, 1);
});

test('軌跡：直近の分だけを取り出せる', () => {
  const t = new Core.Trail(lakeTrail);
  during(0, 600, (now) => t.push([now * 7, 0], now));
  const r = t.recent(600, 60);
  assert.ok(r[0][0][2] >= 540 && r[0].length < 45);
  assert.equal(t.recent(600, Infinity)[0].length, t.parts[0].length);
  assert.deepEqual(t.recent(600, 0), []);
});

// ---- 禁止区域 ----

const edge = Venues.biwa.zone.shore;
// 岸まで、ちょうどd [m] の位置。発進位置からは離れた所。
const off = (d) => {
  const mid = site.proj.toXY({ lat: 35.27, lon: 136.18 });
  let dir = 0;
  for (let a = 0, low = Infinity; a < 360; a += 10) {
    const s = shore.signed(Core.move(mid, a, 1500));
    if (s < low) [low, dir] = [s, a];
  }
  let p = mid;
  while (shore.signed(p) > d) p = Core.move(p, dir, 1);
  return p;
};

test('禁止区域：中に入ったら知らせ、出たら消す。入る前は出さない', () => {
  const z = new Core.Zone(site);
  const see = (d, from, sec) => {
    const pos = off(d);
    let r;
    during(from, from + sec, (now) => (r = z.update({ now, pos })));
    return r;
  };
  assert.equal(see(edge + 30, 0, 5) === 'inside', false);
  assert.equal(see(edge - 30, 5, 2), 'inside');
  assert.equal(see(edge + 30, 7, 2), 'near');
});

test('禁止区域：端の近くで揺れても、ちらつかない', () => {
  const z = new Core.Zone(site);
  const [a, b] = [off(edge - 4), off(edge + 4)];
  let n = 0;
  let last = false;
  during(0, 60, (now, i) => {
    const r = z.update({ now, pos: Math.floor(i / 8) % 2 ? a : b }) === 'inside';
    if (r !== last) n++;
    last = r;
  });
  assert.equal(n, 1);
});

test('禁止区域：位置がない間は出さず、一瞬の途切れの後はすぐに出す', () => {
  const z = new Core.Zone(site);
  const pos = off(edge - 100);
  during(0, 2, (now) => z.update({ now, pos }));
  assert.equal(z.update({ now: 2, pos: null }), '');
  assert.equal(z.update({ now: 2.1, pos }), 'inside');
  during(2.2, 8, (now) => assert.equal(z.update({ now, pos: null }), ''));
  assert.equal(z.update({ now: 8, pos }), ''); // 長く途切れた後は、判定をやり直す
});

test('禁止区域：発進位置のまわりでは出さず、区域のない会場では出さない', () => {
  const z = new Core.Zone(site);
  const base = site.proj.toXY(Venues.biwa.base);
  assert.ok(shore.signed(base) < edge, '発進位置は、岸から350 mの中にある');
  during(0, 5, (now) => assert.equal(z.update({ now, pos: base }), ''));
  const y = new Core.Zone(field);
  during(0, 5, (now) => assert.equal(y.update({ now, pos: [500, 500] }), ''));
});

test('禁止区域：陸の上まで入っても、出し続ける', () => {
  const z = new Core.Zone(site);
  const pos = off(-500);
  assert.ok(shore.signed(pos) < -400);
  let r;
  during(0, 3, (now) => (r = z.update({ now, pos })));
  assert.equal(r, 'inside');
});

test('禁止区域：近づいたら「近い」になり、離れたら消える', () => {
  const z = new Core.Zone(site);
  const { near } = Venues.biwa.zone;
  const see = (d, from) => {
    const pos = off(edge + d);
    let r;
    during(from, from + 2, (now) => (r = z.update({ now, pos })));
    return r;
  };
  assert.deepEqual([see(near + 20, 0), see(near - 20, 2), see(near + 20, 4), see(near + 50, 6)], ['', 'near', 'near', '']);
});

test('禁止区域：湖の中の小さな岩のまわりでも知らせる', () => {
  for (const m of Venues.biwa.landmarks) {
    const z = new Core.Zone(site);
    let r;
    during(0, 2, (now) => (r = z.update({ now, pos: site.proj.toXY(m) })));
    assert.equal(r, 'inside', m.name);
  }
});

test('禁止区域：プラットホームの先端より後ろは、発進位置のまわりでも区域にする', () => {
  const { base, zone } = Venues.biwa;
  const z = new Core.Zone(site);
  const at = (turn, far) => Core.move(site.proj.toXY(base), base.dir + turn, far);
  // 前と真横は区域でない。発進位置と、そのすぐ後ろでも知らせない
  for (const turn of [-80, -45, 0, 45, 80]) for (const far of [0, 100, 300, 600]) assert.ok(z.clearance(at(turn, far)) > 0, `前 ${turn}度 ${far} m`);
  assert.ok(z.clearance(at(180, 40)) > 0);
  // 後ろは、湖岸からの帯につながるまで、すき間なく区域にする
  for (let turn = 95; turn <= 265; turn += 5) for (let far = 60; far <= 1000; far += 10) {
    const p = at(turn, far);
    if (site.shore.signed(p) > 0 && site.shore.signed(p) < zone.shore) assert.ok(z.clearance(p) < 0, `後ろ ${turn}度 ${far} m`);
  }
  // 引き返して後ろへ回ると、向かっていることを知らせてから、中に入る
  const seen = new Set();
  during(0, 60, (now) => seen.add(z.update({ now, pos: at(0, 300 - 7 * now), track: Core.norm360(base.dir + 180), gs: 7 })));
  assert.deepEqual([...seen], ['', 'toward', 'inside']);
});

test('禁止区域までの距離：湖岸の帯を見ていない発進位置のまわりでは、数字を出さない', () => {
  const { base, zone } = Venues.biwa;
  const z = new Core.Zone(site);
  const at = (turn, far) => Core.move(site.proj.toXY(base), base.dir + turn, far);
  for (const turn of [-60, 0, 45]) assert.equal(z.distance(at(turn, zone.exempt - 10)), null, `${turn}度`);
  assert.ok(z.distance(at(180, 100)) < 0, '中にいれば、発進位置のまわりでも中とする');
  assert.equal(z.distance(at(0, 2000)), z.clearance(at(0, 2000)));
  // 数字を出す所では、近くにもっと近い区域が無い
  for (let turn = -60; turn <= 60; turn += 15) {
    const p = at(turn, zone.exempt + 20);
    const d = z.distance(p);
    for (let a = 0; a < 360; a += 10) if (d > 40) assert.ok(z.clearance(Core.move(p, a, d - 20)) > 0, `${turn}度 ${a}度`);
  }
});

test('禁止区域：多角形で足した区域は、発進位置のまわりでも効く', () => {
  const base = site.proj.toXY(Venues.biwa.base);
  const ring = [[100, -100], [300, -100], [300, 100], [100, 100]].map(([x, y]) => site.proj.toLL([base[0] + x, base[1] + y]));
  const z = new Core.Zone(new Core.Site({ ...Venues.biwa, zone: { ...Venues.biwa.zone, behind: null, areas: [ring] } }, Lake));
  const c = (x, y) => Math.round(z.clearance([base[0] + x, base[1] + y]));
  assert.deepEqual([c(200, 0), c(50, 0), c(310, 0), c(-200, 0)], [-100, 50, 10, 300]);
  const see = (x, from) => {
    let r;
    during(from, from + 2, (now) => (r = z.update({ now, pos: [base[0] + x, base[1]] })));
    return r;
  };
  assert.deepEqual([see(50, 0), see(200, 2), see(50, 4)], ['', 'inside', ''], '発進位置のまわりでは「近い」を出さない');
});

test('全体の地図：自機がどこにいても、出す範囲に入る', () => {
  const box = { x0: -100, y0: -200, x1: 100, y1: 200 };
  assert.deepEqual(Core.cover(box, null, 20), box);
  assert.deepEqual(Core.cover(box, [0, 0], 20), box);
  for (const p of [[500, 0], [-500, 0], [0, 900], [300, -900]]) {
    const c = Core.cover(box, p, 20);
    assert.ok(c.x0 <= p[0] - 20 && p[0] + 20 <= c.x1 && c.y0 <= p[1] - 20 && p[1] + 20 <= c.y1);
    assert.ok(c.x0 <= -100 && c.x1 >= 100 && c.y0 <= -200 && c.y1 >= 200);
  }
});

test('知らせ：禁止区域、受信なし、位置なしを出し、何もなければ出さない', () => {
  assert.equal(Core.notice({ link: true, pos: [0, 0] }, 'inside', 'inside').word, '禁止区域の中');
  assert.equal(Core.notice({ link: true, pos: [0, 0] }, 'near', 'early').word, '禁止区域が近い');
  assert.equal(Core.notice({ link: true, pos: [0, 0] }, 'near', 'inside'), null, '選んでいなければ、近いだけでは出さない');
  assert.equal(Core.notice({ link: false, pos: null }, '', 'early').word, '受信なし');
  assert.equal(Core.notice({ link: true, pos: null }, '', 'early').word, '位置なし');
  assert.equal(Core.notice({ link: true, pos: [0, 0] }, '', 'early'), null);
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
  for (const m of Venues.biwa.landmarks) assert.ok(shore.signed(site.proj.toXY(m)) < 15, `${m.name}は陸か、そのすぐ横`);
});

test('画面の外の目印：自機から引いた線が、枠から出る所を返す', () => {
  const box = [0, 10, 100, 60];
  const near = (a, b) => a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 1e-9, `${a} ${b}`));
  near(Core.edge([50, 40], [50, -500], box).at, [50, 10]); // 真上
  near(Core.edge([50, 40], [900, 40], box).at, [100, 40]); // 真右
  const e = Core.edge([50, 40], [250, 140], box); // 右下。下の縁に先に当たる
  near(e.at, [90, 60]);
  near(e.dir, [2 / Math.sqrt(5), 1 / Math.sqrt(5)]);
  near([e.far], [Math.hypot(40, 20)]);
  assert.equal(Core.edge([50, 40], [50, 40], box), null); // 同じ点では、向きが決まらない
  assert.equal(Core.edge([50, 5], [50, 90], box), null); // 自機が枠の外
});

test('目印までの距離の書き方：1 km未満は50 mごと、1 kmからは0.1 kmごと', () => {
  assert.deepEqual([0, 20, 149, 974, 976, 3340, 12345].map(Core.away), ['0 m', '0 m', '150 m', '950 m', '1.0 km', '3.3 km', '12.3 km']);
});

test('パイロンは、水の上で、禁止区域の外にある', () => {
  for (const k of Venues.biwa.pylons) assert.ok(shore.signed(site.proj.toXY(k)) > Venues.biwa.zone.shore + 200, k.name);
});
