// 計測基板の代わりに、このスマホの測位と傾きで画面を動かす。実機で見え方と動きを試すためのもので、飛行には使わない。
//
// 測れるのは、位置、対地速度、進んでいる向き、左右の傾きだけである。対気速度は無いので、対地速度を「GPS」と付けて出す。
// 高度と回転数は、読みやすさを試すための偽の値で、画面にもそう書く。
(function (root) {
  const node = typeof module === 'object' && module.exports;
  const Core = node ? require('./core.js') : root.Core;
  const Frame = node ? require('./frame.js') : root.Frame;
  const { num } = Core;
  const RAD = Math.PI / 180;
  const START = 20; // この誤差 [m] より良くなるまで、場所を決めない【仮】

  // 画面に垂直な向きを除いた、左右の傾き [度]。右が下で正。beta、gammaはDeviceOrientationの角度、
  // angleは画面の回転（縦置きで0）。スマホをどれだけ寝かせて置いても、左右の傾きだけを取り出す。
  function rollOf(beta, gamma, angle = 0) {
    if (!num(beta) || !num(gamma)) return null;
    const x = -Math.cos(beta * RAD) * Math.sin(gamma * RAD); // 真上の向きの、スマホの右向きの成分
    const y = Math.sin(beta * RAD); // 同じく、スマホの上向きの成分
    const side = x * Math.cos(angle * RAD) - y * Math.sin(angle * RAD); // 画面の右向きの成分
    return -Math.asin(Math.max(-1, Math.min(1, side))) / RAD;
  }

  // Demoと同じ口を持つ。fix()とtilt()に測った値を入れると、frames()が計測基板と同じ形で返す。
  class Phone {
    constructor(site, clock = () => Date.now() / 1000) {
      const { venue, proj } = site;
      Object.assign(this, { site, clock, phone: true, t: 0, seq: 0, marks: 0, done: false, speed: 0, before: [], events: {}, pins: [], gain: 1, count: 0, fresh: null, zero: 0, leaning: null, skew: 0, lates: [], acc: null });
      // スマホの測位は1秒に1回くらいで、誤差も大きい。計測基板より長く待ち、粗い値も使う
      this.relax = { stale: { ...venue.stale, position: 4 }, acc: 60 };
      if (venue.base) Object.assign(this, { from: proj.toXY(venue.base), dir: venue.base.dir });
      else {
        const [south, north] = [venue.runway.south, venue.runway.north].map(proj.toXY);
        this.dir = Core.bearing(south, north);
        this.from = Core.move(south, this.dir, 30);
      }
    }

    // 測位の結果。{ lat, lon, acc, gs, track, at }。gsとtrackは無ければnull、atは測った時刻 [s]
    fix(f) {
      if (!num(f.lat) || !num(f.lon) || this.stale(f.at)) return;
      const acc = num(f.acc) ? f.acc : 0;
      this.acc = acc;
      if (!this.local) {
        // 測り始めは誤差が大きく、後から大きく動く。落ち着くまでは、場所も向きも決めない
        if (acc > START) return;
        // 会場の地図の中にいれば、そのままの場所で動かす。外なら、今いる場所を発進位置とみなす
        const { sw, ne } = this.site.venue.all;
        this.real = f.lat > sw.lat && f.lat < ne.lat && f.lon > sw.lon && f.lon < ne.lon;
        this.local = this.real ? this.site.proj : Core.makeProj({ lat: f.lat, lon: f.lon });
        this.raw = this.local.toXY(f);
        this.p = this.real ? this.raw : this.from;
        this.turn = this.real ? 0 : null; // 動き出した向きを、発進の向きに合わせるために回す角度
        this.first = { p: this.raw, acc };
        this.hop = { p: this.raw, acc, at: f.at };
      }
      const raw = this.local.toXY(f);
      const gain = this.real ? 1 : this.gain;
      const { gs, track } = this.motion(f, raw, acc);
      if (this.real) this.p = raw;
      else if (this.turn === null) {
        // 止まっている間と、誤差がはっきり良くなったときは、動き出す点を置き直す
        if ((num(f.gs) && f.gs < 0.7) || acc < this.first.acc * 0.7) this.first = { p: raw, acc };
        const far = Core.dist(this.first.p, raw);
        const sure = far > Math.max(15, this.first.acc + acc);
        this.p = Core.move(this.from, this.dir, num(f.gs) || sure ? far * gain : 0);
        if (sure) this.turn = this.dir - Core.bearing(this.first.p, raw);
      } else this.p = Core.move(this.p, Core.bearing(this.raw, raw) + this.turn, Core.dist(this.raw, raw) * gain);
      this.raw = raw;
      this.count++;
      this.speed = (gs ?? 0) * gain;
      this.fresh = {
        gs: num(gs) ? gs * gain : null,
        track: this.turn === null ? this.dir : num(track) ? Core.norm360(track + this.turn) : null,
        acc: f.acc,
        age: Math.max(0, Math.min(2.5, this.clock() - f.at - this.skew)),
      };
    }

    // 古い測位か。始めた直後に、前に測った位置が届くことがある。
    // 新しい測位が3回続けて古く見えるなら、端末の時計がずれているとみなし、その分を引く
    stale(at) {
      const late = this.clock() - at - this.skew;
      if (late <= 4) {
        this.lates = [];
        return false;
      }
      if (!this.lates.length || at > this.lates.at(-1).at) this.lates.push({ at, late });
      if (this.lates.length < 3) return true;
      this.skew += Math.min(...this.lates.map((k) => k.late));
      this.lates = [];
      return false;
    }

    // 対地速度と、進んでいる向き。届かない端末では、両方の誤差を超えて離れた2点から求める。近い点では、止まっていても動いて見える
    motion(f, raw, acc) {
      const { hop } = this;
      const dt = f.at - hop.at;
      const far = Core.dist(hop.p, raw);
      if (dt >= 3 && far > Math.max(4, hop.acc + acc)) {
        this.guess = { gs: far / dt, track: Core.bearing(hop.p, raw), at: f.at };
        this.hop = { p: raw, acc, at: f.at };
      } else if (dt > 15) this.hop = { p: raw, acc, at: f.at };
      const old = this.guess && f.at - this.guess.at < 15 ? this.guess : {};
      const gs = num(f.gs) ? f.gs : old.gs ?? null;
      return { gs: num(gs) && gs < 0.5 ? 0 : gs, track: num(f.track) ? f.track : old.track ?? null }; // 0.5 m/s未満は、止まっているときの揺れとみなす
    }

    tilt(roll) {
      this.leaning = roll;
    }

    // 今の傾きを水平とする。取付けの傾きを除くため
    level() {
      if (num(this.leaning)) this.zero = this.leaning;
    }

    mark() {
      this.marks++;
    }

    step(dt) {
      this.t += dt;
    }

    chaser() {
      return null;
    }

    frames() {
      const t = Math.round(this.t * 1000);
      const seq = this.seq++;
      const wave = (a, b) => 0.6 * Math.sin(this.t / a) + 0.4 * Math.sin(this.t / b);
      const out = [
        Frame.encodeFlight({ seq, t, alt: 3 + 0.15 * wave(4.1, 1.7), rpm: 92 + 4 * wave(7, 2.3), marks: this.marks }),
        Frame.encodeMotion({ seq, t, roll: num(this.leaning) ? this.leaning - this.zero : null }),
      ];
      if (this.fresh) out.push(Frame.encodePosition({ seq: this.count, fix: 1, ...this.fresh, ...this.site.proj.toLL(this.p) }));
      this.fresh = null; // 同じ測位を、新しい値として送り直さない
      return out;
    }
  }

  // ボタンと、スマホのセンサー。画面のある所だけで使う。
  // changedは、始めたときと終えたときに呼ぶ
  class Trial {
    constructor({ button, level, rate, changed }) {
      Object.assign(this, { button, rate, changed, on: false, demo: null, trouble: '' });
      button.onclick = () => (this.on ? this.stop() : this.start());
      // 合わせた水平は、会場を替えても残す
      level.onclick = () => {
        this.demo?.level();
        this.zero = this.demo?.zero ?? 0;
      };
      this.zero = 0;
      this.level = level;
      this.lean = (e) => {
        const roll = rollOf(e.beta, e.gamma, screen.orientation?.angle ?? 0);
        if (roll !== null) this.leans = true;
        this.roll = roll; // 会場を替えても、次に傾きが変わるまで届かないので、残しておく
        this.demo?.tilt(roll);
      };
      document.addEventListener('visibilitychange', () => this.on && this.awake());
      this.show();
    }

    async start() {
      this.on = true;
      this.trouble = '';
      this.roll = null;
      this.leans = false; // 傾きが1度でも届いたか。傾きが変わらない間は届かないので、途切れたかどうかは分からない
      this.startAt = Date.now();
      this.rate.value = '5'; // 歩く速さ（約1.4 m/s）が、飛ぶ速さ（約7 m/s）になる
      // iPhoneでは、ボタンを押したときに許可を求める決まりがある
      const ask = self.DeviceOrientationEvent?.requestPermission?.().catch(() => '');
      if (!navigator.geolocation) this.trouble = '位置情報が使えない';
      else
        this.watch = navigator.geolocation.watchPosition(
          ({ coords: c, timestamp }) => {
            this.trouble = '';
            this.demo?.fix({ lat: c.latitude, lon: c.longitude, acc: c.accuracy, gs: c.speed, track: c.heading, at: timestamp / 1000 });
          },
          (e) => (this.trouble = e.code === 1 ? '位置情報が許可されていない' : '位置が取れない'),
          { enableHighAccuracy: true, maximumAge: 0 },
        );
      this.show();
      this.changed();
      this.awake();
      await ask;
      addEventListener('deviceorientation', this.lean);
    }

    stop() {
      this.on = false;
      this.demo = null;
      this.rate.value = '1';
      if (this.watch !== undefined) navigator.geolocation.clearWatch(this.watch);
      removeEventListener('deviceorientation', this.lean);
      this.lock?.release().catch(() => {});
      this.show();
      this.changed();
    }

    // 試している間は、画面を消さない
    async awake() {
      if (document.hidden) return;
      this.lock = await navigator.wakeLock?.request('screen').catch(() => null);
    }

    // 場面の代わりに使うデータ。会場を替えたら作り直す
    make(site) {
      this.demo = new Phone(site);
      this.demo.zero = this.zero;
      this.demo.tilt(this.roll);
      return this.demo;
    }

    show() {
      this.button.textContent = this.on ? '偽データに戻す' : 'スマホで試す';
      this.level.hidden = !this.on;
      this.rate.closest('label').firstChild.data = this.on ? '動き' : '速さ';
      document.body.classList.toggle('trial', this.on);
    }

    // 画面を進める時間と、動きの倍率。スマホで試すときは、時間でなく、動いた距離を倍にする
    pace(seconds) {
      const k = Number(this.rate.value);
      if (!this.on) return Math.min(0.5, seconds) * k;
      if (this.demo) this.demo.gain = k;
      return Math.min(10, seconds); // 止まっていた間の古い位置を、新しいとみなさないように、時計を進める
    }

    // 画面に出し続ける札。どこから来た値かと、本物でない値
    get tags() {
      if (!this.on) return ['偽データ', ''];
      const d = this.demo;
      const limit = d?.local ? d.relax.acc : START;
      let from = `GPS${d?.real ? '' : `${this.rate.value === '1' ? '' : ` 動き${this.rate.value}倍`}（場所は見立て）`}`;
      if (this.trouble) from = this.trouble;
      else if (d?.acc > limit) from = `位置の誤差が大きい（約${d.acc < 1000 ? `${Math.round(d.acc)} m` : `${(d.acc / 1000).toFixed(1)} km`}）`;
      else if (!d?.count) from = '位置を待っている';
      return [from, `高度と回転は偽${!this.leans && Date.now() - this.startAt > 3000 ? '・傾きが使えない' : ''}`];
    }
  }

  if (node) module.exports = { Phone, rollOf };
  else Object.assign(root, { Phone, PhoneTrial: Trial });
})(typeof self === 'object' ? self : this);
