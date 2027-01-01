// パイロットの画面を組み立てる。値はsession.js、判断はcore.jsに任せ、ここでは出すだけにする。
(() => {
  const $ = (id) => document.getElementById(id);
  const sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
  const map = new MapView($('canvas'));
  const steady = { speed: new Core.Steady(), alt: new Core.Steady(), rpm: new Core.Steady() };
  const trial = new PhoneTrial({ button: $('phone'), level: $('level'), rate: $('rate'), changed: () => restart() });
  let session;
  let from = null; // 速度をどちらで測ったか

  // ---- 設定 ----
  const KEY = 'pilot-look-2'; // 初めに出す案を変えたときは、番号を進める。前の版で残った設定に隠れないように
  const lead = () => (look.warn === 'ahead' ? sites[$('venue').value].venue.zone?.early : undefined);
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
    session?.setLead(lead());
    const plan = Looks.planFor(look);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === plan);
    $('about').textContent = plan ? Looks.PLANS.find((p) => p.key === plan).about : '設定を変えた画面';
    for (const { key, off } of Looks.SETTINGS) {
      for (const i of $(`set-${key}`).querySelectorAll('input')) {
        i.disabled = (!!off && off(look)) || (key === 'voice' && !canSpeak);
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
        b.onclick = () => setLook({ ...Looks.planOf(p.key), slow: look.slow, voice: look.voice });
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
            i.onchange = () => {
              setLook({ ...look, [key]: value });
              if (key === 'voice' && value === '1') utter('声を出します'); // 鳴るかを、その場で確かめる
            };
            l.append(i, text);
            return l;
          }),
        );
        return box;
      }),
    );
  }

  // ---- 声 ----
  // Androidのアプリの中では、ブラウザの読み上げが使えないので、端末の読み上げを呼ぶ
  const native = self.Capacitor?.isNativePlatform?.() && self.Capacitor.nativePromise;
  const canSpeak = !!(native || self.speechSynthesis);
  // 同じ知らせは1回だけ読む。「区域まで」は、残りが20 sになったときに、もう1回読む。
  // くり返すと、本物の知らせまで聞き流すもとになり、ボートの声とも重なる。
  const heard = {};
  function speak(say, real) {
    if (!say || say.tone === 'none' || look.voice !== '1' || !canSpeak) return;
    const stages = [say.tone];
    if (say.tone === 'toward' && session.last.ahead.sec <= 20) stages.push('toward20');
    const fresh = stages.filter((k) => !(real - heard[k] < 10)).length; // 10 s消えていたら、新しい知らせとみなす
    for (const k of stages) heard[k] = real;
    if (fresh) utter(say.voice || say.word, () => setTimeout(() => stages.forEach((k) => delete heard[k]), 2000));
  }
  // 読めなければ、設定の欄にそう出し、少し待ってからもう1回試す
  function utter(word, retry = () => {}) {
    const mute = (bad) => (document.querySelector('#set-voice span').textContent = bad ? '区域の声（鳴らない）' : '区域の声');
    if (native) {
      native('TextToSpeech', 'speak', { text: word, lang: 'ja-JP', rate: 1, pitch: 1, volume: 1, category: 'playback', queueStrategy: 0 }).then(
        () => mute(false),
        () => {
          mute(true);
          retry();
        },
      );
      return;
    }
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
    const { v, at, ahead, dir, wind, lean, slow, sink } = session.last;
    const t = v.now;
    const say = (session.last.say = Core.notice(v, at, { early: true, ahead: 'ahead' }[look.warn] ?? false, ahead));
    const stage = $('stage');
    const lead = look.layout === 'speed';
    const silent = !v.link ? (v.silence === Infinity ? (v.unreadable ? '形式が違う' : '受信待ち') : Math.floor(Math.min(999, v.silence))) : null;
    // 「速度重視」には受信の欄が無いので、帯に出す。位置だけが届いているときは「速度なし」とする
    const quiet = lead && silent !== null && (!say || say.word === '受信なし');
    stage.dataset.notice = quiet ? 'none' : say ? say.tone : '';
    text($('notice'), !quiet ? say?.word ?? '' : typeof silent === 'number' ? `${say ? '受信' : '速度'}なし ${silent}秒` : silent);

    if (v.speedFrom !== from) steady.speed.push(null, t); // ピトー管と風車の値を、1つの平均に混ぜない
    from = v.speedFrom;
    text($('speed').querySelector('b'), Core.fmtShort(steady.speed.push(v.speed, t)));
    text($('alt').querySelector('b'), Core.fmtShort(steady.alt.push(v.alt, t)));
    const small = $('speed').querySelector('small');
    const late = slow && look.slow === '1';
    $('speed').dataset.state = lead && v.speedDiffers ? 'odd' : late ? 'slow' : '';
    text($('speed').querySelector('span'), lead && v.speedDiffers ? '速度 不確か' : late ? '遅い' : '速度');
    text(small, lead && (v.speedDiffers || v.speedFrom === 'ピトー管') ? '' : v.speedDiffers ? '風車と差' : v.speedFrom || '');
    small.className = v.speedDiffers || v.speedFrom === '風車' ? 'odd' : '';
    $('alt').querySelector('i').hidden = !(lead && sink);
    const rpm = steady.rpm.push(v.rpm, t);
    text($('rpm').querySelector('b'), rpm === null ? '—' : String(Math.round(rpm)));
    const rec = $('rec');
    text(rec, silent !== null ? (typeof silent === 'number' ? `途切れ ${silent} s` : silent) : trial.on ? '試験中' : v.recording ? '記録中' : '記録なし');
    rec.classList.toggle('bad', !v.link || !(v.recording || trial.on));
    [$('source'), $('fake')].forEach((el, i) => text(el, trial.tags[i]));
    if (!holding) text($('mark'), v.marks ? `印 ${v.marks}` : '印');

    const u = parseFloat(getComputedStyle($('unit')).width) / 10;
    const span = look.trail === 'all' ? Infinity : Number(look.trail);
    // 「速度重視」は地図が小さいので、区域へ向かっている間だけ、入る場所が見えるように寄る。中では、外がどちらか分かる広さにする
    const tone = lead && look.range !== 'all' ? say?.tone : '';
    const range = tone === 'toward' ? 'close' : tone === 'warning' && look.range === 'wide' ? 'near' : look.range;
    map.draw({
      now: t, pos: v.pos, dir, last: session.seen, parts: session.trail.recent(t, span), inside: at === 'inside', wind, pins: session.demo.pins, u,
      ahead: look.warn === 'inside' ? null : ahead,
      near: at === 'near' && look.warn === 'ahead',
      smooth: lead,
      alert: tone === 'toward',
      busy: ['toward', 'near', 'warning'].includes(say?.tone),
      cover: !stage.dataset.notice ? 0 : lead ? u * 22.6 : Math.max(0, $('notice').getBoundingClientRect().bottom - $('canvas').getBoundingClientRect().top),
      tall: tone === 'warning' ? Math.min(5000, -4 * session.zone.clear) : 0,
      look: { ...look, range },
    });
    showLean(lean, lead);
  }

  // 傾き。分からないときは、バーを灰色にする。水平と見分けるため。
  // 「速度重視」では、6度でいっぱいにする。ふつうの旋回の傾きは1〜3度で、10度では動きが小さすぎて見えない【仮】
  function showLean(k, lead) {
    for (const [id, side] of [['leanL', -1], ['leanR', 1]]) {
      const el = $(id);
      const x = k ? (lead ? Math.max(-1, Math.min(1, k.roll / 6)) : k.right) * side : 0; // 正なら、その側が下がっている
      el.classList.toggle('over', !!k?.over);
      el.dataset.level = k ? k.level : 'none';
      const bar = el.querySelector('i').style;
      bar.top = `${50 + Math.min(0, x) * 50}%`;
      bar.height = `${Math.abs(x) * 50}%`;
    }
  }

  function restart() {
    for (const k of Object.values(steady)) k.push(null, session.now);
    session.restart(trial.on ? trial.make(session.site) : $('scene').value);
    $('scene').disabled = trial.on;
  }

  const fillSelect = (el, list) => el.replaceChildren(...list.map((x) => new Option(x.name, x.key)));

  function setVenue() {
    const site = sites[$('venue').value];
    fillSelect($('scene'), [...(site.venue.type === 'lake' ? missions : []), ...scenesOf(site.venue.type)]);
    $('scene').value = scenesOf(site.venue.type)[0].key;
    session = new Session(site, $('scene').value);
    session.setLead(lead());
    map.setSite(site, Field);
    text($('provisional'), site.venue.provisional);
    for (const k of Object.values(steady)) k.push(null, session.now); // 前の会場の値と混ぜない
    text($('credit'), Lake.credit);
    if (trial.on) restart();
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
    const real = Date.now(); // 画面が消えている間も進む時計
    acc += prev === null ? 0 : Math.max(0, real - prev) / 1000;
    prev = real;
    if (acc < 0.1) return; // 描くのは1秒に10回まで。スマホを熱くしないため。
    session.step(trial.pace(acc));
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
  let settle = 0;
  function follow(t) {
    if (t < session.demo.t - 0.05) restart();
    const d = t - session.demo.t;
    if (d > 1) for (const k of Object.values(steady)) k.push(null, session.now); // 飛ぶ前の値を、平均に混ぜない
    if (d > 0.05) session.step(d);
    render();
    clearTimeout(settle); // 止めている間は時刻が届かない。地図の範囲が変わり終わるように、もう1回描く
    settle = setTimeout(render, 1100);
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

  $('licenses').hidden = !native; // アプリに入れた部品の分なので、ブラウザでは出さない
  fillSelect($('venue'), Object.values(Venues));
  buildSettings();
  setVenue();
  setLook(look);
  if (remote) listen();
  else requestAnimationFrame(loop);
})();
