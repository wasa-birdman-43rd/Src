// 受けたデータから、画面に出す値を作る。パイロット用と追走用で共通。画面には触らない。
// 今は、偽データ（demo.js、mission.js）か、スマホの測位と傾き（phone.js）で動く。計測基板につなぐときは、次の4つを替える。
// - step()の中身をBLEの通知に替える。読めないデータも、Store.push(null)で知らせる。
// - 受けた時刻と今の時刻を、スリープ中も進む時計で比べる。performance.now()は、Androidではスリープ中に止まる。
//   PhoneTrial.pace()（phone.js）にある0.5 sの上限は偽データを進めるためのもので、残すと、止まっていた間の古い値を新しいとみなす。
// - 追走する人の位置を、スマホの位置情報に替える。受けた時刻も、同じ時計で比べる。
// - 軌跡を端末に残し、アプリが再起動しても続きから描く。
(function (root) {
  const node = typeof module === 'object' && module.exports;
  const Core = node ? require('./core.js') : root.Core;
  const Frame = node ? require('./frame.js') : root.Frame;
  const { makeDemo } = node ? require('./mission.js') : root;

  const { num } = Core;

  class Session {
    constructor(site, scene) {
      this.site = site;
      this.lead = undefined; // 区域に入る何秒前から知らせるか。無ければ会場の値
      this.now = 0; // 画面の時刻 [s]。早送りでは、この時刻も速く進める。
      this.restart(scene);
    }

    restart(scene) {
      const { site } = this;
      const demo = (this.demo = typeof scene === 'object' ? scene : makeDemo(site, scene)); // スマホで試すときは、場面の代わりにPhoneを渡す
      this.store = new Core.Store(demo.relax ? { proj: site.proj, venue: { ...site.venue, ...demo.relax } } : site);
      this.trail = new Core.Trail(site.venue.trail);
      this.zone = new Core.Zone(site, this.lead);
      this.facing = new Core.Facing();
      this.wind = new Core.Wind();
      this.lean = new Core.Lean();
      this.slow = new Core.Slow(site.venue.speed);
      this.sink = new Core.Sink();
      this.reception = new Core.Reception();
      this.log = new Core.Log(['pitot', 'wind', 'alt', 'rpm', 'roll', 'rudderCmd', 'rudder', 'elevatorCmd', 'elevator', 'windSpeed']);
      // 飛んだ道のり [m]。対地速度を足していく。途切れた間は、戻ったときに、まっすぐ飛んだとみなして足す
      this.flown = 0;
      this.anchor = null; // 最後に届いた位置と、測った時刻、そこまでの道のり
      this.lostPos = false; // 位置が途切れているか
      demo.before.forEach((b, i, all) => (this.flown += i ? Core.dist(all[i - 1].p, b.p) : 0)); // 場面が始まる前の分
      this.home = site.venue.base ? site.proj.toXY(site.venue.base) : null;
      this.seen = null; // 最後に取れた位置と向き
      // 場面が始まる前に飛んだ分の軌跡
      this.now += 10;
      this.start = this.now; // 受け始めた時刻
      this.rest = 0; // まだ進めていない時間 [s]
      for (const b of demo.before) this.trail.push(b.p, this.now - demo.t + b.t);
      this.step(0.1);
    }

    step(dt) {
      // データは0.1 sごとに1回だけ届く。端数は次へ回す。端数でも作ると、受信の割合が高く出る。
      const d = 0.1;
      for (this.rest += dt; this.rest > d - 1e-6; this.rest -= d) {
        this.demo.step(d);
        this.now += d;
        const { now } = this;
        for (const f of this.demo.frames()) {
          const m = Frame.decode(f);
          this.store.push(m, now);
          if (m?.type === 'flight') this.reception.push(now);
        }
        const v = this.store.read(now);
        this.trail.push(v.pos, v.posAt);
        const boat = this.demo.chaser();
        this.chaser = { ...boat, at: now, pos: boat && this.site.proj.toXY(boat) };
        const dir = this.facing.read(v) ?? null;
        if (v.pos) this.seen = { pos: v.pos, dir: dir ?? this.seen?.dir ?? 0 };
        this.wind.push(v);
        this.addFlown(v, d);
        const danger = this.zone.update(v);
        const wind = this.wind.read(now);
        if (this.demo.phone) Object.assign(v, { speed: v.gs, speedFrom: num(v.gs) ? 'GPS' : null }); // 対気速度は測れない
        this.log.push(now, { ...v, windSpeed: wind?.speed });
        const slow = this.slow.push(v);
        const sink = this.sinking(v, slow);
        this.last = { v, danger, ahead: this.zone.ahead, dir, wind, lean: this.lean.push(v.roll, now), slow, sink, reception: this.reception.read(now) };
      }
      return this.last;
    }

    // 知らせ始める早さを変える。変わったときだけ、判定を最初からやり直す
    setLead(lead) {
      if (lead === this.lead) return;
      this.lead = lead;
      this.zone = new Core.Zone(this.site, lead);
      if (this.last) Object.assign(this.last, { danger: '', ahead: null });
    }

    // 下がり続けているか。発進すると必ず台の高さから下がるので、発進位置のまわりでは知らせない。
    // 遅いときと、速度が分からないときも知らせない。引く操作を誘わないため。
    sinking(v, slow) {
      const sink = this.sink.push(v.alt, v.now);
      const launch = this.home && v.pos && Core.dist(this.home, v.pos) < this.site.venue.zone.exempt;
      return sink && !launch && !slow && num(v.speed) && !v.speedDiffers;
    }

    // 飛んだ道のりに、d [s] の分を足す
    addFlown(v, d) {
      if (!v.pos) {
        this.lostPos = true;
        return;
      }
      const { anchor } = this;
      if (this.lostPos && anchor) {
        const far = Core.dist(anchor.pos, v.pos);
        if (far < 20 * (v.now - anchor.at) + 30) this.flown = anchor.flown + far; // 位置が飛んだときは足さない【仮】
      } else if (num(v.gs) && v.gs > 1) this.flown += v.gs * d; // 1 m/s以下は、止まっているときの揺れとみなす【仮】
      this.lostPos = false;
      if (v.posAt !== anchor?.at) this.anchor = { pos: v.pos, at: v.posAt, flown: this.flown };
    }
  }

  if (node) module.exports = { Session };
  else root.Session = Session;
})(typeof self === 'object' ? self : this);
