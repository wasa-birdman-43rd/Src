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
  const START_ACC = 20; // この誤差 [m] より良くなるまで、場所を決めない【仮】

  // 画面に垂直な向きを除いた、左右の傾き [度]。右が下で正。beta、gammaはDeviceOrientationの角度、
  // angleは画面の回転（縦置きで0）。スマホをどれだけ寝かせて置いても、左右の傾きだけを取り出す。
  function rollOf(beta, gamma, angle = 0) {
    if (!num(beta) || !num(gamma)) return null;
    const x = -Math.cos(beta * RAD) * Math.sin(gamma * RAD); // 真上の向きの、スマホの右向きの成分
    const y = Math.sin(beta * RAD); // 同じく、スマホの上向きの成分
    const side = x * Math.cos(angle * RAD) - y * Math.sin(angle * RAD); // 画面の右向きの成分
    return -Math.asin(Math.max(-1, Math.min(1, side))) / RAD;
  }

  // 場面の代わりにSessionへ渡す。Sessionと画面から呼ぶ関数と値は、Demo（demo.js）と同じ。
  // fix()とtilt()に測った値を入れると、frames()が計測基板と同じ形で返す。
  class Phone {
    constructor(site, clock = () => Date.now() / 1000) {
      const { venue } = site;
      Object.assign(this, { site, clock, phone: true, t: 0, seq: 0, marks: 0, done: false, before: [] });
      // スマホの測位は1秒に1回くらいで、誤差も大きい。計測基板より長く待ち、粗い値も使う
      this.relax = { stale: { ...venue.stale, position: 4 }, acc: 60 };
      // 測位
      this.count = 0; // 使った測位の数
      this.acc = null; // 最後の誤差 [m]
      this.fresh = null; // まだ送っていない値
      this.skew = 0; // 端末の時計のずれ [s]
      this.lates = []; // 続けて古く見えた測位
      // 場所の見立て。今いる場所を発進位置とみなし、歩き出した向きを発進の向きに合わせる
      this.start = site.start;
      this.gain = 1; // 動きの倍率
      this.real = false; // 会場の中にいて、そのままの場所で動かすか
      this.local = null; // 測った緯度と経度を、位置 [m] に直すもの。場所を決めるまでnull
      this.p = null; // 画面に出す位置
      this.prev = null; // 前に測った位置
      this.rest = null; // 動き出す前の点と、その誤差
      this.shift = null; // 測った向きを、画面の向きに直す角度。歩き出すまでnull
      this.speedFrom = null; // 速度を求める元の点
      this.guess = null; // 2点から求めた速度と向き
      // 傾き
      this.leaning = null;
      this.zero = 0; // 水平とみなす傾き
    }

    // 測位の結果。{ lat, lon, acc, gs, track, at }。gsとtrackは無ければnull、atは測った時刻 [s]
    fix(f) {
      if (!num(f.lat) || !num(f.lon) || this.tooOld(f.at)) return;
      const acc = (this.acc = num(f.acc) ? f.acc : 0);
      if (!this.local && !this.settle(f, acc)) return;
      const here = this.local.toXY(f);
      const gain = this.real ? 1 : this.gain;
      const { gs, track } = this.motion(f, here, acc);
      if (this.real) this.p = here;
      else if (this.shift === null) this.depart(f, here, acc, gain);
      else this.p = Core.move(this.p, Core.bearing(this.prev, here) + this.shift, Core.dist(this.prev, here) * gain);
      this.prev = here;
      this.count++;
      this.fresh = {
        gs: num(gs) ? gs * gain : null,
        track: this.shift === null ? this.start.dir : num(track) ? Core.norm360(track + this.shift) : null,
        acc: f.acc,
        age: Math.max(0, Math.min(2.5, this.clock() - f.at - this.skew)),
      };
    }

    // 場所を決める。測り始めは誤差が大きく、後から大きく動くので、落ち着くまでは決めずにfalseを返す
    settle(f, acc) {
      if (acc > START_ACC) return false;
      // 会場の地図の中にいれば、そのままの場所で動かす。外なら、今いる場所を発進位置とみなす
      const { sw, ne } = this.site.venue.all;
      this.real = f.lat > sw.lat && f.lat < ne.lat && f.lon > sw.lon && f.lon < ne.lon;
      this.local = this.real ? this.site.proj : Core.makeProj({ lat: f.lat, lon: f.lon });
      const here = this.local.toXY(f);
      this.prev = here;
      this.p = this.real ? here : this.start.at;
      this.shift = this.real ? 0 : null;
      this.rest = { p: here, acc };
      this.speedFrom = { p: here, acc, at: f.at };
      return true;
    }

    // 歩き出すまでの動き。誤差を超えて離れたら、その向きを発進の向きに合わせる
    depart(f, here, acc, gain) {
      // 止まっている間と、誤差がはっきり良くなったときは、動き出す点を置き直す
      if ((num(f.gs) && f.gs < 0.7) || acc < this.rest.acc * 0.7) this.rest = { p: here, acc };
      const far = Core.dist(this.rest.p, here);
      const sure = far > Math.max(15, this.rest.acc + acc);
      this.p = Core.move(this.start.at, this.start.dir, num(f.gs) || sure ? far * gain : 0);
      if (sure) this.shift = this.start.dir - Core.bearing(this.rest.p, here);
    }

    // 古い測位か。始めた直後に、前に測った位置が届くことがある。
    // 新しい測位が3回続けて古く見えるなら、端末の時計がずれているとみなし、その分をskewに足して使う
    tooOld(at) {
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
    motion(f, here, acc) {
      const from = this.speedFrom;
      const dt = f.at - from.at;
      const far = Core.dist(from.p, here);
      const moved = dt >= 3 && far > Math.max(4, from.acc + acc);
      if (moved) this.guess = { gs: far / dt, track: Core.bearing(from.p, here), at: f.at };
      if (moved || dt > 15) this.speedFrom = { p: here, acc, at: f.at };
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
  class PhoneTrial {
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
      this.onTilt = (e) => {
        const roll = rollOf(e.beta, e.gamma, screen.orientation?.angle ?? 0);
        if (roll !== null) this.tilted = true;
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
      this.tilted = false; // 傾きが1度でも届いたか。傾きが変わらない間は届かないので、途切れたかどうかは分からない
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
      addEventListener('deviceorientation', this.onTilt);
    }

    stop() {
      this.on = false;
      this.demo = null;
      this.rate.value = '1';
      if (this.watch !== undefined) navigator.geolocation.clearWatch(this.watch);
      removeEventListener('deviceorientation', this.onTilt);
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

    // 画面に出し続ける札。どこから来た値か
    source() {
      if (!this.on) return '偽データ';
      if (this.trouble) return this.trouble;
      const d = this.demo;
      if (d?.acc > (d?.local ? d.relax.acc : START_ACC)) return `位置の誤差が大きい（約${d.acc < 1000 ? `${Math.round(d.acc)} m` : `${(d.acc / 1000).toFixed(1)} km`}）`;
      if (!d?.count) return '位置を待っている';
      if (d.real) return 'GPS';
      const times = this.rate.value === '1' ? '' : ` 動き${this.rate.value}倍`;
      return `GPS${times}（場所は見立て）`;
    }

    // 画面に出し続ける札。本物でない値
    fake() {
      if (!this.on) return '';
      const noTilt = !this.tilted && Date.now() - this.startAt > 3000;
      return `高度と回転は偽${noTilt ? '・傾きが使えない' : ''}`;
    }
  }

  if (node) module.exports = { Phone, rollOf };
  else Object.assign(root, { Phone, PhoneTrial });
})(typeof self === 'object' ? self : this);
