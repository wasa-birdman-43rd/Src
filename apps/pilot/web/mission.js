// 想定フライト。西へ出て、パイロンを回り、帰る途中で着水するまでの1本を、簡単な計算で作る。偽データの1つで、画面には触らない。
//
// 【仮】機体、体力、風、ボート、パイロンの値は、どれも画面の動きを見るために置いた架空の値である。
// 機体の設計値、パイロットの測定値、大会のコースは使っていない。飛距離や飛行時間の予想に使わない。
(function (root) {
  const node = typeof module === 'object' && module.exports;
  const Core = node ? require('./core.js') : root.Core;
  const { Demo } = node ? require('./demo.js') : root;
  const { Mesh } = node ? require('./mesh.js') : root; // 追走用だけにある
  const Sample = node ? require('./mesh-sample.js') : root.MeshSample;
  const RAD = Math.PI / 180;
  const G = 9.8;
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const ease = (x) => clamp(x, 0, 1) ** 2 * (3 - 2 * clamp(x, 0, 1)); // 0から1へ、なめらかに

  const PLAN = {
    clock: 7.5, // 発進の準備を始める時刻 [時]
    out: 278, // 西へ向かう向き [度]
    far: 5000, // 発進位置から、回るパイロンまで [m]
    other: [320, 6000], // もう1つのパイロンの向き [度] と距離 [m]。このフライトでは行かない
    round: 110, // パイロンを回るときに目ざす半径 [m]。左へ回る。風に流されて、外へふくらむ
    wait: 8, // 走り出すまで [s]
    run: 2.8, // 走る時間 [s]
    deck: 10.5, // 発進したときの水面からの高さ [m]
    cruise: 7.2, // ふだんの対気速度 [m/s]
    alt: 3, // ふだんの高度 [m]
    sink: 0.2, // こがないときに、ふだんの速さで沈む速さ [m/s]
    span: 30, // 翼の端から端まで [m]。水面の近くで抵抗が減る分に使う
    steady: 0.9, // 続けて出せる力。まっすぐ飛ぶのに要る力を1とする
    reserve: 120, // 続けて出せる力を超えて使える分 [s]
  };

  // 風。「から」の向き [度] と速さ [m/s]。朝の弱い北西の風が、途中から強くなる。
  const WIND = { from: [318, 306], speed: [1.3, 2.6], rise: [420, 1000] };
  // 予報の、発進位置での値。1時間ごと。実際より弱めに出しておき、食い違いが見えるようにする。
  const FORECAST = [[7, 325, 0.8], [8, 315, 1.8], [9, 310, 3.1], [10, 310, 3.8]];

  const NAMES = [
    ['plan', '想定：発進から'],
    ['planTurn', '想定：パイロン旋回'],
    ['planTired', '想定：帰りに疲れる'],
    ['planEnd', '想定：着水の前'],
  ];

  class Mission extends Demo {
    // 通しで1度計算して、場面の頭の時刻を決める。毎回同じ飛行になる。
    set(key) {
      this.begin(key);
      if (key === 'plan') return;
      const e = Mission.whole(this.site).events;
      const at = { planTurn: e.turn - 25, planTired: e.tired - 30, planEnd: e.splash - 60 }[key];
      while (this.t < at) {
        this.step(0.1);
        if (Math.round(this.t * 10) % 10 === 0) this.before.push({ p: this.p, t: this.t });
      }
      this.from = this.t;
    }

    // 発進の準備から着水まで、通しで飛ばす。eachは、0.1 s進めるごとに呼ぶ
    static whole(site, each = () => {}) {
      const plan = new Mission(site, 'plan');
      while (!plan.events.splash && plan.t < 3000) {
        plan.step(0.1);
        each(plan);
      }
      return plan;
    }

    begin(key) {
      const { at: base, dir } = this.site.start;
      const pylon = Core.move(base, PLAN.out, PLAN.far); // 回るパイロン
      Object.assign(this, { scene: { key }, t: 0, seq: 0, marks: 0, done: false, before: [], from: 0, base, pylon });
      Object.assign(this, {
        phase: 'wait', // 段階。wait（待つ）、run（台の上を走る）、out（行き）、turn（パイロンを回る）、home（帰り）、water（着水した後）
        events: {}, // 出来事の時刻 [s]
        // 位置と動き。角度は度、長さはm、速さはm/s
        p: base,
        psi: dir, // 機首の向き。台の先端へ走り、発進してから西へ向ける
        track: dir, // 進んでいる向き
        speed: 0, // 対気速度
        gs: 0,
        alt: 0.5,
        climb: 0,
        nose: 0, // 前後の傾き
        bank: 0, // 左右の傾き [rad]
        turn: 0, // 曲がっている速さ [度/s]
        rate: 0, // 曲げたい速さ [度/s]
        air: null, // 1つ前の風
        // 舵 [%]
        helm: 0, // ラダーの実位置
        pull: 0, // エレベーターの入力
        lift: 0, // エレベーターの実位置
        // 体力。まっすぐ飛ぶのに要る力を1とする
        power: 0, // 出している力
        reserve: PLAN.reserve, // 続けて出せる力を超えて使える、残り [s]
        tiredFor: 0, // 使い切ってからの時間 [s]
      });
      // 会場の設定でパイロンの位置を替えても、この架空のフライトでは、回る点を出す
      this.pins = [pylon, Core.move(base, ...PLAN.other)].map((at, i) => ({ name: `パイロン${i + 1}`, at }));
      // ボートは、発進の邪魔にならない横で待つ
      this.boat = Core.move(Core.move(base, PLAN.out, 110), PLAN.out + 90, 45);
      this.boatV = [0, 0];
      this.blow();
    }

    // いまの風 [東向き、北向き]
    blow() {
      const k = ease((this.t - WIND.rise[0]) / (WIND.rise[1] - WIND.rise[0]));
      const speed = WIND.speed[0] + (WIND.speed[1] - WIND.speed[0]) * k + (0.2 + 0.25 * k) * this.wave(19, 7);
      const from = WIND.from[0] + (WIND.from[1] - WIND.from[0]) * k + 8 * this.wave(67, 29);
      this.wind = Core.move([0, 0], from + 180, speed);
    }

    step(dt) {
      this.t += dt;
      this.blow();
      if (this.phase === 'wait' || this.phase === 'run') this.takeoff(dt);
      else if (this.phase === 'water') this.float(dt);
      else this.fly(dt);
      this.follow(dt);
    }

    // 出来事の時刻を残す。2回目からは変えない
    note(name) {
      this.events[name] ??= this.t;
    }

    // 台の上。走り出すまでは止まっている
    takeoff(dt) {
      if (this.phase === 'wait' && this.t >= PLAN.wait) this.phase = 'run';
      this.speed = Math.max(0, this.gs - this.along()); // 向かい風の分だけ、走る速さより大きい
      if (this.phase === 'wait') return;
      this.note('run');
      this.gs += 1.6 * dt;
      this.p = Core.move(this.p, this.psi, this.gs * dt);
      this.power = 1;
      if (this.t < PLAN.wait + PLAN.run) return;
      this.phase = 'out';
      this.alt = PLAN.deck;
      this.air = this.wind;
      this.note('launch');
    }

    // 風の、機首の向きの成分 [m/s]。追い風が正
    along(w = this.wind) {
      return w[0] * Math.sin(this.psi * RAD) + w[1] * Math.cos(this.psi * RAD);
    }

    // まっすぐ飛ぶのに要る力。ふだんの速さ、水面から離れた所で1。遅いと減り、傾けると増え、水面に近いと減る
    need() {
      const x = this.speed / PLAN.cruise;
      const h = (16 * (this.alt + 1.5)) / PLAN.span;
      const near = (h * h) / (1 + h * h);
      const n = 1 / Math.cos(this.bank);
      return 0.5 * x ** 3 + ((0.62 * near) / x) * n * n;
    }

    // パイロンの手前では旋回へ、発進位置を向いたら帰りへ、段階を進める
    advance() {
      if (this.phase === 'out') {
        const out = Core.dist(this.p, this.base);
        this.ahead = PLAN.far - out * Math.cos((Core.bearing(this.base, this.p) - PLAN.out) * RAD); // パイロンの真横までの残り [m]
        if (this.ahead < 5) this.phase = 'turn';
      }
      if (this.phase === 'turn') {
        this.note('turn');
        const home = Core.bearing(this.p, this.base);
        if (this.t - this.events.turn > 20 && Math.abs(Core.norm180(home - this.track)) < 12) {
          this.phase = 'home';
          this.note('home');
        }
      }
    }

    // 目ざす進路
    course() {
      if (this.phase === 'out') {
        // パイロンの右を通る線に乗る
        const gate = Core.move(this.pylon, PLAN.out + 90, PLAN.round);
        return this.ahead < 60 ? PLAN.out : Core.bearing(this.p, gate);
      }
      if (this.phase === 'turn') return Core.bearing(this.pylon, this.p) - 90 - clamp((Core.dist(this.pylon, this.p) - PLAN.round) * 0.5, -35, 35);
      return Core.bearing(this.p, this.base);
    }

    fly(dt) {
      this.steer(dt);
      this.work(dt);
      this.drift(dt);
      if (this.alt > 0.15) return;
      this.note('splash');
      Object.assign(this, { phase: 'water', alt: 0, done: true, climb: 0, rate: 0, pull: 0 });
    }

    // 向きと、左右の傾き
    steer(dt) {
      const sway = (this.phase === 'turn' ? 2 : 5) * this.wave(41, 17); // 段階を進める前に決める
      this.advance();
      this.rate = clamp(Core.norm180(this.course() + sway - this.track) * 0.35, -4.6, 4.6);
      if (this.t - this.events.launch < 6) this.rate *= 0.3; // 加速するまでは大きく曲げない
      this.turn += (this.rate - this.turn) * Math.min(1, dt / 1.5);
      this.psi = Core.norm360(this.psi + this.turn * dt);
      this.bank = Math.atan((this.speed * this.turn * RAD) / G);
      this.helm += (this.rate * 10 - this.helm) * Math.min(1, dt / 0.3);
    }

    // 体力、速さ、高さ
    work(dt) {
      // 風が変わると、機体の勢いの分だけ対気速度が変わる。一定の風の中で向きを変えても、変わらない
      this.speed -= 0.7 * this.along([0, 1].map((i) => this.wind[i] - this.air[i]));
      this.air = this.wind;

      // 出せる力。続けて出せる力を超えると残りが減り、使い切ると、しだいに出なくなる
      if (this.reserve <= 0) this.note('tired'); // 一度使い切ったら戻らない
      const tired = 'tired' in this.events;
      if (tired) this.tiredFor += dt;
      const most = tired ? Math.max(0.35, PLAN.steady - 0.0022 * this.tiredFor) : 1.5;

      // 高度を保つのに要る力と、出せる力の差だけ、上がるか沈む。足りないと、速さを落としてねばる
      const high = this.alt > PLAN.alt + 1;
      const want = clamp((PLAN.alt - this.alt) * 0.25, this.speed < 7.3 ? -1.1 : -0.25, 0.2); // 速さがついたら、浅く滑空する
      const aimV = high ? 7.9 : tired ? 6.5 : PLAN.cruise;
      let a = clamp((aimV - this.speed) * 0.5, -0.3, 1.4);
      const need = this.need();
      const ask = need + (want + (this.speed * a) / G) / PLAN.sink;
      const power = clamp(ask, high ? 0.15 : Math.min(0.7, most), most);
      this.power += (power - this.power) * Math.min(1, dt / 1.5);
      const climb = (this.power - need) * PLAN.sink - (this.speed * a) / G;
      if (climb > want && high) a += Math.min(0.5, ((climb - want) * G) / this.speed); // 余った分は速さに替える
      this.speed += a * dt;
      const rise = (this.power - need) * PLAN.sink - (this.speed * a) / G + 0.06 * this.wave(11, 4.3); // 最後の項は、上下の風
      this.climb += (rise - this.climb) * Math.min(1, dt / 0.6);
      this.alt += this.climb * dt;
      this.reserve = clamp(this.reserve - (this.power - PLAN.steady) * dt, 0, PLAN.reserve);

      this.pull = clamp(-a * 25 + (this.climb < -0.05 && !high ? 12 : 0), -60, 60) + 9 * this.wave(3.1, 1.2);
      this.lift += (this.pull - this.lift) * Math.min(1, dt / 0.3);
      if (this.alt < 3.5) this.note('level');
      if (tired && this.alt < 1.5) this.note('low');
    }

    // 地面に対する動き。横風には、発進してから3 sほどかけて流され始める
    drift(dt) {
      const slip = (1 - ease((this.t - this.events.launch) / 3)) * (this.wind[0] * Math.cos(this.psi * RAD) - this.wind[1] * Math.sin(this.psi * RAD));
      const [vx, vy] = Core.move(Core.move(this.wind, this.psi, this.speed), this.psi + 90, -slip);
      this.nose = Math.atan(this.climb / Math.max(3, this.speed)) / RAD + 2 + (PLAN.cruise - this.speed) * 2;
      this.move(dt, vx, vy);
    }

    // 着水したあと。すぐに止まり、水に浮く
    float(dt) {
      const k = Math.exp(-dt / 0.7);
      this.speed = this.speed * k < 0.05 ? 0 : this.speed * k;
      this.power *= k;
      this.turn *= k;
      this.helm *= k;
      this.lift *= k;
      const gs = this.gs * k;
      this.move(dt, gs * Math.sin(this.track * RAD), gs * Math.cos(this.track * RAD));
    }

    // ボート。機体の右後ろ25 mほどを追う。追いこさず、速さは11 m/sまで
    follow(dt) {
      const wet = this.phase === 'water';
      const ahead = Core.dist(this.base, this.boat) - Core.dist(this.base, this.p);
      if (this.events.launch && ahead < -5) this.note('chase'); // 機体が通り過ぎてから追う
      const go = this.events.chase && !wet;
      const spot = Core.move(Core.move(this.p, this.track + 180, wet ? 8 : 23), this.track + 90, 10);
      const own = [this.gs * Math.sin(this.track * RAD), this.gs * Math.cos(this.track * RAD)];
      let v = [0, 1].map((i) => (go ? own[i] : 0) + (go || wet ? 0.2 * (spot[i] - this.boat[i]) : 0));
      const size = Math.hypot(...v);
      const most = wet ? 5 : 11;
      if (size > most) v = v.map((x) => (x * most) / size);
      const k = Math.min(1, dt / 2);
      this.boatV = this.boatV.map((x, i) => x + (v[i] - x) * k);
      this.boat = this.boat.map((x, i) => x + this.boatV[i] * dt);
    }

    chaser() {
      return { ...this.site.proj.toLL(this.boat), acc: 4 };
    }

    roll() {
      if (this.phase === 'water') return -12 * ease((this.t - this.events.splash) / 2); // 片方の翼が水につく
      return this.phase === 'wait' || this.phase === 'run' ? 0.2 * this.wave(2.3, 0.9) : this.bank / RAD + 0.8 * this.wave(2.3, 0.9);
    }

    // 離れるほど、抜けるデータが増える。着水して5 sたつと、基板が水につかって止まる
    drops(seq) {
      if (this.phase === 'water' && this.t - this.events.splash > 5) return true;
      return (seq * 0.618034) % 1 < clamp((Core.dist(this.p, this.boat) - 45) / 160, 0.01, 0.6);
    }

    gauge() {
      const wet = this.phase === 'water';
      const still = this.phase === 'wait';
      const air = !wet && !still && this.phase !== 'run';
      return {
        alt: wet ? null : air ? Math.max(0.25, this.alt + 0.08 * this.wave(5, 2.1)) : 0.5,
        rpm: still ? 0 : 92 * (0.4 * (this.speed / PLAN.cruise) + 0.6 * Math.sqrt(Math.max(0, this.power))) + (wet ? 0 : 2 * this.wave(4, 1.3)),
        pitch: wet ? this.nose + (-10 - this.nose) * ease((this.t - this.events.splash) / 1.5) : air ? this.nose + 0.5 * this.wave(3.1, 1.2) : 0,
        trim: wet ? 8 : 8 * ease((this.t - 60) / 60),
        battery: 8.2 - 0.3 * (this.t / 1300),
        servo: 12.5 - 0.5 * (this.t / 1300),
        temp: 27 + 6 * (1 - Math.exp(-this.t / 500)),
      };
    }

    // 追走用の地図に重ねる、想定の予報。発進位置ではFORECASTの値にし、ほかの格子には、
    // 予報の見本（2026-08-01）の同じ時刻の、発進位置との差を足す。場所ごとの違いを、実際の予報に似せるため。
    get mesh() {
      const day = Sample?.[this.site.venue.key];
      if (!day || !Mesh) return null;
      const real = new Mesh(day);
      const rows = FORECAST.map(([hour, from, speed]) => {
        const here = real.at(day.start + hour * 3600, this.site.venue.base);
        const [u0, v0] = Core.move([0, 0], here.to, here.speed);
        const [u, v] = Core.move([0, 0], from + 180, speed);
        return { u: day.u[hour].map((w) => w - u0 + u), v: day.v[hour].map((w) => w - v0 + v) };
      });
      return { lat: day.lat, lon: day.lon, start: FORECAST[0][0] * 3600, at: PLAN.clock * 3600 + this.from, u: rows.map((r) => r.u), v: rows.map((r) => r.v) };
    }
  }

  const isMission = (key) => NAMES.some(([k]) => k === key);
  const missions = NAMES.map(([key, name]) => ({ key, name }));
  const makeDemo = (site, key) => (isMission(key) && site.venue.type === 'lake' ? new Mission(site, key) : new Demo(site, key));

  const api = { Mission, makeDemo, missions };
  if (node) module.exports = api;
  else Object.assign(root, api);
})(typeof self === 'object' ? self : this);
