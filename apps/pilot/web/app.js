// パイロットの画面を組み立てる。値はsession.js、判断はcore.jsに任せ、ここでは出すだけにする。
(() => {
  const $ = (id) => document.getElementById(id);
  const sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
  const map = new MapView($('canvas'));
  const steady = { speed: new Core.Steady(), alt: new Core.Steady(), rpm: new Core.Steady() };
  let session;
  let from = null; // 速度をどちらで測ったか

  // ---- 設定 ----
  const KEY = 'pilot-look';
  const load = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY));
    } catch {
      return null; // 読めなければ、最初の案で始める
    }
  };
  let look = Looks.clean(load());

  function setLook(next) {
    look = next;
    try {
      localStorage.setItem(KEY, JSON.stringify(look));
    } catch {
      // 残せなくても、いまの画面には効く
    }
    const stage = $('stage');
    for (const k of ['layout', 'color', 'alt', 'rpm', 'lean']) stage.dataset[k] = look[k];
    const plan = Looks.planFor(look);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === plan);
    $('about').textContent = plan ? Looks.PLANS.find((p) => p.key === plan).about : '設定を変えた画面';
    for (const { key, off } of Looks.SETTINGS) {
      for (const i of $(`set-${key}`).querySelectorAll('input')) {
        i.disabled = !!off && off(look);
        i.checked = i.value === Looks.shown(look)[key];
      }
    }
    if (session) render();
  }

  function buildSettings() {
    $('plans').replaceChildren(
      ...Looks.PLANS.map((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.value = p.key;
        b.textContent = `案${p.key} ${p.name}`;
        b.onclick = () => setLook({ ...Looks.planOf(p.key), warn: look.warn, voice: look.voice });
        return b;
      }),
    );
    $('list').replaceChildren(
      ...Looks.SETTINGS.map(({ key, name, list }) => {
        const box = document.createElement('div');
        box.id = `set-${key}`;
        box.setAttribute('role', 'radiogroup');
        box.setAttribute('aria-label', name);
        const title = document.createElement('span');
        title.textContent = name;
        box.append(
          title,
          ...list.map(([value, text]) => {
            const l = document.createElement('label');
            const i = document.createElement('input');
            i.type = 'radio';
            i.name = key;
            i.value = value;
            i.onchange = () => setLook({ ...look, [key]: value });
            l.append(i, text);
            return l;
          }),
        );
        return box;
      }),
    );
  }

  // ---- 声 ----
  let said = -Infinity;
  let spoken = '';
  function speak(say, real) {
    const word = say && say.tone !== 'none' && look.voice === '1' ? say.voice || say.word : '';
    if (word !== spoken) said = -Infinity; // 言葉が変わったら、すぐに読む
    spoken = word;
    if (!word || !self.speechSynthesis || real - said < 6) return;
    said = real;
    const s = new SpeechSynthesisUtterance(word);
    s.lang = 'ja-JP';
    speechSynthesis.cancel();
    speechSynthesis.speak(s);
  }

  // ---- 表示 ----
  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };

  function render() {
    const { v, at, ahead, dir, wind, lean } = session.last;
    const t = v.now;
    const say = (session.last.say = Core.notice(v, at, look.warn === 'early', ahead));
    const stage = $('stage');
    stage.dataset.notice = say ? say.tone : '';
    text($('notice'), say ? say.word : '');

    if (v.speedFrom !== from) steady.speed.push(null, t); // ピトー管と風車の値を、1つの平均に混ぜない
    from = v.speedFrom;
    text($('speed').querySelector('b'), Core.fmtShort(steady.speed.push(v.speed, t)));
    text($('alt').querySelector('b'), Core.fmtShort(steady.alt.push(v.alt, t)));
    const small = $('speed').querySelector('small');
    text(small, v.speedDiffers ? '風車と差' : v.speedFrom || '');
    small.className = v.speedDiffers || v.speedFrom === '風車' ? 'odd' : '';
    const rpm = steady.rpm.push(v.rpm, t);
    text($('rpm').querySelector('b'), rpm === null ? '—' : String(Math.round(rpm)));
    const rec = $('rec');
    text(rec, !v.link ? (v.silence === Infinity ? (v.unreadable ? '形式が違う' : '受信待ち') : `途切れ ${Math.floor(Math.min(999, v.silence))} s`) : v.recording ? '記録中' : '記録なし');
    rec.classList.toggle('bad', !v.link || !v.recording);
    if (!holding) text($('mark'), v.marks ? `印 ${v.marks}` : '印');

    const u = parseFloat(getComputedStyle($('unit')).width) / 10;
    const span = look.trail === 'all' ? Infinity : Number(look.trail);
    map.draw({ now: t, pos: v.pos, dir, last: session.seen, parts: session.trail.recent(t, span), inside: at === 'inside', wind, pins: session.demo.pins, ahead: look.warn === 'early' ? ahead : null, look, u });
    showLean(lean);
  }

  // 傾き。分からないときは、バーを灰色にする。水平と見分けるため。
  function showLean(k) {
    for (const [id, side] of [['leanL', -1], ['leanR', 1]]) {
      const el = $(id);
      const x = k ? k.right * side : 0; // 正なら、その側が下がっている
      el.dataset.level = k ? k.level : 'none';
      const bar = el.querySelector('i').style;
      bar.top = `${50 + Math.min(0, x) * 50}%`;
      bar.height = `${Math.abs(x) * 50}%`;
    }
  }

  function restart() {
    for (const k of Object.values(steady)) k.push(null, session.now);
    session.restart($('scene').value);
  }

  const fillSelect = (el, list) => el.replaceChildren(...list.map((x) => new Option(x.name, x.key)));

  function setVenue() {
    const site = sites[$('venue').value];
    fillSelect($('scene'), [...(site.venue.type === 'lake' ? missions : []), ...scenesOf(site.venue.type)]);
    $('scene').value = scenesOf(site.venue.type)[0].key;
    session = new Session(site, $('scene').value);
    map.setSite(site, Field);
    text($('provisional'), site.venue.provisional);
    for (const k of Object.values(steady)) k.push(null, session.now); // 前の会場の値と混ぜない
    text($('credit'), Lake.credit);
  }

  // ---- 操作 ----
  $('venue').onchange = setVenue;
  $('scene').onchange = restart;
  $('open').onclick = () => $('settings').showModal();
  // 外側を押したら閉じる。onclickがfalseを返すと中の操作まで取り消されるので、値を返さない。
  $('settings').onclick = (e) => {
    if (e.target === $('settings')) $('settings').close();
  };
  $('wipe').onclick = () => session.trail.clear();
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
      session.demo.mark();
      release();
    }, 600);
  };
  for (const e of ['pointerup', 'pointerleave', 'pointercancel']) $('mark').addEventListener(e, release);

  // ---- 繰り返し ----
  let prev = null;
  let acc = 0;
  let ended = null;
  function loop(ms) {
    requestAnimationFrame(loop);
    const dt = prev === null ? 0 : Math.min(0.5, (ms - prev) / 1000);
    prev = ms;
    acc += dt;
    if (acc < 0.1) return; // 描くのは1秒に10回まで。スマホを熱くしないため。
    session.step(Math.min(acc, 0.5) * Number($('rate').value));
    acc = 0;
    render();
    speak(session.last.say, ms / 1000);
    // 止まって10秒たったら、場面の最初から繰り返す
    if (session.demo.done && session.demo.speed < 0.5) ended ??= ms;
    else ended = null;
    if (ended !== null && ms - ended > 10000) restart();
  }

  // 想定フライトのページ（flight.html）の枠の中では、そこから届く時刻に合わせて動く。自分では進めない。
  const remote = location.hash === '#flight' && parent !== self;
  function follow(t) {
    if (t < session.demo.t - 0.05) restart();
    const d = t - session.demo.t;
    if (d > 1) for (const k of Object.values(steady)) k.push(null, session.now); // 飛ぶ前の値を、平均に混ぜない
    if (d > 0.05) session.step(d);
    render();
  }
  function listen() {
    document.body.classList.add('remote');
    $('scene').value = 'plan';
    restart();
    render();
    addEventListener('message', ({ source, data }) => {
      if (source !== parent || !Number.isFinite(data?.flight)) return;
      follow(data.flight);
    });
    addEventListener('resize', render);
    parent.postMessage('flight-ready', '*');
  }

  // 画面の試験と撮影で使う
  self.pilot = {
    step(seconds) {
      session.step(seconds);
      render();
      return { t: session.demo.t, events: session.demo.events };
    },
    set(venue, scene, seconds, plan, more) {
      $('venue').value = venue;
      setVenue();
      $('scene').value = scene;
      restart();
      session.step(seconds);
      setLook({ ...Looks.planOf(plan), ...more });
      return { notice: $('notice').textContent, tone: $('stage').dataset.notice, speed: $('speed').querySelector('b').textContent };
    },
  };

  fillSelect($('venue'), Object.values(Venues));
  buildSettings();
  setVenue();
  setLook(look);
  if (remote) listen();
  else requestAnimationFrame(loop);
})();
