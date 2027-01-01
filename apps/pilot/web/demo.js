// 偽データ。計測基板の代わりに、frame.jsと同じ形のデータを作る。画面に触らないので、Nodeの試験でも使う。
(function (root) {
  const node = typeof module === 'object' && module.exports;
  const Core = node ? require('./core.js') : root.Core;
  const Frame = node ? require('./frame.js') : root.Frame;
  const RAD = Math.PI / 180;

  // 場面。holdは、操縦者が案内に従わない時間 [s]
  const SCENES = {
    lake: [
      { key: 'launch', name: '発進', hold: 0 },
      { key: 'cruise', name: '巡航（そのまま）', hold: 0 },
      { key: 'drift', name: '流されて右にずれた', hold: 8 },
      { key: 'near', name: '旋回点の手前', hold: 0 },
      { key: 'turn', name: '旋回中', hold: 0 },
      { key: 'return', name: '帰りの区間で左にずれた', hold: 8 },
      { key: 'zone', name: '禁止区域に近づく', hold: 70 },
      { key: 'astray', name: '発進直後にそれる', hold: 14 },
      { key: 'slow', name: '速度が低い', hold: 0 },
      { key: 'high', name: '高度が高い', hold: 0 },
    ],
    runway: [
      { key: 'launch', name: '滑走から', hold: 0 },
      { key: 'cruise', name: '飛行（そのまま）', hold: 0 },
      { key: 'drift', name: '右へ流された', hold: 5 },
      { key: 'edge', name: '左の端に近づく', hold: 6 },
      { key: 'near', name: '減速の手前', hold: 0 },
      { key: 'over', name: '止まりきれない', hold: 99 },
      { key: 'slow', name: '速度が低い', hold: 0 },
      { key: 'high', name: '高度が高い', hold: 0 },
    ],
    // どちらの会場にもある、機器の不具合
    fault: [
      { key: 'pitot', name: 'ピトー管の故障', hold: 0 },
      { key: 'clog', name: 'ピトー管の詰まり', hold: 0 },
      { key: 'altout', name: '高度計の途切れ', hold: 0 },
      { key: 'nopos', name: '位置が取れない', hold: 0 },
      { key: 'nolink', name: '受信が途切れた', hold: 0 },
    ],
  };
  const scenesOf = (type) => [...SCENES[type], ...SCENES.fault];

  class Demo {
    constructor(site, choice) {
      this.site = site;
      this.lake = site.venue.type === 'lake';
      this.nav = Core.makeNav(site, choice);
      this.set('launch');
    }

    setChoice(key) {
      this.nav.setChoice(key);
      this.set(this.scene.key);
    }

    set(key) {
      const list = scenesOf(this.site.venue.type);
      this.scene = list.find((s) => s.key === key) || list[0];
      this.nav.reset();
      Object.assign(this, { t: 0, seq: 0, pseq: 0, turn: 0, marks: 0, command: 0, out: null, hold: this.scene.hold });
      if (this.lake) this.setLake(this.scene.key);
      else this.setRunway(this.scene.key);
      this.gs = this.speed;
      this.track = this.psi;
    }

    setLake(key) {
      const nav = this.nav;
      const r = nav.route;
      Object.assign(this, { speed: 7.2, alt: 3.2, wind: [0.9, -0.6] });
      // 区間legの、目標からbackだけ手前
      const on = (leg, back, side = 0) => {
        const w = r.list[leg];
        const from = leg ? r.list[leg - 1].aim : r.start;
        const b = Core.bearing(from, w.aim);
        nav.leg = leg;
        this.p = Core.move(Core.move(w.aim, b, -back), b + 90, side);
        this.psi = b;
      };
      const fly = key !== 'launch' && key !== 'astray';
      if (!fly) {
        this.p = r.start;
        this.psi = r.list[0].in;
        this.speed = 4;
        this.alt = 9;
        if (key === 'astray') this.command = -5;
      } else if (key === 'near') on(0, 420);
      else if (key === 'turn') on(0, -45);
      else if (key === 'return') {
        on(1, 6200, -260);
        this.psi -= 22;
      } else if (key === 'drift') {
        on(0, 6400, 240);
        this.psi += 20;
      } else if (key === 'zone') {
        on(0, 7200);
        // 一番近い岸へ向ける
        let best = null;
        for (let a = 0; a < 360; a += 10) {
          const d = this.site.shore.signed(Core.move(this.p, a, 1500));
          if (!best || d < best.d) best = { a, d };
        }
        this.psi = best.a;
        while (this.site.shore.signed(this.p) > this.site.venue.zone.shore + 380) this.p = Core.move(this.p, this.psi, 20);
      } else on(0, 5200);
      nav.flying = fly;
      if (fly) nav.since = -60;
    }

    setRunway(key) {
      const r = this.nav.run;
      Object.assign(this, { speed: 7.2, alt: 1.8, wind: Core.move([0, 0], r.dir + 90, 0.25) });
      const on = (ahead, side = 0, yaw = 0) => {
        this.p = Core.move(Core.move(r.from, r.dir, ahead), r.dir + 90, side);
        this.psi = r.dir + yaw;
      };
      const fly = key !== 'launch';
      if (!fly) {
        on(25);
        this.speed = 0;
        this.alt = 0;
      } else if (key === 'drift') on(140, 1, 5);
      else if (key === 'edge') on(140, -3, -9);
      else if (key === 'near') on(r.slow - 70);
      else if (key === 'over') on(r.length - 170);
      else on(130);
      this.nav.flying = fly;
      if (fly) this.nav.since = -60;
    }

    // 決まった波の足し合わせ。毎回同じ動きになる。
    wave(a, b) {
      return 0.6 * Math.sin(this.t / a) + 0.4 * Math.sin(this.t / b + 1);
    }

    // 目標の対気速度と高度
    targets() {
      const k = this.scene.key;
      if (this.lake) return { speed: k === 'slow' ? 5.8 : k === 'clog' ? 5.6 : 7.2, alt: k === 'high' ? 9.9 : 3.2, tv: 3, ta: 12 };
      const slow = this.out && this.out.slow && k !== 'over';
      if (slow) return { speed: this.alt > 0.3 ? 6.5 : 0, alt: 0, tv: this.alt > 0.3 ? 3 : 4, ta: 2 };
      if (this.speed < 6.6 && this.alt < 0.2) return { speed: 7.6, alt: 0, tv: 4, ta: 2 };
      return { speed: k === 'slow' ? 5.8 : k === 'clog' ? 5.6 : 7.2, alt: k === 'high' ? 4.6 : 1.8, tv: 2, ta: 4 };
    }

    step(dt) {
      this.t += dt;
      const g = this.targets();
      this.speed += (g.speed - this.speed) * Math.min(1, dt / g.tv);
      this.alt += (g.alt - this.alt) * Math.min(1, dt / g.ta);

      // 操縦者：案内の向きへ、ゆっくり曲げる
      const out = this.out;
      let want = this.command;
      if (this.t > this.hold && out && out.ok) {
        const z = out.zone;
        if (z && !z.stop) want = z.dir * (this.lake ? 5 : 4);
        else if (out.kind === 'turn' && out.cmd) want = out.cmd * 5;
        else want = this.lake && Math.abs(out.err) > 30 ? out.cmd * 5 : Math.max(-5, Math.min(5, out.err * (this.lake ? 0.3 : 0.6)));
      }
      this.turn += (want - this.turn) * Math.min(1, dt / (this.lake ? 1.2 : 0.6));
      this.psi = Core.norm360(this.psi + this.turn * dt);

      const ground = !this.lake && this.alt < 0.1; // 地面を走っている間は、風で流されない
      const a = this.psi * RAD;
      const vx = this.speed * Math.sin(a) + (ground ? 0 : this.wind[0]);
      const vy = this.speed * Math.cos(a) + (ground ? 0 : this.wind[1]);
      this.p = [this.p[0] + vx * dt, this.p[1] + vy * dt];
      this.gs = Math.hypot(vx, vy);
      this.track = Core.norm360(Math.atan2(vx, vy) / RAD);
      // 偽データの操縦者も、画面と同じ判断を見て飛ぶ
      this.out = this.nav.update({ now: this.t, pos: this.p, gs: this.gs, track: this.track, heading: this.psi, alt: this.alt });
    }

    mark() {
      this.marks++;
    }

    // いま届くデータ。届かない場面では空になる。
    frames() {
      const k = this.scene.key;
      if (k === 'nolink' && this.t > 1) return [];
      const moving = this.speed > 1;
      const v = this.speed + (moving ? 0.12 * this.wave(1.7, 0.6) : 0);
      const ll = this.site.proj.toLL(this.p);
      const high = this.lake ? 0.25 : 0.1;
      return [
        Frame.encodeFlight({
          seq: this.seq++,
          t: Math.round(this.t * 1000),
          pitot: k === 'pitot' ? null : k === 'clog' ? 7.2 : v,
          wind: v + 0.15,
          alt: k === 'altout' ? null : Math.max(0.25, this.alt + (this.alt > 0.5 ? high * this.wave(5, 2.1) : 0)),
          rpm: moving ? 92 + 3 * this.wave(4, 1.3) : 0,
          heading: this.psi,
          recording: true,
          can: true,
          marks: this.marks,
          battery: 7.9,
        }),
        Frame.encodePosition({
          seq: this.pseq++,
          fix: k === 'nopos' && this.t > 1 ? 0 : 4,
          age: 0.08,
          lat: ll.lat,
          lon: ll.lon,
          gs: this.gs,
          track: this.track,
          acc: 0.6,
          sats: 24,
        }),
      ];
    }
  }

  const api = { Demo, scenesOf };
  if (node) module.exports = api;
  else Object.assign(root, api);
})(typeof self === 'object' ? self : this);
