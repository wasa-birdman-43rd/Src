// 画面を組み立てる。判断はcore.jsに任せ、ここでは出すだけにする。
// 今は偽データだけで動く。計測基板につなぐときは、次の3つを替える。
// - source()の中身をBLEの通知に替える。読めないデータも、Store.push(null)で知らせる。
// - 受けた時刻と今の時刻を、スリープ中も進む時計で比べる。performance.now()は、Androidではスリープ中に止まる。
//   loop()の0.5 sの上限は偽データを進めるためのもので、残すと、止まっていた間の古い値を新しいとみなす。
// - 軌跡を端末に残し、アプリが再起動しても続きから描く。
(() => {
  const $ = (id) => document.getElementById(id);
  const sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
  const map = new MapView($('canvas'));
  const steady = { speed: new Core.Steady(), alt: new Core.Steady(), rpm: new Core.Steady() };
  let site, demo, store, trail, zone, facing, seen; // seenは最後に取れた位置と向き
  let from = null; // 速度をどちらで測ったか
  let now = 0; // 画面の時刻 [s]。早送りでは、この時刻も速く進める。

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
    for (const k of ['layout', 'color', 'alt', 'rpm']) stage.dataset[k] = look[k];
    const plan = Looks.planFor(look);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === plan);
    $('about').textContent = plan ? Looks.PLANS.find((p) => p.key === plan).about : '設定を変えた画面';
    for (const { key, off } of Looks.SETTINGS) {
      for (const i of $(`set-${key}`).querySelectorAll('input')) {
        i.disabled = !!off && off(look);
        i.checked = i.value === Looks.shown(look)[key];
      }
    }
    if (last) render();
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
    const word = say && say.tone !== 'none' && look.voice === '1' ? say.word : '';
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

  let last = null;
  function render() {
    const { v, at, dir } = last;
    const t = v.now;
    const say = (last.say = Core.notice(v, at, look.warn === 'near'));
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
    map.draw({ now: t, pos: v.pos, dir, last: seen, parts: trail.recent(t, span), inside: at === 'inside', look, u });
  }

  // ---- データの受け取り ----
  function source(dt) {
    for (let left = dt; left > 1e-6; left -= 0.1) {
      const step = Math.min(0.1, left);
      demo.step(step);
      now += step;
      for (const f of demo.frames()) store.push(Frame.decode(f), now);
      const v = store.read(now);
      trail.push(v.pos, v.posAt);
      const dir = facing.read(v) ?? null;
      if (v.pos) seen = { pos: v.pos, dir: dir ?? seen?.dir ?? 0 };
      last = { v, at: zone.update(v), dir };
    }
  }

  function restart() {
    demo.set($('scene').value);
    store = new Core.Store(site);
    trail = new Core.Trail(site.venue.trail);
    zone = new Core.Zone(site);
    facing = new Core.Facing();
    for (const s of Object.values(steady)) s.push(null, now);
    // 場面が始まる前に飛んだ分の軌跡
    now += 10;
    for (const b of demo.before) trail.push(b.p, now - demo.t + b.t);
    seen = null;
    source(0.1);
  }

  const fillSelect = (el, list) => el.replaceChildren(...list.map((x) => new Option(x.name, x.key)));

  function setVenue() {
    site = sites[$('venue').value];
    fillSelect($('scene'), scenesOf(site.venue.type));
    demo = new Demo(site);
    map.setSite(site, Field);
    text($('provisional'), site.venue.provisional);
    text($('credit'), Lake.credit);
    restart();
  }

  // ---- 操作 ----
  $('venue').onchange = setVenue;
  $('scene').onchange = restart;
  $('open').onclick = () => $('settings').showModal();
  // 外側を押したら閉じる。onclickがfalseを返すと中の操作まで取り消されるので、値を返さない。
  $('settings').onclick = (e) => {
    if (e.target === $('settings')) $('settings').close();
  };
  $('wipe').onclick = () => trail.clear();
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
  let ended = null;
  function loop(ms) {
    requestAnimationFrame(loop);
    const dt = prev === null ? 0 : Math.min(0.5, (ms - prev) / 1000);
    prev = ms;
    acc += dt;
    if (acc < 0.1) return; // 描くのは1秒に10回まで。スマホを熱くしないため。
    source(Math.min(acc, 0.5) * Number($('rate').value));
    acc = 0;
    render();
    speak(last.say, ms / 1000);
    // 止まって10秒たったら、場面の最初から繰り返す
    if (demo.done && demo.speed < 0.5) ended ??= now;
    else ended = null;
    if (ended !== null && now - ended > 10) restart();
  }

  // 画面の試験と撮影で使う
  self.pilot = {
    set(venue, scene, seconds, plan, more) {
      $('venue').value = venue;
      setVenue();
      $('scene').value = scene;
      restart();
      source(seconds);
      setLook({ ...Looks.planOf(plan), ...more });
      return { notice: $('notice').textContent, tone: $('stage').dataset.notice, speed: $('speed').querySelector('b').textContent };
    },
  };

  fillSelect($('venue'), Object.values(Venues));
  buildSettings();
  setVenue();
  setLook(look);
  requestAnimationFrame(loop);
})();
