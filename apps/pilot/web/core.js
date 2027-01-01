// 受けた値の新しさ、軌跡、禁止区域の判定。画面にもBLEにも触らない。Nodeでも動く。
//
// 角度は度（北が0、時計回り）、距離はm、速さはm/s、時刻はs。位置は、会場の原点からの [東, 北] のm。
(function (root) {
  const RAD = Math.PI / 180;
  const KY = 6371008.8 * RAD; // 緯度1度の長さ [m]

  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const norm360 = (a) => ((a % 360) + 360) % 360;
  const norm180 = (a) => norm360(a + 180) - 180; // -180から180度に直す
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const bearing = (a, b) => norm360(Math.atan2(b[0] - a[0], b[1] - a[1]) / RAD);
  const move = (p, brg, d) => [p[0] + d * Math.sin(brg * RAD), p[1] + d * Math.cos(brg * RAD)];

  const makeProj = (o) => {
    const kx = KY * Math.cos(o.lat * RAD);
    return {
      toXY: (p) => [(p.lon - o.lon) * kx, (p.lat - o.lat) * KY],
      toLL: (p) => ({ lat: o.lat + p[1] / KY, lon: o.lon + p[0] / kx }),
    };
  };

  // ---- 湖岸までの距離 ----

  class Shore {
    // 線分を32本ずつの束にして、遠い束は計算を省く（湖岸は約3000本ある。スマホを熱くしないため）
    constructor(rings, proj) {
      this.rings = rings.map((r) => r.map(([lon, lat]) => proj.toXY({ lon, lat })));
      this.groups = [];
      for (const r of this.rings) {
        for (let i = 0; i < r.length; i += 32) {
          const p = [];
          for (let k = i; k <= Math.min(i + 32, r.length); k++) p.push(r[k % r.length]);
          const xs = p.map((q) => q[0]);
          const ys = p.map((q) => q[1]);
          this.groups.push({ p, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
        }
      }
    }

    // 水の上なら正、陸の上なら負の、湖岸（島を含む）までの距離
    signed(p) {
      const [x, y] = p;
      let best = Infinity;
      let inside = false;
      for (const g of this.groups) {
        const gx = Math.max(g.x0 - x, 0, x - g.x1);
        const gy = Math.max(g.y0 - y, 0, y - g.y1);
        const far = gx * gx + gy * gy >= best;
        const beside = y < g.y0 || y > g.y1 || x > g.x1; // 右へ引いた半直線と交わらない束
        if (far && beside) continue;
        for (let i = 1; i < g.p.length; i++) {
          const a = g.p[i - 1];
          const b = g.p[i];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          if (!beside && a[1] > y !== b[1] > y && x < a[0] + ((y - a[1]) * dx) / dy) inside = !inside;
          if (far) continue;
          const q = dx * dx + dy * dy;
          let t = q ? ((x - a[0]) * dx + (y - a[1]) * dy) / q : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = x - a[0] - t * dx;
          const ey = y - a[1] - t * dy;
          const d = ex * ex + ey * ey;
          if (d < best) best = d;
        }
      }
      return Math.sqrt(best) * (inside ? 1 : -1);
    }
  }

  // 会場と、その地図
  class Site {
    constructor(venue, lake) {
      this.venue = venue;
      this.proj = makeProj(venue.origin);
      this.shore = venue.type === 'lake' ? new Shore(lake.rings, this.proj) : null;
      this.areas = this.zoneAreas();
    }

    // 湖岸からの帯のほかの禁止区域。多角形を、地図の上の座標 [m] で並べる
    zoneAreas() {
      const { base, zone } = this.venue;
      const areas = (zone?.areas || []).map((r) => r.map(this.proj.toXY));
      if (zone?.behind) {
        const arc = (r) => Array.from({ length: 31 }, (_, i) => move(this.proj.toXY(base), base.dir + 90 + i * 6, r));
        areas.push([...arc(zone.behind.to), ...arc(zone.behind.from).reverse()]);
      }
      return areas;
    }

    // 発進する場所と向き。滑走路の会場では、南の端から30 m入った所から、北へ向かう
    get start() {
      const { base, runway } = this.venue;
      if (base) return { at: this.proj.toXY(base), dir: base.dir };
      const [south, north] = [runway.south, runway.north].map(this.proj.toXY);
      const dir = bearing(south, north);
      return { at: move(south, dir, 30), dir };
    }
  }

  // ---- 受けた値と、その新しさ ----

  // 割合が+100 %と-100 %のときの舵面の角度 [度]【仮。機体で測っていない】。Tailの操舵範囲は、正と負で違い得る。
  // それぞれの側で、割合と角度が比例するとみなす。リンク機構のために比例しなければ、測った表に替える。
  const STEER = { rudder: { plus: 20, minus: 20 }, elevator: { plus: 15, minus: 15 } };
  // 割合を舵面の角度に直す。入力は、操縦桿の分だけの舵角になる。実位置が入力と同じ基準で届くときだけ、2つを比べられる。
  const steer = (v) => {
    for (const k of ['rudder', 'elevator']) {
      for (const key of [k, `${k}Cmd`]) if (num(v[key])) v[key] *= (v[key] < 0 ? STEER[k].minus : STEER[k].plus) / 100;
    }
    return v;
  };

  class Store {
    constructor(site) {
      this.stale = site.venue.stale;
      this.proj = site.proj;
      this.flight = null;
      this.position = null;
      this.lost = 0;
      this.unreadable = false; // 長さ、種類、版のどれかが違うデータを受けた
      this.limit = site.venue.acc;
      this.speed = site.venue.speed;
      // どちらも境目が2つずつあるので、条件をflip()に渡す
      this.apart = new Latch(0, 0, this.speed.diffHold); // 2つの計器が食い違っている
      this.rough = new Latch(0, 0, 1); // 誤差が大きいので、位置を使っていない
    }

    push(m, now) {
      if (!m) {
        this.unreadable = true;
        return;
      }
      const old = this[m.type];
      // 基板の時刻（位置では連番）が進んでいなければ、同じ内容を送り続けている。新しい値とみなさない。
      const frozen = old && (m.type === 'position' ? m.seq === old.seq : m.t === old.t);
      // 抜けは飛行データだけで数える。同じ内容の送り直しと、基板の再起動は数えない。
      if (old && m.type === 'flight' && m.t > old.t) this.lost += (m.seq - old.seq + 255) & 255;
      this[m.type] = { ...m, rx: frozen ? old.rx : now, got: now };
      if (m.type !== 'position') return;
      if (!(m.fix > 0) || (old && now - old.got > this.stale.position)) this.rough.recount(); // 途切れていた間は、良い値が続いたと数えない
      this.judge(m, now);
    }

    // 誤差が上限を超えた位置は使わない。境目で出たり消えたりしないように、少し良い値が1 s続くまで戻さない。
    judge(m, now) {
      if (!num(this.limit)) return;
      const acc = num(m.acc) ? m.acc : 0; // 誤差が届かない位置は、使ってよい値とみなす
      if (acc > this.limit) this.rough.set(true);
      else this.rough.flip(this.rough.value && acc <= this.limit * 0.8, now);
    }

    // ピトー管と風車の差が大きいまま続いているか。どちらが正しいかは決めない。
    // 消すときは、差が十分に小さいか、片方が欠けた状態が、同じ時間だけ続くまで待つ。境目の近くで、誤った値がふつうの値に見えないように。
    differs(pitot, wind, now) {
      const { diff, same } = this.speed;
      if (!num(diff)) return false;
      const gap = num(pitot) && num(wind) ? Math.abs(pitot - wind) : 0;
      return this.apart.flip(this.apart.value ? gap <= (same ?? diff) : gap > diff, now);
    }

    // 古い値は必ずnullにする。最後の値を、今の値のように出さない。
    read(now) {
      const f = this.flight;
      const p = this.position;
      const fAge = f ? now - f.rx : Infinity;
      const pAge = p ? now - p.rx + p.age : Infinity;
      const f1 = fAge <= this.stale.flight ? f : null;
      // 飛行のデータが届いているのに時刻が進まないなら、基板の計測が止まっている。位置も信用しない。
      const halted = f && f.got - f.rx > this.stale.flight && now - f.got <= this.stale.flight;
      const p1 = p && p.fix > 0 && pAge <= this.stale.position && !this.rough.value && !halted ? p : null;
      const part = (m, names) => Object.fromEntries(names.map((k) => [k, m && now - m.rx <= this.stale.flight ? m[k] : null]));
      const pitot = f1 ? f1.pitot : null;
      const wind = f1 ? f1.wind : null;
      return {
        now,
        link: !!f1,
        silence: fAge, // 速度と高度が最後に届いてからの時間。一度も届いていなければInfinity
        unreadable: this.unreadable,
        speed: pitot ?? wind,
        speedFrom: num(pitot) ? 'ピトー管' : num(wind) ? '風車' : null,
        speedDiffers: this.differs(pitot, wind, now),
        pitot,
        wind,
        alt: f1 ? f1.alt : null,
        rpm: f1 ? f1.rpm : null,
        heading: f1 ? f1.heading : null,
        recording: f1 ? f1.recording && !f1.recError : null,
        can: f1 ? f1.can : null,
        marks: f1 ? f1.marks : null,
        battery: f1 ? f1.battery : null,
        pos: p1 ? this.proj.toXY(p1) : null,
        posAt: p1 ? p1.rx - p1.age : null, // その位置を測った時刻
        gs: p1 ? p1.gs : null,
        track: p1 ? p1.track : null,
        acc: p1 ? p1.acc : null,
        lat: p1 ? p1.lat : null,
        lon: p1 ? p1.lon : null,
        sats: p1 ? p1.sats : null,
        ...part(this.motion, ['roll', 'pitch', 'turn', 'climb', 'load', 'temp']),
        ...steer(part(this.control, ['rudderCmd', 'rudder', 'elevatorCmd', 'elevator', 'rudderAmp', 'elevatorAmp', 'servoBattery'])),
        lost: this.lost,
      };
    }
  }

  // ---- 向き ----

  // 地図を回す向き。進んでいる向きを使い、遅いときは機首方位を使う。
  // 境目の近くで基準が入れ替わると、横風のぶんだけ地図が跳ぶので、幅を持たせる。
  class Facing {
    constructor() {
      this.byTrack = false;
    }

    read(v) {
      this.byTrack = num(v.track) && num(v.gs) && v.gs >= (this.byTrack ? 1.0 : 1.5); // 【仮】
      return this.byTrack ? v.track : v.heading;
    }
  }

  // ---- 風 ----

  // 風 ＝ 地面に対する動き − 空気に対する動き。横滑りは測っていないので、0とみなす。
  // 一瞬の値は誤差が大きいので、約15 sの平均にする。旋回中は横滑りが増えるので、平均に入れない。
  class Wind {
    constructor() {
      this.clear();
    }

    clear() {
      Object.assign(this, { x: 0, y: 0, w: 0, time: 0, at: null, last: null, from: null, heads: [] });
    }

    push(v) {
      const { now } = v;
      const dt = this.last === null ? 0 : Math.min(0.5, Math.max(0, now - this.last));
      this.last = now;
      if (v.speedFrom && this.from && v.speedFrom !== this.from) this.clear(); // ピトー管と風車の値を混ぜない
      if (v.speedFrom) this.from = v.speedFrom;
      if (!num(v.heading)) this.heads = [];
      else this.heads.push([now, v.heading]);
      while (this.heads.length && now - this.heads[0][0] > 2) this.heads.shift();
      // 4 m/s未満は、走り始めや止まる前とみなす【仮】
      if (!dt || !num(v.speed) || v.speed < 4 || v.speedDiffers || !num(v.heading) || !num(v.gs) || !num(v.track)) return;
      const [t0, h0] = this.heads[0];
      const turned = Math.abs(norm180(v.heading - h0));
      if (now - t0 < 1 || turned / (now - t0) > 3) return; // 毎秒3度を超えたら旋回中【仮】
      const g = move([0, 0], v.track, v.gs);
      const a = move([0, 0], v.heading, v.speed);
      // 長く途切れたら、前の風を捨てて、たまるまで待つ。短い途切れでも、その間の分だけ前の風を薄める。
      if (this.at !== null && now - this.at > 30) Object.assign(this, { x: 0, y: 0, w: 0, time: 0 });
      const k = Math.exp(-(this.at === null ? dt : now - this.at) / 15);
      this.x = this.x * k + (g[0] - a[0]) * dt;
      this.y = this.y * k + (g[1] - a[1]) * dt;
      this.w = this.w * k + dt;
      this.time += dt;
      this.at = now;
    }

    // { speed, to }。toは吹いていく向き。10 s分たまるまでと、30 s更新できないときはnull【仮】
    read(now) {
      if (this.time < 10 || now - this.at > 30) return null;
      const p = [this.x / this.w, this.y / this.w];
      return { speed: Math.hypot(...p), to: bearing([0, 0], p) };
    }
  }

  const POINTS = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
  const SIDES = ['正面', '右前', '右', '右後ろ', '後ろ', '左後ろ', '左', '左前'];
  const eighth = (a) => Math.round(norm360(a) / 45) % 8;
  // 風が来る方角と、機体から見てどちらから来るか。風は「来る側」で呼ぶ。
  const windFrom = (w, heading) => ({ point: POINTS[eighth(w.to + 180)], side: num(heading) ? SIDES[eighth(w.to + 180 - heading)] : null });

  // 矢印や方向を出してよい強さか。1 m/s以下では、横滑りなどの誤差で向きが逆にもなる【仮】
  const windClear = (w) => !!w && Math.round(w.speed) >= 2;

  // ---- 追走する人との距離 ----

  // 機体と追走する人の水平距離 [m]。どちらかの位置が無い、自分の位置が2 sより古い、誤差が10 mより大きいときはnull【仮】
  // スマホの誤差は数mあるので、100 mまでは5 m、それより先は10 mに丸める。
  const gap = (pos, me, now) => {
    if (!pos || !me || !me.pos || !num(me.acc) || me.acc > 10 || now - me.at > 2) return null;
    const d = dist(pos, me.pos);
    const step = d < 100 ? 5 : 10;
    return Math.round(d / step) * step;
  };

  // ---- 傾き ----

  // 画面の端のバーに出す左右の傾き。下がった側のバーが下へ、上がった側が上へ伸びる。
  // full度でいっぱいになる。色の境目 [度] は【仮】で、機体の限界とは関係がない。
  const LEAN = { full: 10, steps: [3, 6] };
  // 細かいゆれは0.3 sほどでならす。色は、境目より0.7度戻るまで変えない。画面の端で点滅すると、異常に見えるため。
  class Lean {
    constructor() {
      this.reset();
    }

    reset() {
      this.roll = this.at = null;
      this.level = 0;
      this.over = new Latch(0, 1, 1); // 4度を1 s超えたら「傾き過ぎ」、3度まで戻って1 sたったら消す【仮】
    }

    push(roll, now) {
      if (!num(roll)) {
        this.reset();
        return null;
      }
      const k = this.roll === null ? 1 : 1 - Math.exp(-Math.max(0, now - this.at) / 0.3);
      this.roll = (this.roll ?? 0) + (roll - (this.roll ?? 0)) * k;
      this.at = now;
      const over = (less) => LEAN.steps.filter((s) => Math.abs(this.roll) >= s - less).length;
      this.level = Math.max(over(0), Math.min(this.level, over(0.7)));
      return { right: Math.max(-1, Math.min(1, this.roll / LEAN.full)), level: this.level, roll: this.roll, over: this.over.push(4 - Math.abs(this.roll), now) };
    }
  }

  // ---- 速度と高度の知らせ ----

  // 「遅い」。4 m/s未満は、発進の前や着水の後とみなす。2つの計器が食い違う間は、どちらが正しいか分からないので出さない。
  class Slow {
    constructor({ slow, fast }) {
      this.latch = new Latch(slow, fast);
    }

    push(v) {
      if (num(v.speed) && v.speed >= 4 && !v.speedDiffers) return this.latch.push(v.speed, v.now);
      this.latch.set(false);
      return false;
    }
  }

  // 下がり続けているか。直近2 sの平均が、その10 s前の2 sの平均より0.4 m以上低ければtrue、差が0.2 mを切ったらfalse【仮】
  class Sink {
    constructor() {
      this.rows = [];
      this.value = false;
    }

    push(alt, now) {
      const last = this.rows.at(-1);
      if (!num(alt) || (last && now - last[0] > 1)) this.rows = []; // 途切れた前後を比べない
      if (num(alt)) this.rows.push([now, alt]);
      while (this.rows.length && now - this.rows[0][0] > 12) this.rows.shift();
      const mean = (from, to) => {
        const m = this.rows.filter(([t]) => now - t >= from && now - t < to);
        return m.length ? m.reduce((sum, r) => sum + r[1], 0) / m.length : null;
      };
      const [old, fresh] = [mean(10, 12.1), mean(0, 2)];
      this.value = num(old) && num(fresh) && old - fresh >= (this.value ? 0.2 : 0.4);
      return this.value;
    }
  }

  // ---- 記録 ----

  // グラフに出す値を、直近の分だけ残す。欠けた値と、途切れた間は、線をつながない。
  class Log {
    constructor(keys, { every = 0.2, keep = 600 } = {}) {
      Object.assign(this, { keys, every, keep, rows: [] });
    }

    push(now, v) {
      const last = this.rows.at(-1);
      if (last && now - last.now < this.every - 1e-6) return;
      this.rows.push({ now, ...Object.fromEntries(this.keys.map((k) => [k, num(v[k]) ? v[k] : null])) });
      let old = 0;
      while (now - this.rows[old].now > this.keep) old++;
      if (old > 50) this.rows.splice(0, old); // 毎回詰めると重いので、まとめて捨てる
    }

    recent(now, span) {
      return this.rows.filter((r) => r.now >= now - span);
    }

    // 時刻atに一番近い行。0.5 sより離れていればnull
    near(at) {
      let best = null;
      for (const r of this.rows) if (!best || Math.abs(r.now - at) < Math.abs(best.now - at)) best = r;
      return best && Math.abs(best.now - at) <= 0.5 ? best : null;
    }
  }

  // グラフの縦の範囲。切りのよい数にそろえ、狭くてもminだけの幅を取る。
  function range(values, min) {
    const list = values.filter(num);
    if (!list.length) return [0, min];
    const lo = Math.min(...list);
    const hi = Math.max(...list);
    const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find((s) => Math.max(hi - lo, min) / s <= 4) || 1000;
    let a = Math.floor(lo / step) * step;
    let b = Math.ceil(hi / step) * step;
    while (b - a < min) {
      b += step;
      if (b - a < min) a -= step;
    }
    return [a, b];
  }

  // ---- 受信の割合 ----

  // 直近10 sに、飛行のデータが予定の何%届いたか。距離を変えて電波を試すときに使う。
  class Reception {
    constructor(hz = 10) {
      this.hz = hz;
      this.list = [];
      this.from = null;
    }

    push(now) {
      this.from ??= now;
      this.list.push(now);
    }

    read(now) {
      while (this.list.length && now - this.list[0] >= 10) this.list.shift();
      if (this.from === null || now - this.from < 1) return null;
      return Math.min(100, Math.round((100 * this.list.length) / (Math.min(10, now - this.from) * this.hz)));
    }
  }

  // ---- 軌跡 ----

  // 通った所を、途切れごとに分けて持つ。途切れた間を線でつなぐと、通っていない所を通ったように見えるため。
  class Trail {
    constructor({ step, slack }) {
      this.step = step; // 点を残す間隔 [m]
      this.slack = slack; // 位置が飛んだとみなすときの余裕 [m]
      this.clear();
    }

    clear() {
      this.parts = [];
      this.seen = null; // 最後に取れた位置 [東, 北, 測った時刻]
    }

    // atは位置を測った時刻。画面に出している時刻を渡すと、途切れを短く見てしまう。
    push(p, at) {
      if (!p) return;
      const { seen } = this;
      const q = (this.seen = [p[0], p[1], at]);
      const part = this.parts.at(-1);
      // 3 sを超える途切れと、対地速度15 m/sでも届かない所への移動は、つながない【仮】
      if (!seen || at - seen[2] > 3 || dist(seen, q) > 15 * Math.max(0, at - seen[2]) + this.slack) this.parts.push([q]);
      else if (dist(part.at(-1), q) >= this.step) part.push(q);
    }

    // いまからspan [s] 前までの軌跡
    recent(now, span) {
      if (span === Infinity) return this.parts;
      return this.parts.map((part) => part.filter((q) => q[2] >= now - span)).filter((part) => part.length);
    }
  }

  // 「全体」で出す範囲。自機が外へ出たら、入るまで広げる。黙って画面から消さないため。
  // mは、自機のまわりに空ける長さ [m]。
  function cover({ x0, y0, x1, y1 }, p, m) {
    if (!p) return { x0, y0, x1, y1 };
    return { x0: Math.min(x0, p[0] - m), y0: Math.min(y0, p[1] - m), x1: Math.max(x1, p[0] + m), y1: Math.max(y1, p[1] + m) };
  }

  // ---- 禁止区域 ----

  // 多角形の外なら正、中なら負の、端までの距離
  function outside(ring, [x, y]) {
    let best = Infinity;
    let inside = false;
    ring.forEach((b, i) => {
      const a = ring.at(i - 1);
      const d = [b[0] - a[0], b[1] - a[1]];
      const q = d[0] ** 2 + d[1] ** 2;
      const t = q ? Math.min(1, Math.max(0, ((x - a[0]) * d[0] + (y - a[1]) * d[1]) / q)) : 0;
      best = Math.min(best, Math.hypot(x - a[0] - t * d[0], y - a[1] - t * d[1]));
      if (a[1] > y !== b[1] > y && x < a[0] + ((y - a[1]) * d[0]) / d[1]) inside = !inside;
    });
    return inside ? -best : best;
  }

  // 0.5 s続いたら切り替える。境目の近くでちらつかないように、出す境目と消す境目を分ける。
  class Latch {
    constructor(on, off, hold = 0.5) {
      Object.assign(this, { on, off, hold, value: false, since: null });
    }

    push(c, now) {
      return this.flip(this.value ? c > this.off : c < this.on, now);
    }

    // wantがhold秒続いたら、反対へ切り替える
    flip(want, now) {
      if (!want) this.since = null;
      else if (now - (this.since ??= now) >= this.hold) this.set(!this.value);
      return this.value;
    }

    // 待たずに決める
    set(value) {
      this.value = value;
      this.recount();
    }

    // 続いた時間を、数え直す
    recount() {
      this.since = null;
    }
  }

  // 中にいるか、近くにいるかだけを知らせる。逃げる向きは出さない。
  class Zone {
    // limitは、区域に入る何秒前から「向かっている」とするか
    constructor(site, limit = site.venue.zone?.ahead ?? 0) {
      this.limit = limit;
      this.shore = site.shore;
      this.zone = site.venue.zone;
      this.base = this.zone?.shore && site.proj.toXY(site.venue.base);
      this.areas = site.areas;
      this.reset();
    }

    reset() {
      this.inside = new Latch(0, 10);
      this.near = new Latch(this.zone?.near ?? -Infinity, (this.zone?.near ?? 0) + 30);
      this.toward = new Latch(this.zone ? this.limit : -Infinity, this.limit + 5);
      this.ahead = null; // 向かっているときの、入るまでの時間 [s]、場所、画面に出す秒
      this.margin = Infinity; // 区域の端までの距離 [m]。中では負
      this.longerSince = null; // 出す秒を増やしてよい状態が始まった時刻
      this.lostAt = null; // 位置が途切れた時刻
    }

    // 出す秒は、5 sごとに少なめにする。減るときはすぐ、増えるときは続いたときだけ変える。境目で行き来させないため。
    count(time, now) {
      const step = (t) => Math.max(0, Math.floor(t / 5) * 5);
      const old = this.ahead?.sec;
      if (old === undefined || step(time) < old) {
        this.longerSince = null;
        return step(time);
      }
      if (step(time - 2) <= old) this.longerSince = null;
      else this.longerSince ??= now;
      if (this.longerSince === null || now - this.longerSince < 1) return old;
      this.longerSince = null;
      return step(time - 2);
    }

    // 発進位置のまわりか
    aroundBase(p) {
      return !!this.base && dist(p, this.base) < this.zone.exempt;
    }

    // 区域の端までの距離。負なら中にいる。区域のない会場ではInfinity。
    // 発進位置のまわりでは、湖岸からの帯だけを外す。areasは外さない。
    clearance(p) {
      let c = Infinity;
      if (this.base && !this.aroundBase(p)) c = this.shore.signed(p) - this.zone.shore;
      for (const r of this.areas) c = Math.min(c, outside(r, p));
      return c;
    }

    // 画面に出す、区域までの距離 [m]。中では負。
    // 発進位置のまわりでは湖岸からの帯を見ていないので、外にいる間は分からないとする。遠い値を出すと、余裕があると読み違える。
    distance(p) {
      const c = this.clearance(p);
      return c > 0 && this.aroundBase(p) ? null : c;
    }

    // このまま真っすぐ進んだとき、区域に入るまでの時間と場所。limit [s] までに入らなければnull。
    // 曲がっている途中でも、いまの進路を延ばすだけにする。
    entry(v, limit) {
      if (!this.zone || !num(v.track) || !num(v.gs) || v.gs < 2) return null;
      const far = v.gs * limit;
      // 区域の端までの距離ぶんは、進んでも入らないので飛ばす。発進位置のまわりでは湖岸の帯を見ていないので、20 mずつ進む。
      for (let d = 0; d <= far; ) {
        const at = move(v.pos, v.track, d);
        const c = this.clearance(at);
        if (c <= 0) return { time: d / v.gs, spot: at };
        d += Math.max(5, this.aroundBase(at) ? Math.min(20, c) : c);
      }
      return null;
    }

    // 'inside'（中）、'toward'（向かっている）、'near'（近い）、''のどれか
    update(v) {
      if (!v.pos) {
        this.ahead = null;
        // 位置がない間は出さない。すぐに戻ったときは、続きとして扱う。
        this.lostAt ??= v.now;
        const over = v.now - this.lostAt > 3;
        for (const latch of [this.inside, this.near, this.toward]) over ? latch.set(false) : latch.recount();
        return '';
      }
      this.lostAt = null;
      const c = (this.margin = this.clearance(v.pos));
      // 発進位置のまわりは、もともと区域に近い。発進のたびに出さないように、「近い」は離れてから見る。
      const near = this.near.push(this.aroundBase(v.pos) ? Infinity : c, v.now);
      const ahead = this.entry(v, this.limit + 5);
      const toward = this.toward.push(ahead ? ahead.time : Infinity, v.now);
      const inside = this.inside.push(c, v.now);
      if (inside || !toward) this.ahead = null;
      else if (ahead) this.ahead = { ...ahead, sec: this.count(ahead.time, v.now), now: v.now };
      else if (this.ahead) {
        // 進路が一瞬だけ外れた。消すと決まるまでは、前の場所と、減らした時間を使う。
        const time = Math.max(0, this.ahead.time - (v.now - this.ahead.now));
        this.ahead = { ...this.ahead, time, sec: this.count(time, v.now), now: v.now };
      }
      return inside ? 'inside' : this.ahead ? 'toward' : near ? 'near' : '';
    }
  }

  // 一番目立たせる知らせ。何もなければnull。dangerはZone.update()の判定、aheadはZone.ahead。
  // warnは、いつから知らせるか。'early'（近いときから）、'ahead'（向かっているときから）、'inside'（中だけ）
  function notice(v, danger, warn, ahead) {
    if (danger === 'inside') return { tone: 'warning', word: '禁止区域の中' };
    if (!v.link && !v.pos) return { tone: 'none', word: '受信なし' };
    if (!v.pos) return { tone: 'none', word: '位置なし' };
    if (danger === 'toward' && warn !== 'inside') {
      if (!ahead.sec) return { tone: 'toward', word: 'まもなく区域', voice: 'まもなく禁止区域' };
      return { tone: 'toward', word: `区域まで ${ahead.sec}秒`, voice: `禁止区域まで${ahead.sec}秒` };
    }
    if (danger === 'near' && warn === 'early') return { tone: 'near', word: '禁止区域が近い' };
    return null;
  }

  // 数字は0.5 sごとに、その間の平均へ変える。読めなくなったら、すぐに消す。
  class Steady {
    constructor(period = 0.5) {
      this.period = period;
      this.clear();
    }

    clear() {
      this.sum = this.n = 0;
      this.at = -Infinity;
      this.value = null;
    }

    push(x, now) {
      if (!num(x)) {
        this.clear();
        return null;
      }
      this.sum += x;
      this.n++;
      if (now - this.at >= this.period || now < this.at) {
        this.value = this.sum / this.n;
        this.sum = this.n = 0;
        this.at = now;
      }
      return this.value;
    }
  }

  // 丸めて0になる負の値には、符号を付けない
  const fix = (x, n) => (num(x) ? x.toFixed(n).replace(/^-(0(\.0+)?)$/, '$1') : '—');
  // 正と負を言葉にする。符号の向きを覚えていなくても読めるように。
  const sided = (x, plus, minus, n) => {
    const s = fix(num(x) ? Math.abs(x) : x, n);
    return s === '—' || Number(s) === 0 ? s : `${x > 0 ? plus : minus} ${s}`;
  };
  // 舵角の言い方。舵面の後縁が動く向きで言う。
  const rudderWord = (x, n = 0) => (num(x) ? `${sided(x, '右', '左', n)}°` : '—');
  const elevatorWord = (x, n = 0) => (num(x) ? `${sided(x, '上', '下', n)}°` : '—');
  // 3文字までに収める。10以上は小数を出さない。
  const fmtShort = (x) => (!num(x) ? '—' : Math.abs(x) < 9.95 ? fix(x, 1) : String(Math.round(x)));

  const clockWord = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; // 分:秒

  // 画面の中の点aから点bへ引いた線が、枠 [左, 上, 右, 下] から出る所。aが枠の外か、2点が重なるときはnull
  function edge(a, b, [x0, y0, x1, y1]) {
    const d = [b[0] - a[0], b[1] - a[1]];
    const far = Math.hypot(...d);
    if (!far || a[0] < x0 || a[0] > x1 || a[1] < y0 || a[1] > y1) return null;
    const t = Math.min(d[0] > 0 ? (x1 - a[0]) / d[0] : d[0] < 0 ? (x0 - a[0]) / d[0] : Infinity, d[1] > 0 ? (y1 - a[1]) / d[1] : d[1] < 0 ? (y0 - a[1]) / d[1] : Infinity);
    return { at: [a[0] + d[0] * t, a[1] + d[1] * t], dir: [d[0] / far, d[1] / far], far: far * t };
  }
  // 目印までの距離。1 km未満は50 mごとにする
  const away = (d) => (d < 975 ? `${Math.round(d / 50) * 50} m` : `${(d / 1000).toFixed(1)} km`);

  const Core = { num, norm360, norm180, makeProj, dist, bearing, move, edge, away, Shore, Site, Store, Facing, Wind, windFrom, windClear, gap, STEER, LEAN, Lean, Slow, Sink, Log, range, Reception, Trail, cover, Zone, notice, Steady, fix, sided, rudderWord, elevatorWord, fmtShort, clockWord };
  if (typeof module === 'object' && module.exports) module.exports = Core;
  else root.Core = Core;
})(typeof self === 'object' ? self : this);
