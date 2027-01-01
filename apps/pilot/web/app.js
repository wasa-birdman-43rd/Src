// パイロットの画面を組み立てる。値はsession.js、判断はcore.jsに任せ、ここでは出すだけにする。
(() => {
  const map = new MapView($('canvas'));
  const player = new Player({
    map,
    averages: ['speed', 'alt', 'rpm'],
    render,
    onVenue() {
      player.session.setLead(warnLead());
      text($('credit'), Lake.credit);
    },
    onTick: (ms) => speak(ms / 1000),
    onFollow() {
      clearTimeout(settle); // 止めている間は時刻が届かない。地図の範囲が変わり終わるように、もう1回描く
      settle = setTimeout(render, 1100);
    },
  });
  let settle = 0;

  // ---- 設定 ----
  const KEY = 'pilot-look-2'; // 初めに出す案を変えたときは、番号を進める。前の版で残った設定に隠れないように
  // 区域に入る何秒前から知らせるか。「向かうとき」では、会場の早いほうの値を使う
  const warnLead = () => (look.warn === 'ahead' ? player.site.venue.zone?.early : undefined);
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
    player.session?.setLead(warnLead());
    const plan = Looks.planFor(look);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === plan);
    $('about').textContent = plan ? Looks.PLANS.find((p) => p.key === plan).about : '設定を変えた画面';
    for (const { key, off } of Looks.SETTINGS) {
      for (const i of $(`set-${key}`).querySelectorAll('input')) {
        i.disabled = (!!off && off(look)) || (key === 'voice' && !canSpeak);
        i.checked = i.value === Looks.shown(look)[key];
      }
    }
    if (player.session) render();
  }

  function buildSettings() {
    $('plans').replaceChildren(
      ...Looks.PLANS.map((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.value = p.key;
        b.textContent = `案${p.key} ${p.name}`;
        b.onclick = () => setLook(Looks.choose(look, p.key));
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
  function speak(real) {
    if (!say || say.tone === 'none' || look.voice !== '1' || !canSpeak) return;
    const stages = [say.tone];
    if (say.tone === 'toward' && player.session.last.ahead.sec <= 20) stages.push('toward20');
    const fresh = stages.filter((k) => !(real - heard[k] < 10)).length; // 10 s消えていたら、新しい知らせとみなす
    for (const k of stages) heard[k] = real;
    if (!fresh) return;
    // 読めなければ、知らせが続く間、約2秒ごとに試す
    utter(say.voice || say.word).then((ok) => {
      if (!ok) setTimeout(() => stages.forEach((k) => delete heard[k]), 2000);
    });
  }
  // 読めたかを返す。端末の読み上げが読めなければ、設定の欄にも出す
  async function utter(word) {
    if (native) {
      const ok = await native('TextToSpeech', 'speak', { text: word, lang: 'ja-JP', rate: 1, pitch: 1, volume: 1, category: 'playback', queueStrategy: 0 }).then(
        () => true,
        () => false,
      );
      const { name } = Looks.SETTINGS.find((s) => s.key === 'voice');
      text(document.querySelector('#set-voice span'), ok ? name : `${name}（鳴らない）`);
      return ok;
    }
    const s = new SpeechSynthesisUtterance(word);
    s.lang = 'ja-JP';
    speechSynthesis.cancel();
    speechSynthesis.speak(s);
    return true;
  }

  // ---- 表示 ----
  const big = () => look.layout === 'speed'; // 速度を一番大きくする「速度重視」か
  let say = null; // いま出している知らせ

  function render() {
    const { last } = player.session;
    const { v } = last;
    showNotice(last);
    showNumbers(last);
    player.showState(v, neverWord(v));
    if (!holding) text($('mark'), v.marks ? `印 ${v.marks}` : '印');
    drawMap(last); // 知らせの帯の高さを測るので、帯の後に描く
    showLean(last.lean);
  }

  // 一度も受けていないときの言葉
  const neverWord = (v) => (v.unreadable ? '形式が違う' : '受信待ち');

  // 知らせの帯。「速度重視」には受信の欄が無いので、途切れたことも出す。位置だけが届いているときは「速度なし」とする
  function showNotice({ v, danger, ahead }) {
    say = Core.notice(v, danger, look.warn, ahead);
    const lost = big() && !v.link && (!say || say.word === '受信なし');
    $('stage').dataset.notice = lost ? 'none' : say ? say.tone : '';
    if (!lost) text($('notice'), say ? say.word : '');
    else text($('notice'), v.silence === Infinity ? neverWord(v) : `${say ? '受信' : '速度'}なし ${Player.silence(v)}秒`);
  }

  // 速度、高度、回転数
  function showNumbers({ v, slow, sink }) {
    const { averages } = player;
    const unsure = big() && v.speedDiffers;
    const late = slow && look.slow === '1';
    const speed = $('speed');
    text(speed.querySelector('b'), Core.fmtShort(averages.pushSpeed(v)));
    speed.dataset.state = unsure ? 'odd' : late ? 'slow' : '';
    text(speed.querySelector('span'), unsure ? '速度 不確か' : late ? '遅い' : '速度');
    // どちらで測ったか。「速度重視」では、ふだんと違うときだけ出す
    const plain = big() && (v.speedDiffers || v.speedFrom === 'ピトー管');
    const small = speed.querySelector('small');
    text(small, plain ? '' : v.speedDiffers ? '風車と差' : v.speedFrom || '');
    small.className = v.speedDiffers || v.speedFrom === '風車' ? 'odd' : '';

    text($('alt').querySelector('b'), Core.fmtShort(averages.push('alt', v.alt, v.now)));
    $('alt').querySelector('i').hidden = !(big() && sink);
    text($('rpm').querySelector('b'), Core.fix(averages.push('rpm', v.rpm, v.now), 0));
  }

  function drawMap({ v, danger, ahead }) {
    const { session } = player;
    const values = player.mapValues();
    // 「速度重視」は地図が小さいので、区域へ向かっている間だけ、入る場所が見えるように寄る。中では、外がどちらか分かる広さにする
    const tone = big() && look.range !== 'all' ? say?.tone : '';
    const range = tone === 'toward' ? 'close' : tone === 'warning' && look.range === 'wide' ? 'near' : look.range;
    // 知らせの帯が、地図の上から隠す高さ。「速度重視」では、帯の高さが決まっている
    const covered = () => (big() ? values.u * 22.6 : Math.max(0, $('notice').getBoundingClientRect().bottom - $('canvas').getBoundingClientRect().top));
    map.draw({
      ...values,
      parts: session.trail.recent(v.now, look.trail === 'all' ? Infinity : Number(look.trail)),
      ahead: look.warn === 'inside' ? null : ahead,
      nearEdge: danger === 'near' && look.warn === 'ahead',
      smooth: big(),
      showEntry: tone === 'toward',
      warned: ['toward', 'near', 'warning'].includes(say?.tone),
      cover: $('stage').dataset.notice ? covered() : 0,
      atLeast: tone === 'warning' ? Math.min(5000, -4 * session.zone.margin) : 0,
      look: { ...look, range },
    });
  }

  // 傾き。分からないときは、バーを灰色にする。水平と見分けるため。
  // 「速度重視」では、6度でいっぱいにする。ふつうの旋回の傾きは1〜3度で、10度では動きが小さすぎて見えない【仮】
  function showLean(k) {
    for (const [id, side] of [['leanL', -1], ['leanR', 1]]) {
      const el = $(id);
      const x = k ? (big() ? Math.max(-1, Math.min(1, k.roll / 6)) : k.right) * side : 0; // 正なら、その側が下がっている
      el.classList.toggle('over', !!k?.over);
      el.dataset.level = k ? k.level : 'none';
      const bar = el.querySelector('i').style;
      bar.top = `${50 + Math.min(0, x) * 50}%`;
      bar.height = `${Math.abs(x) * 50}%`;
    }
  }

  // ---- 操作 ----
  $('open').onclick = () => $('settings').showModal();
  // 外側を押したら閉じる。onclickがfalseを返すと中の操作まで取り消されるので、値を返さない。
  $('settings').onclick = (e) => {
    if (e.target === $('settings')) $('settings').close();
  };
  $('wipe').onclick = () => player.session.trail.clear();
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
      player.session.demo.mark();
      release();
    }, 600);
  };
  for (const e of ['pointerup', 'pointerleave', 'pointercancel']) $('mark').addEventListener(e, release);

  // 画面の試験と撮影で使う
  self.pilot = {
    step: (seconds) => player.step(seconds),
    set(venue, scene, seconds, plan, more) {
      player.jump(venue, scene, seconds);
      setLook({ ...Looks.planOf(plan), ...more });
      return { notice: $('notice').textContent, tone: $('stage').dataset.notice, speed: $('speed').querySelector('b').textContent };
    },
  };

  $('licenses').hidden = !native; // アプリに入れた部品の分なので、ブラウザでは出さない
  buildSettings();
  player.setVenue();
  setLook(look);
  player.run();
})();
