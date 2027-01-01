// 画面を組み立てる。判断はcore.jsに任せ、ここでは出すだけにする。
// 今は偽データだけで動く。計測基板につなぐときは、次の3つを替える。
// - source()の中身をBLEの通知に替える。読めないデータも、Store.push(null)で知らせる。
// - 受けた時刻と今の時刻に、performance.now()を使う。loop()の0.5 sの上限は偽データを進めるためのもので、
//   残すと、アプリが止まっていた間の古い値を新しいとみなす。
// - 区間が変わるたびにnav.snapshot()を端末に残し、起動時にnav.restore()で戻す。
(() => {
  const $ = (id) => document.getElementById(id);
  const sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
  const map = new MapView($('canvas'));
  const alarms = new Core.Alarms();
  const bands = { speed: new Core.TileBand(0.2), alt: new Core.TileBand(0.2) };
  const steady = { speed: new Core.Steady(), alt: new Core.Steady(), rpm: new Core.Steady() };
  let site, nav, demo, store;
  let from = null; // 速度をどちらで測ったか
  let now = 0; // 画面の時刻 [s]。早送りでは、この時刻も速く進める。

  const ICON = {
    arrow: 'M0-46 34-4H13V44H-13V-4H-34Z',
    // 右へ回る旋回。左は左右を反転する。
    uturn: 'M-42 46V-8A31 31 0 0 1 20-8V2H42L8 40-26 2H-4V-8A7 7 0 0 0-18-8V46Z',
  };

  // ---- 声 ----
  const voice = {
    on: false,
    key: '',
    rank: 0,
    at: 0,
    // 「中心まで」などを指示につなげると、逆の向きに聞こえるので、一番大きい字だけを読む。
    say(text, real, tone, key = text) {
      // 青から黄、赤へと急ぎ方が上がったときは、同じ言葉でももう一度読む
      const rank = { act: 1, caution: 2, warning: 3 }[tone] || 0;
      const again = rank > this.rank || (tone === 'warning' && real - this.at > 4);
      this.rank = rank;
      if (key === this.key && !again) return;
      this.key = key;
      this.at = real;
      if (!this.on || !text || !self.speechSynthesis) return;
      speechSynthesis.cancel();
      const s = new SpeechSynthesisUtterance(text);
      s.lang = 'ja-JP';
      s.rate = 1.15;
      speechSynthesis.speak(s);
    },
  };

  // ---- 表示 ----
  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };

  function tile(el, value, limits, source, band) {
    if (el.dataset.band !== band) el.dataset.band = band;
    const em = el.querySelector('em');
    const say = { low: '低い', high: '高い', lowish: '低め', highish: '高め' }[band];
    text(em, say || source.unit);
    em.className = say ? '' : 'unit';
    text(el.querySelector('b'), Core.fmtShort(value));
    const small = el.querySelector('small');
    text(small, source.text);
    small.className = source.alert ? 'alt' : '';
    const [a, b] = limits.shown;
    const at = (x) => `${Math.max(0, Math.min(100, ((x - a) / (b - a)) * 100))}%`;
    const ok = el.querySelector('i');
    const lo = limits.min ?? limits.low ?? a;
    const hi = limits.max ?? limits.high ?? b;
    ok.style.left = at(lo);
    ok.style.width = `${((hi - lo) / (b - a)) * 100}%`;
    if (value !== null) el.querySelector('u').style.left = at(value);
  }

  function render(v, out, alarm, real) {
    const p = Core.panel(v, out, alarm);
    const panel = $('panel');
    panel.dataset.tone = p.tone;
    panel.classList.toggle('plain', !p.icon);
    text($('word'), p.word);
    text($('sub'), p.sub || '');
    $('way').style.display = p.way && !p.sub ? '' : 'none';
    if (p.way) {
      const [n, unit] = Core.fmtDist(p.way.dist, p.way.step);
      text($('wayname'), `${p.way.name}まで`);
      text($('waynum'), n);
      text($('wayunit'), unit);
    }
    if (p.icon) {
      const a = $('arrow');
      a.setAttribute('d', ICON[p.icon]);
      a.setAttribute('transform', p.icon === 'uturn' ? `scale(${p.dir < 0 ? -1 : 1} 1)` : `rotate(${p.angle || 0})`);
    }
    const tone = { act: 'var(--act)', caution: 'var(--ink)', warning: 'var(--warning)' }[p.tone] || 'var(--act)';
    $('map').style.setProperty('--tone', tone);
    $('left').classList.toggle('on', p.dir === -1);
    $('right').classList.toggle('on', p.dir === 1);
    text($('next'), p.next && out.kind !== 'turn' && !p.sub ? `次 ${Core.word(p.next, true)}` : '');

    const t = v.now;
    const c = site.venue;
    if (v.speedFrom !== from) steady.speed.push(null, t); // ピトー管と風車の値を、1つの平均に混ぜない
    from = v.speedFrom;
    const speed = steady.speed.push(v.speed, t);
    const alt = steady.alt.push(v.alt, t);
    const w = out.watch;
    const on = (id) => alarm.active.includes(id);
    const see = w.speed || w.speedTile;
    tile($('speed'), speed, c.speed, { unit: 'm/s', text: v.speedDiffers ? '風車と差' : v.speedFrom || '', alert: v.speedDiffers || v.speedFrom === '風車' }, bands.speed.update(speed, c.speed, { low: see, high: see }, { low: on('speedLow') }));
    tile($('alt'), alt, c.alt, { unit: 'm', text: '', alert: false }, bands.alt.update(alt, c.alt, { low: w.altLow, high: w.altHigh }, { low: on('altLow'), high: on('altHigh') }));
    const rpm = steady.rpm.push(v.rpm, t);
    text($('rpm').querySelector('b'), rpm === null ? '—' : String(Math.round(rpm)));
    const rec = $('rec');
    text(rec, !v.link ? v.silence === Infinity ? (v.unreadable ? '形式が違う' : '受信待ち') : `途切れ ${Math.floor(Math.min(999, v.silence))} s` : v.recording ? '記録中' : '記録なし');
    rec.classList.toggle('bad', !v.link || !v.recording);
    if (!holding) text($('mark'), v.marks ? `印 ${v.marks}` : '印');

    const u = panel.getBoundingClientRect().height / 46;
    map.run = nav.run;
    map.draw(v, out, nav.line(), u);

    // 旋回の予告だけは、早く曲がり始めないように、距離を先に言う。白の「直進」も読む（曲がるのをやめる合図になる）。
    const ahead = p.tone === 'quiet' && p.next && p.way.dist > 100;
    if (ahead) voice.say(`${Math.round(p.way.dist / 100) * 100}メートル先、${Core.word(p.next, true)}`, real, p.tone, 'ahead');
    else if (!(p.tone === 'quiet' && p.next)) voice.say(p.word.replace(' ', ''), real, p.tone);
  }

  // ---- データの受け取り ----
  function source(dt) {
    for (let left = dt; left > 1e-6; left -= 0.1) {
      const step = Math.min(0.1, left);
      demo.step(step);
      now += step;
      for (const f of demo.frames()) store.push(Frame.decode(f), now);
      tick();
    }
  }

  let last = null;
  function tick() {
    const v = store.read(now);
    const out = nav.update(v);
    last = { v, out, alarm: alarms.update(v, out, site.venue) };
  }

  // ---- 操作 ----
  const fillSelect = (el, list) => el.replaceChildren(...list.map((x) => new Option(x.name, x.key)));

  function restart() {
    demo.set($('scene').value);
    store = new Core.Store(site);
    nav.reset();
    alarms.reset();
    for (const s of Object.values(steady)) s.push(null, now);
    // 場面の途中から始めるので、区間と飛行中かどうかを偽データに合わせる
    if (demo.nav.leg !== undefined) nav.leg = demo.nav.leg;
    nav.flying = demo.nav.flying;
    nav.since = nav.flying ? now - 60 : null;
    map.scale = null;
    voice.key = '';
    last = null;
    source(0.1);
  }

  function setChoice() {
    nav.setChoice($('choice').value);
    demo.setChoice($('choice').value);
    restart();
  }

  function setVenue() {
    site = sites[$('venue').value];
    const c = site.venue;
    fillSelect($('choice'), c.choices);
    fillSelect($('scene'), scenesOf(c.type));
    nav = Core.makeNav(site);
    demo = new Demo(site);
    map.setSite(site, Field);
    text($('provisional'), c.provisional);
    text($('credit'), Lake.credit);
    restart();
  }

  fillSelect($('venue'), Object.values(Venues));
  $('venue').onchange = setVenue;
  $('choice').onchange = setChoice;
  $('scene').onchange = restart;
  $('again').onclick = restart;
  $('sound').onclick = () => {
    voice.on = !voice.on;
    voice.key = '';
    text($('sound'), voice.on ? '声 入' : '声 切');
    $('sound').setAttribute('aria-pressed', voice.on);
    if (!voice.on && self.speechSynthesis) speechSynthesis.cancel();
  };
  $('only').onclick = () => {
    document.body.classList.add('only');
    document.documentElement.requestFullscreen?.().catch(() => {});
  };
  $('stage').ondblclick = () => {
    document.body.classList.remove('only');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  };

  // 印は長押しで付ける。触れただけでは付かない。
  let holding = 0;
  const release = () => {
    clearTimeout(holding);
    holding = 0;
    $('mark').classList.remove('hold');
  };
  $('mark').onpointerdown = (e) => {
    if (!e.isPrimary) return;
    release();
    $('mark').classList.add('hold');
    holding = setTimeout(() => {
      demo.mark();
      release();
    }, 600);
  };
  for (const e of ['pointerup', 'pointerleave', 'pointercancel']) $('mark').addEventListener(e, release);

  // ---- 繰り返し ----
  let prev = null;
  let acc = 0;
  function loop(ms) {
    requestAnimationFrame(loop);
    const dt = prev === null ? 0 : Math.min(0.5, (ms - prev) / 1000);
    prev = ms;
    acc += dt;
    if (acc < 0.1) return; // 描くのは1秒に10回まで。スマホを熱くしないため。
    source(Math.min(acc, 0.5) * Number($('rate').value));
    acc = 0;
    if (last) render(last.v, last.out, last.alarm, ms / 1000);
    // 着いて10秒たったら、最初から繰り返す
    if (nav.arrived) ended ??= now;
    else ended = null;
    if (ended !== null && now - ended > 10) restart();
  }
  let ended = null;

  // 画面の試験と撮影で使う
  self.pilot = {
    set(venue, choice, scene, seconds) {
      $('venue').value = venue;
      setVenue();
      $('choice').value = choice;
      setChoice();
      $('scene').value = scene;
      restart();
      source(seconds);
      // 数字の平均が、撮る時点の値になるようにする
      render(last.v, last.out, last.alarm, 0);
      for (let i = 0; i < 40; i++) map.draw(last.v, last.out, nav.line(), $('panel').getBoundingClientRect().height / 46);
      return { word: $('word').textContent, tone: $('panel').dataset.tone, sub: $('sub').textContent };
    },
    stop() {
      source = () => {};
      last = null;
    },
  };

  setVenue();
  requestAnimationFrame(loop);
})();
