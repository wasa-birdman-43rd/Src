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
      Object.assign(this, { site, clock, phone: true, t: 0, seq: 0, marks: 0, done: false, speed: 0, before: [], events: {}, pins: [], gain: 1, count: 0, fresh: null, zero: 0, leaning: null });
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
      if (!num(f.lat) || !num(f.lon)) return;
      if (!this.local) {
        // 会場の地図の中にいれば、そのままの場所で動かす。外なら、今いる場所を発進位置とみなす
        const { sw, ne } = this.site.venue.all;
        this.real = f.lat > sw.lat && f.lat < ne.lat && f.lon > sw.lon && f.lon < ne.lon;
        this.local = this.real ? this.site.proj : Core.makeProj({ lat: f.lat, lon: f.lon });
        this.first = this.raw = this.heel = this.local.toXY(f);
        this.p = this.real ? this.raw : this.from;
        this.turn = this.real ? 0 : null; // 動き出した向きを、発進の向きに合わせるために回す角度
      }
      const raw = this.local.toXY(f);
      const step = Core.dist(this.raw, raw);
      const dt = num(this.at) ? f.at - this.at : 0;
      const gain = this.real ? 1 : this.gain;
      if (this.real) this.p = raw;
      else if (this.turn === null) {
        const far = Core.dist(this.first, raw);
        this.p = Core.move(this.from, this.dir, far * gain);
        if (far > Math.max(15, num(f.acc) ? f.acc : 0)) this.turn = this.dir - Core.bearing(this.first, raw);
      } else this.p = Core.move(this.p, Core.bearing(this.raw, raw) + this.turn, step * gain);
      const gs = num(f.gs) ? f.gs : dt > 0 ? step / dt : null;
      // 進んでいる向きが届かない端末では、4 m以上離れた点からの向きを使う。近い点では、誤差で向きが回る
      if (Core.dist(this.heel, raw) > 4) {
        this.way = Core.bearing(this.heel, raw);
        this.heel = raw;
      }
      const track = num(f.track) ? f.track : this.way ?? null;
      this.raw = raw;
      this.at = f.at;
      this.count++;
      this.speed = (gs ?? 0) * gain;
      this.fresh = {
        gs: num(gs) ? gs * gain : null,
        track: this.turn === null ? this.dir : num(track) ? Core.norm360(track + this.turn) : null,
        acc: f.acc,
        age: Math.max(0, Math.min(2.5, this.clock() - f.at)),
      };
    }

    tilt(roll) {
      this.leaning = roll;
    }

    // 今の傾きを水平とする。取付けの傾きを除くため
    level() {
      this.zero = this.leaning ?? 0;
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
        Frame.encodeFlight({ seq, t, alt: 3 + 0.5 * wave(4.1, 1.7), rpm: 92 + 4 * wave(7, 2.3), marks: this.marks }),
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
      level.onclick = () => this.demo?.level();
      this.level = level;
      this.lean = (e) => this.demo?.tilt(rollOf(e.beta, e.gamma, screen.orientation?.angle ?? 0));
      document.addEventListener('visibilitychange', () => this.on && this.awake());
      this.show();
    }

    async start() {
      this.on = true;
      this.trouble = '';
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

    // 画面に出し続ける札
    get tag() {
      if (!this.on) return '偽データ';
      if (this.trouble) return this.trouble;
      if (!this.demo?.count) return '位置を待っている';
      return `GPS${this.demo.real ? '' : '（場所は見立て）'}・高度と回転は偽`;
    }
  }

  if (node) module.exports = { Phone, rollOf };
  else Object.assign(root, { Phone, PhoneTrial: Trial });
})(typeof self === 'object' ? self : this);
