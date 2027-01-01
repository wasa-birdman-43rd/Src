// 偽データ。計測基板の代わりに、frame.jsと同じ形のデータを作る。画面に触らないので、Nodeの試験でも使う。
(function (root) {
  const node = typeof module === 'object' && module.exports;
  const Core = node ? require('./core.js') : root.Core;
  const Frame = node ? require('./frame.js') : root.Frame;
  const RAD = Math.PI / 180;

  // 偽の飛行が通る点。地図の上で置いただけで、大会のコースではない。画面には出さない。
  const ROUTE = [
    { lat: 35.2487, lon: 136.1516 },
    { lat: 35.2975, lon: 136.244 },
    { lat: 35.3772, lon: 136.1815 },
    { lat: 35.2975, lon: 136.244 },
  ];

  // atは、場面を始めるまでに飛んでおく時間 [s]
  const SCENES = {
    lake: [
      { key: 'cruise', name: '南へ飛行中', at: 900 },
      { key: 'turn', name: '折り返した後', at: 1750 },
      { key: 'late', name: '北からの帰り', at: 5000 },
      { key: 'zone', name: '禁止区域に入る', at: 900 },
      { key: 'launch', name: '発進', at: 0 },
    ],
    runway: [
      { key: 'cruise', name: '飛行中', at: 55 },
      { key: 'side', name: '横へずれた', at: 55 },
      { key: 'launch', name: '滑走から', at: 0 },
    ],
    // どちらの会場にもある、機器の不具合
    fault: [
      { key: 'nopos', name: '位置が取れない', at: 'cruise' },
      { key: 'nolink', name: '受信が途切れた', at: 'cruise' },
      { key: 'weak', name: '受信が悪い', at: 'cruise' },
      { key: 'pitot', name: 'ピトー管の故障', at: 'cruise' },
      { key: 'clog', name: 'ピトー管の詰まり', at: 'cruise' },
      { key: 'lean', name: '右へ傾いた', at: 'cruise' },
      { key: 'altout', name: '高度計の途切れ', at: 'cruise' },
      { key: 'fade', name: '力が落ちた', at: 'cruise' },
    ],
  };
  const scenesOf = (type) => [...SCENES[type], ...SCENES.fault].map((s) => (s.at === 'cruise' ? { ...s, at: SCENES[type][0].at } : s));

  class Demo {
    constructor(site, key) {
      this.site = site;
      this.lake = site.venue.type === 'lake';
      this.set(key);
    }

    set(key) {
      const list = scenesOf(this.site.venue.type);
      this.scene = list.find((s) => s.key === key) || list[0];
      const toXY = this.site.proj.toXY;
      Object.assign(this, { t: 0, seq: 0, turn: 0, marks: 0, leg: 0, done: false, before: [], helm: 0, lift: 0, climb: 0, aim: null, enter: null, from: 0 });
      if (this.lake) {
        Object.assign(this, { route: ROUTE.map(toXY), p: toXY(this.site.venue.base), speed: 4, alt: 9, wind: [1.6, -1.1] });
        this.psi = Core.bearing(this.p, this.route[0]);
      } else {
        const { north, south } = this.site.venue.runway;
        const dir = Core.bearing(toXY(south), toXY(north));
        Object.assign(this, { route: [Core.move(toXY(north), dir, -130)], p: Core.move(toXY(south), dir, 30), psi: dir, speed: 0, alt: 0, wind: [1.1, 0.3] });
      }
      this.gs = this.speed;
      this.track = this.psi;
      // 場面を始めるまでの軌跡も作る
      while (this.t < this.scene.at) {
        this.step(0.5);
        this.before.push({ p: this.p, t: this.t });
      }
      this.from = this.t;
      if (this.scene.key === 'zone') {
        // 一番近い岸へ向け、区域の手前まで進めておく
        const { shore } = this.site;
        const edge = this.site.venue.zone.shore;
        let best = Infinity;
        for (let a = 0; a < 360; a += 10) {
          const d = shore.signed(Core.move(this.p, a, 1500));
          if (d < best) [best, this.aim] = [d, a];
        }
        while (shore.signed(this.p) > edge + 260) {
          this.step(0.5);
          this.before.push({ p: this.p, t: this.t });
        }
        this.enter = this.t + 200 / 7.5; // 区域の手前60 mに着くころ
        this.back = Core.norm360(this.aim + 170);
      } else this.aim = this.scene.key === 'side' ? this.psi + 14 : null;
    }

    // 決まった波の足し合わせ。毎回同じ動きになる。
    wave(a, b) {
      return 0.6 * Math.sin(this.t / a) + 0.4 * Math.sin(this.t / b + 1);
    }

    step(dt) {
      this.t += dt;
      const slow = this.scene.key === 'clog' && this.from;
      let want = { speed: slow ? 5.6 : 7.2, alt: this.lake ? 3.2 : 1.8, tv: 3, ta: this.lake ? 12 : 4 };
      if (!this.lake && this.speed < 6.6 && this.alt < 0.2) want = { ...want, speed: 7.6, alt: 0 };
      // 力が落ちて高度が下がり、引いて保とうとして遅くなり、25 sで戻る
      const faint = this.scene.key === 'fade' && this.from ? (this.t - this.from) % 40 : 0;
      if (faint > 5 && faint < 30) want = { ...want, alt: 1, ta: 12, speed: faint > 18 ? 5.9 : 7 };
      if (this.done) want = { speed: this.alt > 0.3 ? 6.5 : 0, alt: 0, tv: 4, ta: 2 };
      this.speed += (want.speed - this.speed) * Math.min(1, dt / want.tv);
      const was = this.alt;
      this.alt += (want.alt - this.alt) * Math.min(1, dt / want.ta);
      this.climb = (this.alt - was) / dt;

      // 区域に入る場面では、しばらく中を飛んでから引き返す。横へずれる場面では、元へ戻る。
      const shown = this.t - this.from;
      if (this.aim !== null && this.from) {
        if (this.scene.key === 'side' && shown > 10) this.aim = null;
        if (this.scene.key === 'zone' && this.enter && this.t - this.enter > 20) this.aim = this.back;
      }

      const goal = this.route[this.leg];
      if (Core.dist(this.p, goal) < (this.lake ? 120 : 15)) {
        if (this.leg < this.route.length - 1) this.leg++;
        else this.done = true;
      }
      const to = this.aim ?? (this.done ? this.psi : Core.bearing(this.p, goal)) + 7 * this.wave(41, 17) * (this.lake ? 1 : 0.15);
      const err = Core.norm360(to - this.track + 180) - 180;
      const rate = Math.max(-5, Math.min(5, err * 0.4));
      this.turn += (rate - this.turn) * Math.min(1, dt / 1.2);
      this.psi = Core.norm360(this.psi + this.turn * dt);
      this.rate = rate;
      this.helm += (rate * 10 - this.helm) * Math.min(1, dt / 0.3); // 舵は、入力に少し遅れて動く [%]
      this.lift += (15 * this.wave(3.1, 1.2) - this.lift) * Math.min(1, dt / 0.3);

      const ground = this.alt < 0.1; // 地面を走っている間は、風で流されない
      const vx = this.speed * Math.sin(this.psi * RAD) + (ground ? 0 : this.wind[0]);
      const vy = this.speed * Math.cos(this.psi * RAD) + (ground ? 0 : this.wind[1]);
      this.p = [this.p[0] + vx * dt, this.p[1] + vy * dt];
      this.gs = Math.hypot(vx, vy);
      if (this.gs > 0.01) this.track = Core.norm360(Math.atan2(vx, vy) / RAD);
    }

    // 左右の傾き。つり合って曲がるときの角度に、ゆれを足す。
    roll() {
      const lean = this.scene.key === 'lean' ? 8 * Math.min(1, Math.max(0, this.t - this.from) / 4) : 0;
      const ground = this.alt < 0.1;
      return (Math.atan((this.speed * this.turn * RAD) / 9.8) / RAD) * 1.5 + lean + (ground ? 0.2 : 1) * this.wave(2.3, 0.9);
    }

    mark() {
      this.marks++;
    }

    // 追走する人のスマホの位置。機体の右後ろについて行く。受信が悪い場面では離れる。
    chaser() {
      const late = Math.max(0, this.t - this.from);
      const far = ['weak', 'nolink'].includes(this.scene.key) ? Math.min(60, late * 3) : 0;
      const back = 22 + far + 3 * this.wave(13, 7);
      const p = Core.move(Core.move(this.p, this.track + 180, back), this.track + 90, 10);
      return { ...this.site.proj.toLL(p), acc: 4 };
    }

    // 届かないデータか。想定フライトでは、ボートとの距離で変わる
    drops(seq) {
      return this.scene.key === 'weak' && this.t - this.from > 1 && seq % 11 < 5;
    }

    // 飛び方のほかの値。想定フライトでは、計算した値に替える
    gauge() {
      return {
        alt: Math.max(0.25, this.alt + (this.alt > 0.5 ? (this.lake ? 0.25 : 0.1) * this.wave(5, 2.1) : 0)),
        rpm: this.speed > 1 ? 92 + 3 * this.wave(4, 1.3) : 0,
        pitch: (this.alt < 0.1 ? 0 : 2) + 0.8 * this.wave(3.1, 1.2),
        pull: 15 * this.wave(3.1, 1.2), // エレベーターの入力 [%]
        trim: 8, // [%]
        battery: 7.9,
        servo: 12.1, // サーボの電池 [V]
        temp: 31.5,
      };
    }

    // いま届くデータ。届かない場面では空になる。
    frames() {
      const k = this.scene.key;
      const broken = this.t - this.from > 1;
      if (k === 'nolink' && broken) return [];
      const moving = this.speed > 1;
      const v = this.speed + (moving ? 0.12 * this.wave(1.7, 0.6) : 0);
      const ll = this.site.proj.toLL(this.p);
      const seq = this.seq++;
      if (this.drops(seq)) return [];
      const g = this.gauge();
      return [
        Frame.encodeFlight({
          seq,
          t: Math.round(this.t * 1000),
          pitot: k === 'pitot' ? null : k === 'clog' ? 7.2 : v,
          wind: v + 0.15,
          alt: k === 'altout' ? null : g.alt,
          rpm: g.rpm,
          heading: this.psi,
          recording: true,
          can: true,
          marks: this.marks,
          battery: g.battery,
        }),
        Frame.encodePosition({ seq, fix: k === 'nopos' && broken ? 0 : 4, age: 0.08, lat: ll.lat, lon: ll.lon, gs: this.gs, track: this.track, acc: 0.6, sats: 24 }),
        Frame.encodeMotion({
          seq,
          t: Math.round(this.t * 1000),
          roll: this.roll(),
          pitch: g.pitch,
          turn: this.turn,
          climb: this.climb + (moving ? 0.05 * this.wave(5, 2.1) : 0),
          load: 1 + 0.02 * this.wave(0.9, 0.4),
          temp: g.temp,
        }),
        Frame.encodeControl({ seq, t: Math.round(this.t * 1000), rudderCmd: (this.rate || 0) * 10, rudder: this.helm, elevatorCmd: g.pull, elevator: this.lift + g.trim,
          rudderAmp: 0.18 + 0.002 * Math.abs(this.helm), elevatorAmp: 0.16, servoBattery: g.servo }),
      ];
    }
  }

  const api = { Demo, scenesOf };
  if (node) module.exports = api;
  else Object.assign(root, api);
})(typeof self === 'object' ? self : this);
