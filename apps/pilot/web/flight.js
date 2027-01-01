// 想定フライトを、パイロット用と追走用の画面に同時に映す。2つの画面は、そのままのアプリを枠の中で動かし、飛行の時刻だけを送る。
(() => {
  const $ = (id) => document.getElementById(id);
  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };

  // 先に1度飛ばして、出来事の時刻と距離を調べる。画面の側も、同じ計算で同じ飛行になる。
  let flown = 0;
  let before = null;
  const plan = Mission.whole(new Core.Site(Venues.biwa, Lake), ({ p }) => {
    if (before) flown += Core.dist(before, p);
    before = p;
  });
  const e = plan.events;
  const END = Math.ceil(e.splash + 12);

  // 場面。atは始まる時刻 [s]、rateは自動のときの速さ、rangeは追走用の地図の範囲
  const PARTS = [
    { at: 0, name: '発進の準備', more: '7:30。ボートは横で待つ。離れているので、受信が悪い', rate: 3, range: 'close' },
    { at: e.run, name: '発進', more: '沈みながら速さをつける。力はまだ抜いている', rate: 2, range: 'close' },
    { at: e.chase, name: '水面へ降りる', more: 'ボートが後ろにつき、受信が良くなる', rate: 4, range: 'close' },
    { at: e.level + 5, name: '西へ向かう', more: '右前からの弱い向かい風。パイロンまで5 km', rate: 40, range: 'wide' },
    { at: 420, name: '向かい風が強まる', more: '予報より早く強くなり、進みが遅くなる', rate: 40, range: 'all' },
    { at: e.turn - 12, name: 'パイロンを左へ回る', more: '舵も傾きも左。傾けると、要る力が増える', rate: 6, range: 'wide' },
    { at: e.home, name: '追い風で帰る', more: '対気速度は同じでも、地面に対しては速い', rate: 15, range: 'wide' },
    { at: e.tired, name: '体力が尽きる', more: '速さを落としてねばるが、少しずつ沈む', rate: 10, range: 'wide' },
    { at: e.low, name: '高度1.5 mを切る', more: '回転数が落ち、もう上げ直せない', rate: 5, range: 'close' },
    { at: e.splash, name: '着水', more: `発進から${Math.round((e.splash - e.launch) / 60)}分、飛んだ距離は${(flown / 1000).toFixed(1)} km`, rate: 1, range: 'close' },
    { at: e.splash + 6, name: '受信が途切れる', more: '基板が水につかった想定。地図には、軌跡の終わりが残る', rate: 1, range: 'close' },
  ];
  const partAt = (t) => PARTS.findLastIndex(({ at }) => t >= at - 0.05);

  // 枠の中の画面。readyは、飛行の時刻を受け取れるようになったか
  const screens = ['pilot', 'chase'].map((key) => ({ key, box: $(key), tab: $(`tab-${key}`), window: $(key).querySelector('iframe').contentWindow, ready: false }));
  const chase = screens[1];
  const visible = (s) => s.box.offsetParent !== null;

  let t = 0;
  let playing = true;
  let dragging = false;
  let range = ''; // 追走用へ最後に送った、地図の範囲

  function send() {
    const want = PARTS[partAt(t)].range;
    for (const s of screens) {
      // 出していない画面には送らない。出したときに、いまの時刻まで進む
      if (s.ready && visible(s)) s.window.postMessage({ flight: t, range: want === range ? null : want }, '*');
    }
    if (chase.ready && visible(chase)) range = want;
  }

  function show() {
    const i = partAt(t);
    text($('say'), PARTS[i].name);
    text($('more'), PARTS[i].more);
    text($('time'), t < e.launch ? '発進前' : Core.clockWord(t - e.launch));
    text($('play'), t >= END ? '最初から' : playing ? '止める' : '動かす');
    if (document.activeElement !== $('part')) $('part').value = i;
  }
  function jump(to) {
    t = Math.max(0, Math.min(END, to));
    $('at').value = t;
    show();
    send();
  }

  addEventListener('message', (m) => {
    const s = screens.find((k) => k.window === m.source);
    if (!s || m.data !== 'flight-ready') return;
    s.ready = true;
    if (s === chase) range = '';
    send();
  });

  $('at').max = END;
  $('at').oninput = () => {
    dragging = true; // つまみを動かす間は、見出しだけを変える
    t = Number($('at').value);
    show();
  };
  const drop = () => {
    if (!dragging) return;
    dragging = false;
    jump(Number($('at').value));
  };
  // 元の位置へ戻して離すと、changeは届かない
  for (const name of ['change', 'pointerup', 'pointercancel', 'blur']) $('at').addEventListener(name, drop);
  $('part').replaceChildren(...PARTS.map(({ name }, i) => new Option(name, i)));
  $('part').onchange = () => {
    jump(PARTS[$('part').value].at);
    $('part').blur();
  };
  $('play').onclick = () => {
    if (t >= END) {
      playing = true;
      jump(0);
    } else playing = !playing;
    show();
  };
  // 横に並べられない幅では、選んだ画面だけを出す
  const choose = (on) => {
    for (const s of screens) {
      s.box.classList.toggle('on', s === on);
      s.tab.setAttribute('aria-pressed', s === on);
    }
    send();
  };
  for (const s of screens) s.tab.onclick = () => choose(s);
  addEventListener('resize', send);

  let prev = null;
  let wait = 0; // まだ進めていない時間 [s]。0.1 sたまるごとに進める
  function loop(ms) {
    requestAnimationFrame(loop);
    wait += prev === null ? 0 : Math.min(0.5, (ms - prev) / 1000);
    prev = ms;
    if (wait < 0.1) return;
    const dt = wait;
    wait = 0;
    if (!playing || dragging || t >= END || !screens.some((s) => s.ready)) return;
    jump(t + dt * (Number($('rate').value) || PARTS[partAt(t)].rate));
  }

  self.flight = { jump, parts: PARTS, play: (on) => ((playing = on), show()) }; // 画面の試験で使う
  choose(chase);
  show();
  requestAnimationFrame(loop);
})();
