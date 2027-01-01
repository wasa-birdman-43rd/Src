// 案内と警報の判断。画面にもBLEにも触らない。Nodeでも動く。
//
// 角度は度（北が0、時計回り）、距離はm、速さはm/s、時刻はs。位置は、会場の原点からの [東, 北] のm。
// ずれは「目標の向き − 進んでいる向き」。正なら右へ曲がる。表示も同じ向きだけを使い、逆の意味の針は作らない。
(function (root) {
  const RAD = Math.PI / 180;
  const KY = 6371008.8 * RAD; // 緯度1度の長さ [m]

  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const norm360 = (a) => ((a % 360) + 360) % 360;
  const norm180 = (a) => norm360(a + 180) - 180;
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

  // 進む向きbrgに沿った、基準の点oからの [前, 右] の距離
  const along = (p, o, brg) => {
    const s = Math.sin(brg * RAD);
    const c = Math.cos(brg * RAD);
    const dx = p[0] - o[0];
    const dy = p[1] - o[1];
    return [dx * s + dy * c, dx * c - dy * s];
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
    }
  }

  // ---- 受けた値と、その新しさ ----

  class Store {
    constructor(site) {
      this.stale = site.venue.stale;
      this.proj = site.proj;
      this.flight = null;
      this.position = null;
      this.lost = 0;
      this.unreadable = false; // 長さ、種類、版のどれかが違うデータを受けた
      this.limit = site.venue.acc;
      this.diff = site.venue.speed.diff;
      this.diffHold = site.venue.speed.diffHold;
      this.diffSince = null;
      this.rough = false; // 誤差が大きいので、位置を使っていない
      this.fineSince = null;
    }

    push(m, now) {
      if (!m) {
        this.unreadable = true;
        return;
      }
      const old = this[m.type];
      if (old) this.lost += (m.seq - old.seq + 255) & 255;
      // 基板の時刻（位置では連番）が進んでいなければ、同じ内容を送り続けている。新しい値とみなさない。
      const frozen = old && (m.type === 'flight' ? m.t === old.t : m.seq === old.seq);
      this[m.type] = { ...m, rx: frozen ? old.rx : now, got: now };
      if (m.type === 'position') this.judge(m, now);
    }

    // 誤差が上限を超えた位置は使わない。境目で出たり消えたりしないように、少し良い値が1 s続くまで戻さない。
    judge(m, now) {
      if (!num(this.limit) || !num(m.acc)) return;
      if (m.acc > this.limit) this.rough = true;
      if (!this.rough || m.acc > this.limit * 0.8) this.fineSince = null;
      else {
        this.fineSince ??= now;
        if (now - this.fineSince >= 1) this.rough = false;
      }
    }

    // ピトー管と風車の差が大きいまま続いているか。どちらが正しいかは決めない。
    differs(pitot, wind, now) {
      if (!num(this.diff) || !num(pitot) || !num(wind) || Math.abs(pitot - wind) <= this.diff) {
        this.diffSince = null;
        return false;
      }
      this.diffSince ??= now;
      return now - this.diffSince >= this.diffHold;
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
      const p1 = p && p.fix > 0 && pAge <= this.stale.position && !this.rough && !halted ? p : null;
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
        gs: p1 ? p1.gs : null,
        track: p1 ? p1.track : null,
        acc: p1 ? p1.acc : null,
        lost: this.lost,
      };
    }
  }

  // ---- 案内（会場に共通） ----

  class Nav {
    constructor(site, choice) {
      this.site = site;
      this.venue = site.venue;
      this.setChoice(choice);
    }

    setChoice(key) {
      this.choice = this.venue.choices.find((c) => c.key === key) || this.venue.choices[0];
      this.build();
      this.reset();
    }

    reset() {
      this.cmd = 0;
      this.rate = 0;
      this.last = null;
      this.flying = false;
      this.since = null; // 動き出した時刻
      this.fastSince = null;
      this.blindSince = null;
      this.arrived = false;
      this.byTrack = false; // 進んでいる向きで案内しているか（falseなら機首方位）
      this.above = null; // 速度の警報を出す高さより上にいるか。高度を一度も測れていなければnull
    }

    // 旋回の速さ [度/s]。右が正。少しならす。
    updateRate(v) {
      const l = this.last;
      if (this.byTrack) {
        if (l && v.now > l.now) {
          const dt = v.now - l.now;
          const k = 1 - Math.exp(-dt / 0.7);
          this.rate = dt > 3 ? 0 : this.rate + k * (norm180(v.track - l.track) / dt - this.rate);
        }
        if (!l || v.now > l.now) this.last = { now: v.now, track: v.track };
      } else {
        this.last = null;
        this.rate = 0;
      }
    }

    updateFlying(v) {
      if (this.flying) {
        this.since ??= v.now;
        return;
      }
      if (this.moves(v)) {
        this.flying = true;
        this.since = v.now;
        this.started();
      }
    }

    // 動き出したか。待っている間の向かい風と間違えないように、対気速度ではなく対地速度で見る。
    // 位置が取れないまま発進したときだけ、対気速度と回転数で見る。そうしないと、速度と高度の警報が出ない。
    moves(v) {
      const c = this.venue.start;
      const blind = !v.pos && num(v.speed) && v.speed > c.air && num(v.rpm) && v.rpm > c.rpm;
      const a = this.lasts('fastSince', this.fast(v), v.now, c.hold);
      const b = this.lasts('blindSince', blind, v.now, c.airHold);
      return a || b;
    }

    fast(v) {
      return num(v.gs) && v.gs > this.venue.start.gs;
    }

    // condが、決めた時間だけ続いたか
    lasts(key, cond, now, hold) {
      if (!cond) {
        this[key] = null;
        return false;
      }
      this[key] ??= now;
      return now - this[key] >= hold;
    }

    started() {}

    // 速度と高度の警報を見てよいときか
    watch(v, slow) {
      const s = this.venue.speed;
      const a = this.venue.alt;
      const t = this.since === null ? -1 : v.now - this.since;
      const on = this.flying && !this.arrived;
      if (num(s.above)) {
        // 高度計が途切れても、速度の警報は止めない。直前に飛んでいたなら、飛んでいるとみなす。
        if (num(v.alt)) this.above = v.alt > s.above;
        else if (slow && this.above) this.above = false; // 減速に入ったら、着陸で誤った警報を出さない
      }
      return {
        speed: on && t >= s.after && (!num(s.above) || this.above === true),
        // 高度を一度も測れていないときは、警報は出せない。枠の色だけは出す。
        speedTile: on && t >= s.after && !slow && num(s.above) && this.above === null,
        altLow: on,
        altHigh: on && t >= a.after,
      };
    }

    begin(v) {
      // 境目の近くで基準が入れ替わると、横風のぶんだけずれが跳ぶので、幅を持たせる
      const s = this.venue.steer;
      this.byTrack = num(v.track) && num(v.gs) && v.gs >= (this.byTrack ? s.trackOff : s.trackOn);
      this.updateRate(v);
      this.updateFlying(v);
      const out = { ok: false, cmd: 0, kind: null, err: null, dist: null, next: null, zone: null, way: null, aim: null };
      const ref = this.byTrack ? v.track : v.heading;
      if (v.pos && num(ref)) Object.assign(out, { ok: true, ref, refFrom: this.byTrack ? 'track' : 'heading' });
      return out;
    }

    // ずれから、左（-1）、直進（0）、右（1）を決める
    decide(err) {
      const s = this.venue.steer;
      if (Math.abs(err) > 150 && this.cmd) return this.cmd; // 真後ろの近くで左右が入れ替わらないように
      // 反応の遅れで行き過ぎないように、今の曲がり方で少し先にどこを向くかも見て、早めに「直進」へ戻す
      const side = Math.sign(err);
      const soon = (err - this.rate * s.lead) * side;
      if (this.cmd === side) return Math.min(Math.abs(err), soon) > s.off ? side : 0;
      return Math.abs(err) > s.on && soon > s.off ? side : 0;
    }

    update(v) {
      const out = this.begin(v);
      this.guide(v, out);
      out.flying = this.flying;
      out.arrived = this.arrived;
      out.watch = this.watch(v, out.slow);
      return out;
    }
  }

  // ---- 湖：旋回点を順に回る ----

  class LakeNav extends Nav {
    build() {
      const c = this.venue;
      const toXY = this.site.proj.toXY;
      const start = toXY(c.base);
      const list = this.choice.list.map((k) => ({ key: k, ...c.points[k], at: toXY(c.points[k]) }));
      let from = start;
      for (const w of list) {
        w.in = bearing(from, w.at);
        // 左回りなら旋回点を左に見るので、右へずらした点を目指す
        w.aim = w.side ? move(w.at, w.in + (w.side === 'L' ? 90 : -90), c.pass.offset) : w.at;
        from = w.at;
      }
      this.route = { start, list };
      this.shore = this.site.shore;
    }

    reset() {
      super.reset();
      this.leg = 0;
      this.side = null; // 旋回点を回っている間の向き（-1が左、1が右）
      this.home = false; // 発進直後の範囲にいるのを見た
      this.launched = false; // 飛び始めてから、その範囲を一度出た
      this.departed = false; // 湖岸からの距離を、決めた値まで広げ終えた
      this.detour = null; // 禁止区域を避けて向ける方位
      this.alert = false; // 禁止区域の注意か警報を出している
      this.restSince = null;
      this.unknown = false; // どの区間にいるか分からない
      this.seen = null; // 最後に位置が取れた時刻
    }

    // アプリが途中で再起動しても戻れるように、端末へ残す内容
    snapshot(now) {
      return { venue: this.venue.key, choice: this.choice.key, leg: this.leg, flying: this.flying, flown: this.since === null ? null : now - this.since, launched: this.launched, departed: this.departed };
    }

    // ageは、残してからの時間 [s]。古いもの、別の会場やコースのものは使わない（前の飛行の区間で案内しないため）。
    restore(s, age, now) {
      if (!s || s.venue !== this.venue.key || !this.venue.choices.some((c) => c.key === s.choice)) return false;
      if (!s.flying || !(age >= 0 && age <= this.venue.start.restore) || !this.route.list[s.leg]) return false;
      this.setChoice(s.choice);
      Object.assign(this, { leg: s.leg, flying: true, since: now - age - (s.flown || 0), launched: !!s.launched, departed: !!s.departed });
      return true;
    }

    // 発進位置から離れた所で動き出したと分かったら、途中からの起動とみなす。区間を決めつけない。
    started() {
      this.unknown = !this.home;
    }

    update(v) {
      const z = this.venue.zone;
      const d = v.pos ? dist(v.pos, this.route.start) : null;
      if (d !== null && d < z.launchRadius && !this.launched) {
        this.home = true;
        this.unknown = false;
      }
      if (d !== null && this.flying) {
        if (d >= z.launchRadius) this.launched = true;
        if (d >= z.launchRadius + z.shore) this.departed = true;
      }
      // 運搬で動いた後など、発進位置で止まっていたら、発進前に戻す
      const c = this.venue.start;
      if (this.lasts('restSince', this.flying && d !== null && d < z.launchRadius && num(v.gs) && v.gs < c.still, v.now, c.restHold)) {
        this.reset();
        this.home = true;
      }
      return super.update(v);
    }

    target() {
      return this.route.list[this.leg];
    }

    // 地図に引く線
    line() {
      return [this.leg ? this.route.list[this.leg - 1].aim : this.route.start, ...this.route.list.slice(this.leg).map((w) => w.aim)];
    }

    updateLeg(v) {
      const p = v.pos;
      const w = this.target();
      const c = this.venue.pass;
      if (!w.side) {
        if (dist(p, w.at) < c.goal) this.arrived = true;
        return;
      }
      const [ahead, right] = along(p, w.at, w.in);
      if (ahead > c.beyond && Math.abs(right) < c.lateral) {
        // 予定と逆の側を通っても、旋回点のある側へ回る
        this.advance(right > 0 ? -1 : 1);
        return;
      }
      // 旋回の間ずっと位置が取れなかったとき：もう次の目標へ向かっていれば、区間を進める
      const gap = this.seen !== null && v.now - this.seen > c.gap;
      const ref = this.byTrack ? v.track : v.heading;
      const off = (q) => Math.abs(norm180(bearing(p, q) - ref));
      if (gap && num(ref) && off(w.aim) > 90 && off(this.route.list[this.leg + 1].aim) < 30) this.advance(null);
    }

    advance(side) {
      this.side = side;
      this.leg++;
    }

    guide(v, out) {
      const s = this.venue.steer;
      if (v.pos && this.flying && !this.arrived) {
        if (!this.unknown) this.updateLeg(v);
        this.seen = v.now;
      }
      const w = this.target();
      out.aim = w.aim;
      out.unknown = this.unknown;
      if (v.pos && !this.unknown) {
        out.dist = dist(v.pos, w.aim);
        out.way = { name: w.name, dist: out.dist };
        if (w.side && out.dist < s.near) out.next = w.side === 'L' ? -1 : 1;
      }
      if (!out.ok) return;

      // 旋回点に着く直前は、目標が真横へ回って左右が定まらない。回り始めるまでは、区間の向きを保つ。
      const [ahead, right] = along(v.pos, w.at, w.in);
      const c = this.venue.pass;
      out.passing = !!w.side && ahead > -c.hold && ahead <= c.beyond && Math.abs(right) < c.lateral;
      const want = out.passing ? w.in : bearing(v.pos, w.aim);
      out.kind = this.side ? 'turn' : 'steer';
      const watch = this.flying && !this.arrived && out.refFrom === 'track';
      const launch = this.inLaunch(v.pos);
      // 左右を決めるのは、ここだけにする。目標への案内と、区域から逃げる警報が別々に決めると、
      // 近くで左右が入れ替わり続ける。まず向ける方位を1つ決め、そこへ曲がる側を出す。
      const head = watch && !launch ? this.plan(v.pos, want, v.track, v.gs) : want;
      const err = (out.err = norm180(head - out.ref));
      out.detour = this.detour !== null;
      if (this.side && Math.abs(norm180(want - out.ref)) < s.turnEnd) this.side = null;
      this.cmd = this.choose(v.pos, out.ref, err, watch && !launch);
      out.cmd = this.arrived ? 0 : this.cmd;
      if (watch) out.zone = launch ? this.checkLaunch(err) : this.checkZone(v);
      if (this.unknown && !out.zone) out.cmd = 0;
    }

    inLaunch(p) {
      return this.leg === 0 && !this.launched && dist(p, this.route.start) < this.venue.zone.launchRadius;
    }

    // 禁止区域の端までの余裕。負なら中にいる。
    // 発進位置のまわりは、急に「区域の中」にならないように、離れるにつれて幅を広げる。
    clearance(p) {
      const z = this.venue.zone;
      const wide = this.departed || this.leg ? z.shore : Math.max(0, Math.min(z.shore, dist(p, this.route.start) - z.launchRadius));
      return this.shore.signed(p) - wide;
    }

    // まっすぐ進むと、何m先で禁止区域に入るか。reachまで入らなければreach。
    // 余裕の半分までは、どちらへ進んでも入らないので、まとめて飛ばす。
    free(p, dir, reach) {
      let c = this.clearance(p);
      for (let d = 0; c >= 0; c = this.clearance(move(p, dir, d))) {
        d += Math.max(c / 2, 15);
        if (d >= reach) return reach;
        if (this.clearance(move(p, dir, d)) < 0) return d;
      }
      return 0;
    }

    // 区域の中から、まっすぐ進んで何mで出られるか。岸へ近づく向きと、遠い向きはInfinity。
    exit(p, dir) {
      let last = this.clearance(p);
      for (let d = 40; d <= 600; d += 40) {
        const c = this.clearance(move(p, dir, d));
        if (c < last) return Infinity;
        if (c > 0) return d;
        last = c;
      }
      return Infinity;
    }

    // 向ける方位。目標の方位が空いていればそのまま、ふさがっていれば、空いていて目標に近い方位を選ぶ。
    plan(p, want, ref, gs) {
      const c = this.clearance(p);
      const was = this.detour;
      // 一度よけ始めたら、広く空くまで戻さない
      const reach = Math.max(gs, 3) * this.venue.zone.caution * (was === null ? 1 : 1.3);
      if (c > reach * 2) {
        this.detour = null;
        return want;
      }
      const score = c < 0 ? (h) => 1 - Math.min(600, this.exit(p, h)) / 600 : (h) => this.free(p, h, reach) / reach;
      const wide = was === null ? 10 : 20;
      if (c >= 0 && score(want) >= 1 && score(want - wide) >= 1 && score(want + wide) >= 1) {
        this.detour = null;
        return want;
      }
      const all = [];
      for (let i = 0; i < 36; i++) all.push(score(i * 10));
      const at = (i) => all[(i + 36) % 36];
      const off = (a, b) => Math.abs(norm180(a - b)) / 180;
      let best = null;
      for (let i = 0; i < 36; i++) {
        const h = i * 10;
        const open = Math.min(at(i - 2), at(i - 1), at(i), at(i + 1), at(i + 2));
        const cost = 3 * (1 - open) + (c < 0 ? 0 : off(h, want)) + (was === null ? 0.3 * off(h, ref) : 0.5 * off(h, was));
        if (!best || cost < best.cost) best = { h, cost };
      }
      this.detour = best.h;
      return best.h;
    }

    // 曲がる側。大きく曲がるときは、途中で区域に入らない側を選び、一度決めたら変えない。
    choose(p, ref, err, watch) {
      if (Math.abs(err) <= 60) return this.decide(err);
      const side = this.side && Math.abs(err) > 90 ? this.side : this.cmd || Math.sign(err);
      if (!watch || this.cmd) return side;
      const a = this.arc(p, ref, side, err);
      return a < 0 && this.arc(p, ref, -side, err) > a + 30 ? -side : side;
    }

    // その側へerrだけ曲がる間の、いちばん小さい余裕。区域の中では、曲がり終えたときの余裕。
    arc(p, ref, side, err) {
      const r = this.venue.zone.turnRadius;
      const total = (((side * err) % 360) + 360) % 360;
      const inside = this.clearance(p) < 0;
      let low = Infinity;
      for (let a = 15; a <= total; a += 15) {
        ref += side * 15;
        p = move(p, ref, r * 15 * RAD);
        const c = this.clearance(p);
        low = inside ? c : Math.min(low, c);
      }
      return low;
    }

    // 発進直後は湖岸に近いので、区域ではなく、針路のずれで見る
    checkLaunch(err) {
      if (Math.abs(err) <= this.venue.zone.launchOff) return null;
      return { level: 'warning', dir: this.cmd, sub: 'コース外れ' };
    }

    checkZone(v) {
      const z = this.venue.zone;
      const c = this.clearance(v.pos);
      const reach = v.gs * z.caution;
      let level = null;
      if (c < 0) level = this.exit(v.pos, v.track) < Infinity ? 'caution' : 'warning';
      else if (c < reach * 2) {
        // 一度出したら、左右に10度の余裕ができるまで消さない
        const rays = this.alert ? [v.track, v.track - 10, v.track + 10] : [v.track];
        const ahead = this.free(v.pos, v.track, reach);
        if (ahead < v.gs * z.warn) level = 'warning';
        else if (rays.some((h) => this.free(v.pos, h, reach) < reach)) level = 'caution';
      }
      this.alert = !!level;
      if (!level) return null;
      // 発進位置の近くでは、区域の幅を狭めて見ている。地図の帯と合わないので、距離を出さない。
      const text = !this.departed && !this.leg ? { sub: '岸に近い', near: true } : c < 0 ? { sub: '禁止区域の中' } : { way: { name: '禁止区域', dist: c } };
      return { level, dir: this.cmd, clear: c, ...text };
    }
  }

  // ---- 滑走路：中心線をまっすぐ進み、決めた位置で減速する ----

  class RunwayNav extends Nav {
    build() {
      const r = this.venue.runway;
      const toXY = this.site.proj.toXY;
      const from = toXY(this.choice.to === 'north' ? r.south : r.north);
      const to = toXY(this.choice.to === 'north' ? r.north : r.south);
      const length = dist(from, to);
      const half = this.choice.to === 'north' ? length - r.half : r.half;
      const s = this.choice.slow;
      this.run = { from, to, length, dir: bearing(from, to), slow: num(s.half) ? half - s.half : length - s.end };
      this.slowAt = move(from, this.run.dir, this.run.slow);
    }

    line() {
      return [this.run.from, this.run.to];
    }

    reset() {
      super.reset();
      this.stillSince = null;
    }

    update(v) {
      // 止まった後にまた走り出したら、次の飛行として最初から始める
      if (this.arrived && this.moves(v)) {
        this.reset();
        this.flying = true;
        this.since = v.now;
      }
      return super.update(v);
    }

    guide(v, out) {
      const r = this.run;
      out.aim = this.slowAt;
      if (!v.pos) return;
      const [ahead, right] = along(v.pos, r.from, r.dir);
      const left = r.length - ahead;
      out.off = right;
      out.slow = this.flying && ahead >= r.slow;
      out.dist = out.slow ? left : r.slow - ahead;
      out.way = { name: out.slow ? '滑走路の端' : '減速', dist: Math.max(0, out.dist) };
      // 一瞬だけ0になった値で終わりにしないように、続いたときだけ停止とする
      if (this.lasts('stillSince', this.flying && num(v.gs) && v.gs < this.venue.start.still, v.now, this.venue.start.stillHold)) this.arrived = true;
      if (!out.ok) return;

      const s = this.venue.steer;
      const err = (out.err = norm180(bearing(v.pos, move(r.from, r.dir, ahead + s.ahead)) - out.ref));
      this.cmd = this.decide(err);
      out.cmd = this.arrived ? 0 : this.cmd;
      out.kind = 'steer';
      if (out.refFrom !== 'track' || !this.flying || this.arrived) return;

      const e = this.venue.edge;
      if (left / v.gs < e.end) {
        out.zone = { level: 'warning', dir: 0, clear: left, stop: true, ...(left > 0 ? { way: { name: '滑走路の端', dist: left } } : { sub: '滑走路の端を越えた' }) };
        return;
      }
      // 外へ向かっているときは少し先の位置で、戻っているときは今の位置で比べる
      const soon = right + v.gs * Math.sin(norm180(v.track - r.dir) * RAD) * e.look;
      const off = Math.abs(soon) > Math.abs(right) && soon * right >= 0 ? soon : right;
      const back = Math.abs(soon) < Math.abs(right) - 0.5;
      if (Math.abs(off) > e.caution) {
        out.zone = {
          level: Math.abs(off) > e.warn && !back ? 'warning' : 'caution',
          // 戻っている間は、行き過ぎないように普段の案内に合わせる。中心へ曲げ続けると、反対の端へ飛び出す。
          dir: back ? this.cmd : off > 0 ? -1 : 1,
          clear: this.venue.runway.width / 2 - Math.abs(right),
          way: { name: '中心', dist: Math.abs(right), step: 1 }, // どちらにずれたかは書かない。「左へ」と並ぶと、逆に読まれる
        };
      }
    }
  }

  const makeNav = (site, choice) => new (site.venue.type === 'lake' ? LakeNav : RunwayNav)(site, choice);

  // ---- 警報 ----

  // 上にあるものほど優先する。画面に大きく出すのは、いつも1つだけ。
  const PRIORITY = ['speedLow', 'altLow', 'zoneWarn', 'altHigh', 'zoneCaution'];

  class Alarms {
    constructor(on = 0.4, off = 1.5) {
      this.on = on;
      this.off = off;
      this.state = {};
    }

    reset() {
      this.state = {};
    }

    // 境目の近くでちらつかないように、続いたら出し、しばらく止んだら消す。
    hold(id, active, now) {
      const s = (this.state[id] ??= { shown: false, since: null });
      if (active === s.shown) s.since = null;
      else {
        s.since ??= now;
        if (now - s.since >= (active ? this.on : this.off)) {
          s.shown = active;
          s.since = null;
        }
      }
      return s.shown;
    }

    update(v, nav, venue) {
      const fly = nav.flying && !nav.arrived;
      const w = nav.watch;
      const z = nav.zone;
      if (z) this.zone = z;
      const cond = {
        speedLow: w.speed && num(v.speed) && num(venue.speed.low) && v.speed < venue.speed.low,
        altLow: w.altLow && num(v.alt) && num(venue.alt.low) && v.alt < venue.alt.low,
        altHigh: w.altHigh && num(v.alt) && num(venue.alt.high) && v.alt > venue.alt.high,
        zoneWarn: fly && !!z && z.level === 'warning',
        zoneCaution: fly && !!z,
      };
      // 測れなくなった値の警報は、待たずに消す（古い値の警報を残さない）
      const gone = { speedLow: !num(v.speed), altLow: !num(v.alt), altHigh: !num(v.alt), zoneWarn: !v.pos, zoneCaution: !v.pos };
      const active = [];
      for (const id of PRIORITY) {
        if (gone[id]) {
          // 一瞬欠けただけなら、値が戻ったときにすぐ出せるように、出ていたことは覚えておく
          const s = (this.state[id] ??= { shown: false, since: null });
          s.gone ??= v.now;
          if (v.now - s.gone > this.off) this.state[id] = { shown: false, since: null, gone: s.gone };
          continue;
        }
        if (this.state[id]) this.state[id].gone = null;
        if (this.hold(id, cond[id], v.now)) active.push(id);
      }
      const top = active[0] || null;
      // 警報が止んでから消えるまでの間は、赤をやめて黄にし、左右は今の案内に合わせる
      const held = z || (this.zone && { ...this.zone, dir: this.zone.stop ? 0 : nav.cmd, way: undefined, held: true });
      return { top, active, zone: top && top.startsWith('zone') ? held : null };
    }
  }

  // ---- 画面に出す内容（文字と段階）。見た目はapp.jsとstyle.cssで決める ----

  // 枠の色。赤は警報が出ているときだけにし、一番上の枠と食い違わせない。
  // canは、低い側と高い側を見てよいとき。shownは、いま出ている警報。backは、色を戻すときの幅。
  class TileBand {
    constructor(back) {
      this.back = back;
      this.now = 'none';
    }

    update(x, c, can, shown) {
      return (this.now = this.pick(x, c, can, shown));
    }

    pick(x, c, can, shown) {
      if (!num(x)) return 'none';
      if (shown.low) return 'low';
      if (shown.high) return 'high';
      const lo = c.min ?? c.low;
      const hi = c.max ?? c.high;
      const keep = (a) => (this.now.startsWith(a) ? this.back : 0);
      if (can.low && num(lo) && x < lo + keep('low')) return 'lowish';
      if (can.high && num(hi) && x > hi - keep('high')) return 'highish';
      return 'ok';
    }
  }

  const word = (dir, turn) => (dir ? (dir < 0 ? '左' : '右') + (turn ? '旋回' : 'へ') : '直進');

  const LOST = '外を見て、指示に従う';

  // 矢印は左右の操舵だけに使う。高度や減速に上下の矢印を使うと、直進の矢印と見分けられないため。
  // 一番上の枠。tone：quiet（白。そのまま）、act（青。曲がる）、caution（黄）、warning（赤）、none（灰。案内なし）
  function panel(v, nav, alarm) {
    const way = nav.way;
    if (alarm.top === 'speedLow') return { tone: 'warning', dir: null, icon: null, word: '速度 低い', sub: null };
    if (alarm.top === 'altLow') return { tone: 'warning', dir: null, icon: null, word: '高度 低い', sub: null };
    if (alarm.top === 'altHigh') return { tone: 'warning', dir: null, icon: null, word: '高度 高い', sub: null };
    if (alarm.zone) {
      const z = alarm.zone;
      // 赤は、すぐ動くときだけにする。もう曲がり終えて「直進」なら黄にする。
      const tone = alarm.top === 'zoneWarn' && !z.held && (z.dir || z.stop) ? 'warning' : 'caution';
      if (z.stop) return { tone, dir: null, icon: null, word: '止まる', sub: z.sub, way: z.way };
      return { tone, dir: z.dir, angle: z.dir * 90, icon: 'arrow', word: word(z.dir), sub: z.sub, way: z.way };
    }
    if (!v.link && !v.pos) return { tone: 'none', icon: null, word: '受信なし', sub: LOST };
    if (!v.pos) return { tone: 'none', icon: null, word: '位置なし', sub: LOST };
    if (nav.arrived) return { tone: 'quiet', icon: null, word: nav.slow === undefined ? '着水区域' : '停止', sub: null };
    if (nav.unknown) return { tone: 'none', icon: null, word: '区間不明', sub: LOST };
    if (!nav.ok) return { tone: 'none', icon: null, word: '向き不明', sub: LOST, way };
    // 減速中は、小さなずれを端の山形だけで知らせる。大きくずれたら、上の警報が「左へ」「右へ」を出す。
    if (nav.slow) return { tone: 'act', dir: nav.cmd, icon: null, word: '減速', way };
    const turn = nav.kind === 'turn' && nav.cmd !== 0;
    return {
      tone: nav.cmd ? 'act' : 'quiet',
      dir: nav.cmd,
      // 傾きは、斜め（45度）と真横（90度）の2つだけ。少しだけ傾いた矢印は、直進と見分けられないため。
      angle: nav.cmd * (Math.abs(nav.err) < 45 ? 45 : 90),
      icon: turn && Math.abs(nav.err) > 60 ? 'uturn' : 'arrow',
      word: word(nav.cmd, turn),
      way,
      // 「左へ」のすぐ下に「次 右旋回」を出さない
      next: nav.cmd && nav.cmd !== nav.next ? null : nav.next,
    };
  }

  // 数字は0.5 sごとに、その間の平均へ変える。読めなくなったら、すぐに消す。
  class Steady {
    constructor(period = 0.5) {
      this.period = period;
      this.sum = 0;
      this.n = 0;
      this.at = -Infinity;
      this.value = null;
    }

    push(x, now) {
      if (!num(x)) {
        this.sum = this.n = 0;
        this.at = -Infinity;
        this.value = null;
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

  const fmtDist = (m, step = 10) => {
    if (!num(m)) return ['—', ''];
    if (m >= 995) return [(m / 1000).toFixed(1), 'km'];
    return [String(Math.round(m / step) * step), 'm'];
  };
  // 3文字までに収める。10以上は小数を出さない。
  const fmtShort = (x) => (!num(x) ? '—' : Math.abs(x) < 9.95 ? x.toFixed(1) : String(Math.round(x)));

  const Core = { num, norm180, norm360, makeProj, dist, bearing, move, along, Shore, Site, Store, makeNav, Alarms, Steady, TileBand, panel, word, fmtDist, fmtShort };
  if (typeof module === 'object' && module.exports) module.exports = Core;
  else root.Core = Core;
})(typeof self === 'object' ? self : this);
