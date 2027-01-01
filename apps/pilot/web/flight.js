// 想定フライトを、パイロット用と追走用の画面に同時に映す。2つの画面は、そのままのアプリを枠の中で動かし、飛行の時刻だけを送る。
(() => {
  const $ = (id) => document.getElementById(id);
  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  // 先に1度飛ばして、出来事の時刻と距離を調べる。画面の側も、同じ計算で同じ飛行になる。
  const d = new Mission(new Core.Site(Venues.biwa, Lake), 'plan');
  let flown = 0;
  while (!d.events.splash && d.t < 3000) {
    const p = d.p;
    d.step(0.1);
    flown += Core.dist(p, d.p);
  }
  const e = d.events;
  const END = Math.ceil(e.splash + 12);

  // 始まる時刻、見出し、説明、自動のときの速さ、追走用の地図の範囲
  const PARTS = [
    [0, '発進の準備', '7:30。ボートは横で待つ。離れているので、受信が悪い', 3, 'close'],
    [e.run, '発進', '沈みながら速さをつける。力はまだ抜いている', 2, 'close'],
    [e.chase, '水面へ降りる', 'ボートが後ろにつき、受信が良くなる', 4, 'close'],
    [e.level + 5, '西へ向かう', '右前からの弱い向かい風。パイロンまで5 km', 40, 'wide'],
    [420, '向かい風が強まる', '予報より早く強くなり、進みが遅くなる', 40, 'all'],
    [e.turn - 12, 'パイロンを左へ回る', '舵も傾きも左。傾けると、要る力が増える', 6, 'wide'],
    [e.home, '追い風で帰る', '対気速度は同じでも、地面に対しては速い', 15, 'wide'],
    [e.tired, '体力が尽きる', '速さを落としてねばるが、少しずつ沈む', 10, 'wide'],
    [e.low, '高度1.5 mを切る', '回転数が落ち、もう上げ直せない', 5, 'close'],
    [e.splash, '着水', `発進から${Math.round((e.splash - e.launch) / 60)}分、飛んだ距離は${(flown / 1000).toFixed(1)} km`, 1, 'close'],
    [e.splash + 6, '受信が途切れる', '基板が水につかった想定。地図には、軌跡の終わりが残る', 1, 'close'],
  ];
  const partAt = (t) => PARTS.findLastIndex(([from]) => t >= from - 0.05);

  let t = 0;
  let playing = true;
  let range = '';
  const ready = new Set();
  const frames = ['pilot', 'chase'].map((k) => $(k).querySelector('iframe').contentWindow);

  function send() {
    const r = PARTS[partAt(t)][4];
    frames.forEach((w) => {
      // 出していない画面には送らない。出したときに、いまの時刻まで進む
      if (ready.has(w) && shown(w)) w.postMessage({ flight: t, range: r === range ? null : r }, '*');
    });
    if (shown(frames[1]) && ready.has(frames[1])) range = r;
  }
  const shown = (w) => $(['pilot', 'chase'][frames.indexOf(w)]).offsetParent !== null;

  function show() {
    const i = partAt(t);
    text($('say'), PARTS[i][1]);
    text($('more'), PARTS[i][2]);
    text($('time'), t < e.launch ? '発進前' : clock(t - e.launch));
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
    if (!frames.includes(m.source) || m.data !== 'flight-ready') return;
    ready.add(m.source);
    if (m.source === frames[1]) range = '';
    send();
  });

  $('at').max = END;
  let dragging = false;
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
  $('part').replaceChildren(...PARTS.map(([, name], i) => new Option(name, i)));
  $('part').onchange = () => {
    jump(PARTS[$('part').value][0]);
    $('part').blur();
  };
  $('play').onclick = () => {
    if (t >= END) {
      playing = true;
      jump(0);
    } else playing = !playing;
    show();
  };
  const tab = (k) => {
    for (const id of ['pilot', 'chase']) {
      $(id).classList.toggle('on', id === k);
      $(`tab-${id}`).setAttribute('aria-pressed', id === k);
    }
    send();
  };
  for (const id of ['pilot', 'chase']) $(`tab-${id}`).onclick = () => tab(id);
  addEventListener('resize', send);

  let prev = null;
  let acc = 0;
  function loop(ms) {
    requestAnimationFrame(loop);
    acc += prev === null ? 0 : Math.min(0.5, (ms - prev) / 1000);
    prev = ms;
    if (acc < 0.1) return;
    const dt = acc;
    acc = 0;
    if (!playing || dragging || t >= END || !ready.size) return;
    jump(t + dt * (Number($('rate').value) || PARTS[partAt(t)][3]));
  }

  self.flight = { jump, parts: PARTS, play: (on) => ((playing = on), show()) }; // 画面の試験で使う
  tab('chase');
  show();
  requestAnimationFrame(loop);
})();
