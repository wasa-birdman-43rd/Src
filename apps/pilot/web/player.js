// 会場と場面を選び、時刻を進める。パイロット用と追走用で共通。何をどう描くかは、それぞれの画面のファイルで決める。
(function (root) {
  const $ = (id) => document.getElementById(id);
  // 変わったときだけ書く
  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };
  const fillSelect = (el, list) => el.replaceChildren(...list.map((x) => new Option(x.name, x.key)));

  // 画面に出す数を、項目ごとにならす
  class Averages {
    constructor(names) {
      this.items = Object.fromEntries(names.map((name) => [name, new Core.Steady()]));
      this.speedFrom = null; // 対気速度をどちらで測ったか
    }

    push(name, x, now) {
      return this.items[name].push(x, now);
    }

    pushSpeed(v) {
      if (v.speedFrom !== this.speedFrom) this.items.speed.clear(); // ピトー管と風車の値を、1つの平均に混ぜない
      this.speedFrom = v.speedFrom;
      return this.push('speed', v.speed, v.now);
    }

    clear() {
      for (const item of Object.values(this.items)) item.clear();
    }
  }

  class Player {
    // averagesは、ならす項目の名前。renderは、今の値を描く関数。ほかの関数は、要るものだけを渡す。
    // onVenue(site)は会場を替えた後、onScene()は場面を始めた後、onTick(ms)は時刻を進めて描いた後に呼ぶ。
    // onMessage(data)は想定フライトのページから届いたとき、onFollow()はその時刻まで進めて描いた後に呼ぶ。
    constructor({ map, averages, render, onVenue, onScene, onTick, onMessage, onFollow }) {
      Object.assign(this, { map, render, onVenue, onScene, onTick, onMessage, onFollow });
      this.averages = new Averages(averages);
      this.sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
      this.trial = new PhoneTrial({ button: $('phone'), level: $('level'), rate: $('rate'), changed: () => this.restart() });
      this.session = null;
      // 想定フライトのページ（flight.html）の枠の中では、そこから届く時刻に合わせて動く。自分では進めない
      this.remote = location.hash === '#flight' && parent !== self;
      this.before = null; // 前に呼ばれた時刻 [ms]
      this.waiting = 0; // まだ進めていない時間 [s]
      this.endedAt = null; // 場面が終わって止まった時刻 [ms]
      fillSelect($('venue'), Object.values(Venues));
      $('venue').onchange = () => this.setVenue();
      $('scene').onchange = () => this.restart();
    }

    get site() {
      return this.sites[$('venue').value];
    }

    setVenue() {
      const { site } = this;
      const scenes = scenesOf(site.venue.type);
      fillSelect($('scene'), [...(site.venue.type === 'lake' ? missions : []), ...scenes]);
      $('scene').value = scenes[0].key;
      this.session = new Session(site, $('scene').value);
      this.map.setSite(site, Field);
      text($('provisional'), site.venue.provisional);
      this.averages.clear(); // 前の会場の値と混ぜない
      this.onVenue?.(site);
      if (this.trial.on) this.restart();
    }

    restart() {
      this.averages.clear();
      this.session.restart(this.trial.on ? this.trial.make(this.session.site) : $('scene').value);
      $('scene').disabled = this.trial.on;
      this.onScene?.();
    }

    // 動かし始める
    run() {
      if (this.remote) this.listen();
      else requestAnimationFrame((ms) => this.loop(ms));
    }

    loop(ms) {
      requestAnimationFrame((next) => this.loop(next));
      const real = Date.now(); // 画面が消えている間も進む時計
      if (this.before !== null) this.waiting += Math.max(0, real - this.before) / 1000;
      this.before = real;
      if (this.waiting < 0.1) return; // 描くのは1秒に10回まで。スマホを熱くしないため。
      this.session.step(this.trial.pace(this.waiting));
      this.waiting = 0;
      this.render();
      this.onTick?.(ms);
      // 止まって10秒たったら、場面の最初から繰り返す
      const { demo } = this.session;
      if (demo.done && demo.speed < 0.5) this.endedAt ??= ms;
      else this.endedAt = null;
      if (this.endedAt !== null && ms - this.endedAt > 10000) this.restart();
    }

    listen() {
      document.body.classList.add('remote');
      $('scene').value = 'plan';
      this.restart();
      this.render();
      addEventListener('message', ({ source, data }) => {
        if (source !== parent || !Number.isFinite(data?.flight)) return;
        this.onMessage?.(data);
        this.follow(data.flight);
      });
      addEventListener('resize', () => this.render());
      parent.postMessage('flight-ready', '*');
    }

    // 飛行の時刻tまで進める。戻るときは、最初からやり直す
    follow(t) {
      if (t < this.session.demo.t - 0.05) this.restart();
      const ahead = t - this.session.demo.t;
      if (ahead > 1) this.averages.clear(); // 飛ぶ前の値を、平均に混ぜない
      if (ahead > 0.05) this.session.step(ahead);
      this.render();
      this.onFollow?.();
    }

    // 受信と記録の欄と、どこから来た値かの札
    showState(v) {
      const { trial } = this;
      const silent = v.silence === Infinity ? Player.neverWord(v) : `途切れ ${Player.silence(v)} s`;
      text($('rec'), !v.link ? silent : trial.on ? '試験中' : v.recording ? '記録中' : '記録なし');
      $('rec').classList.toggle('bad', !v.link || !(v.recording || trial.on));
      text($('source'), trial.source());
      text($('fake'), trial.fake());
    }

    // 一度も受けていないときの言葉
    static neverWord(v) {
      return v.unreadable ? '形式が違う' : '受信待ち';
    }

    // 途切れている時間 [s]。欄に収まるように、999で止める
    static silence(v) {
      return Math.floor(Math.min(999, v.silence));
    }

    // 地図へ渡す値のうち、2つの画面で同じもの
    mapValues() {
      const { session } = this;
      const { v, danger, dir, wind } = session.last;
      return { now: v.now, pos: v.pos, dir, last: session.seen, inside: danger === 'inside', wind, pins: session.demo.pins, u: this.unit };
    }

    // 文字の大きさの単位 [px]。画面の幅と高さから、style.cssが決める
    get unit() {
      return parseFloat(getComputedStyle($('unit')).width) / 10;
    }

    // ---- 画面の試験と撮影で使う ----

    jump(venue, scene, seconds) {
      $('venue').value = venue;
      this.setVenue();
      $('scene').value = scene;
      this.restart();
      this.session.step(seconds);
    }

    step(seconds) {
      this.session.step(seconds);
      this.render();
      const { t, events } = this.session.demo;
      return { t, events };
    }
  }

  Object.assign(root, { Player, $, text });
})(self);
