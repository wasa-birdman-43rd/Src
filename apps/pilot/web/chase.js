// 追走用のアプリ。機体のすぐ後ろをボートなどで追う人が見て、気付いたことを声で伝える。計測基板のBLEを直接受ける。
// 受けるだけで、機体へは何も送らない。
(() => {
  const { fix, sided, rudderWord, elevatorWord, clockWord } = Core;
  const RANGES = [['close', 'そば'], ['wide', '広く'], ['all', '全体']];
  const VIEWS = [['map', '地図'], ['graph', 'グラフ'], ['list', '一覧']];
  const look = { view: 'map', span: 120, range: 'all', up: 'track', color: 'light', wind: '1', mesh: '1' };
  const map = new MapView($('canvas'));
  const plot = new PlotView($('plot'));
  const forecast = new Forecast();
  const player = new Player({
    map,
    averages: ['speed', 'gs', 'alt', 'rpm', 'roll', 'rudder', 'elevator'],
    render,
    onVenue(site) {
      forecast.open(site.venue, player.session.now);
      $('fetch').disabled = false;
    },
    onScene() {
      const { demo, now } = player.session;
      forecast.stage(demo.mesh, now);
      $('fetch').disabled = !!demo.mesh; // 想定フライトでは使わない
    },
    onMessage({ range }) {
      if (RANGES.some(([key]) => key === range)) setLook({ range });
    },
  });

  // プラットホームからの距離 [m]。位置が分からないときと、プラットホームの無い富士川ではnull
  const fromHome = (v) => (v.pos && player.session.home ? Core.dist(v.pos, player.session.home) : null);

  // ---- 一覧 ----
  const meters = (d, n = 1) => (!Core.num(d) ? '—' : d < 1000 ? `${Math.round(d / 10) * 10} m` : `${(d / 1000).toFixed(n)} km`);
  const LIST = [
    ['舵（角度は仮の換算）', [
      ['ラダーの舵角', (v) => rudderWord(v.rudder, 1)],
      ['ラダーの入力', (v) => rudderWord(v.rudderCmd, 1)],
      ['エレベーターの舵角（トリム込み）', (v) => elevatorWord(v.elevator, 1)],
      ['エレベーターの入力', (v) => elevatorWord(v.elevatorCmd, 1)],
      ['ラダーのサーボの電流', (v) => `${fix(v.rudderAmp, 2)} A`],
      ['エレベーターのサーボの電流', (v) => `${fix(v.elevatorAmp, 2)} A`],
      ['サーボの電池', (v) => `${fix(v.servoBattery, 1)} V`],
      ['操舵の通信', (v) => (v.can === null ? '—' : v.can ? '受信中' : 'なし')],
    ]],
    ['飛び方', [
      ['対気速度（ピトー管）', (v) => `${fix(v.pitot, 1)} m/s`],
      ['対気速度（風車）', (v) => `${fix(v.wind, 1)} m/s`],
      ['対地速度', (v) => `${fix(v.gs, 1)} m/s`],
      ['高度', (v) => `${fix(v.alt, 1)} m`],
      ['昇降', (v) => `${sided(v.climb, '上へ', '下へ', 1)} m/s`],
      ['回転数', (v) => `${fix(v.rpm, 0)} rpm`],
    ]],
    ['姿勢と向き', [
      ['左右の傾き', (v) => `${sided(v.roll, '右へ', '左へ', 1)}°`],
      ['前後の傾き', (v) => `${sided(v.pitch, '上へ', '下へ', 1)}°`],
      ['曲がる速さ', (v) => `${sided(v.turn, '右へ', '左へ', 1)}°/s`],
      ['上下の加速度', (v) => `${fix(v.load, 2)} G`],
      ['機首の方位', (v) => `${fix(v.heading, 0)}°`],
      ['進路', (v) => `${fix(v.track, 0)}°`],
      ['横へ流される角度', (v) => `${Core.num(v.track) && Core.num(v.heading) && v.gs > 2 ? sided(Core.norm180(v.track - v.heading), '右へ', '左へ', 0) : '—'}°`],
    ]],
    ['場所', [
      ['プラホからの距離（位置は仮）', (v) => meters(fromHome(v), 2)],
      ['飛んだ道のり', () => meters(player.session.flown, 2)],
      ['禁止区域まで', (v) => { const c = v.pos ? player.session.zone.clearance(v.pos) : null; return c !== null && c < 0 ? '中' : meters(c); }],
      ['緯度', (v) => fix(v.lat, 5)],
      ['経度', (v) => fix(v.lon, 5)],
      ['誤差 ／ 衛星の数', (v) => `${fix(v.acc, 1)} m ／ ${fix(v.sats, 0)}`],
    ]],
    ['基板', [
      ['受け始めてから', (v) => clockWord(v.now - player.session.start)],
      ['計測基板の電池', (v) => `${fix(v.battery, 1)} V`],
      ['気温（基板）', (v) => `${fix(v.temp, 0)} ℃`],
      ['印の数', (v) => fix(v.marks, 0)],
      ['抜けたデータ', (v) => `${v.lost} 個`],
    ]],
  ];

  // 表を作り、[値を書く所, 値を作る関数] の一覧を返す
  function buildList() {
    const cells = [];
    for (const [name, rows] of LIST) {
      const h = document.createElement('h2');
      h.textContent = name;
      const dl = document.createElement('dl');
      for (const [label, get] of rows) {
        const dt = document.createElement('dt');
        const dd = document.createElement('dd');
        dt.textContent = label;
        dl.append(dt, dd);
        cells.push([dd, get]);
      }
      const part = document.createElement('div');
      part.append(h, dl);
      $('data').firstElementChild.append(part);
    }
    return cells;
  }
  const cells = buildList();
  let listedAt = -Infinity;

  function showList(v) {
    if (Math.abs(v.now - listedAt) < 0.5) return; // 読めるように、0.5 sごとに変える
    listedAt = v.now;
    for (const [dd, get] of cells) text(dd, get(v));
  }

  // ---- 表示 ----
  const num = (id, s) => text($(id).querySelector('b'), s);

  function render() {
    const { session } = player;
    const { last } = session;
    const { v } = last;
    const say = Core.notice(v, last.danger, 'early', last.ahead); // 追走用では、入る前からも必ず知らせる
    $('stage').dataset.notice = say ? say.tone : '';
    text($('notice'), say ? say.word : '');
    showNumbers(v);
    showWind(v, last.wind);
    showPlace(v);
    text($('link'), `受信 ${last.reception ?? '—'}%`);
    $('link').classList.toggle('bad', last.reception !== null && last.reception < 80); // 【仮】
    player.showState(v);
    showList(v);
    plot.draw(session.log, v.now, look.span);
    drawMap(last, say); // 知らせの帯の高さを測るので、帯の後に描く
  }

  // 速度、高度、回転数、傾き、舵角
  function showNumbers(v) {
    const { averages } = player;
    const mean = (name) => averages.push(name, v[name], v.now);
    num('speed', Core.fmtShort(averages.pushSpeed(v)));
    const small = $('speed').querySelector('small');
    text(small, v.speedDiffers ? '差あり' : v.speedFrom === 'ピトー管' ? '' : v.speedFrom || '');
    small.className = 'odd';
    small.hidden = !small.textContent;
    const gs = fix(mean('gs'), 1);
    $('gs').classList.toggle('long', gs.length > 3);
    num('gs', gs); // 追い風で10 m/sを超えても、0.1まで出す
    num('alt', Core.fmtShort(mean('alt')));
    num('rpm', fix(mean('rpm'), 0));
    const roll = mean('roll');
    num('lean', roll === null ? '—' : `${sided(roll, '右', '左', 1)}°`);
    num('rudder', rudderWord(mean('rudder'), 1)); // 舵角。入力は、一覧とグラフに出す
    num('elevator', elevatorWord(mean('elevator'), 1));
  }

  // 測った風と、機体がいる所の予報の風
  function showWind(v, wind) {
    // 「右前から 2」と、そのまま声で伝えられる形にする。弱い風は向きが当てにならないので、言い切らない。
    const from = Core.windClear(wind) ? Core.windFrom(wind, v.heading) : null;
    text($('wind').querySelector('i'), wind && !from ? '弱い' : from && from.side ? `${from.side}から` : '');
    text($('wind').querySelector('b span'), !wind ? '—' : from ? String(Math.round(wind.speed)) : '');

    const on = look.mesh === '1';
    const guess = on && v.pos && forecast.at(v.now, player.session.site.proj.toLL(v.pos));
    const guessFrom = guess && Core.windFrom(guess, v.heading);
    text($('wind').querySelector('small'), !guess ? '' : `予報 ${Math.round(guess.speed) ? `${guessFrom.side || guessFrom.point} ${Math.round(guess.speed)}` : '0'}`);
    text($('forecast'), on ? forecast.label(v.now) : '');
    text($('credit'), Lake.credit + (on ? Forecast.credit + (forecast.own ? 'を加工' : '') : ''));
  }

  // プラットホームから、飛んだ道のり、機体まで
  function showPlace(v) {
    const { session } = player;
    const home = fromHome(v);
    num('home', home === null ? '—' : (home / 1000).toFixed(2)); // 10 mごとに出す。プラットホームの位置は仮
    num('flown', (session.flown / 1000).toFixed(2)); // 途切れても、そこまでの道のりを出し続ける
    const gap = Core.gap(v.pos, session.chaser, v.now);
    num('gap', gap === null ? '—' : gap > 990 ? '遠い' : String(gap));
  }

  function drawMap({ v, danger, ahead }, say) {
    const { session } = player;
    map.draw({
      ...player.mapValues(),
      parts: session.trail.parts,
      mesh: look.mesh === '1' ? forecast.grid(v.now) : null,
      chaser: session.chaser.pos,
      ahead,
      showEntry: !!danger,
      warned: !!danger,
      cover: say ? $('notice').offsetHeight : 0,
      look,
    });
  }

  // ---- 操作 ----
  function setLook(more) {
    Object.assign(look, more);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === look.range);
    for (const b of $('views').children) b.setAttribute('aria-pressed', b.value === look.view);
    $('stage').dataset.view = look.view;
    text($('span'), look.span === 120 ? '10分を表示' : '2分を表示');
    text($('up'), look.up === 'north' ? '前を上に' : '北を上に');
    text($('mesh'), look.mesh === '1' ? '予報を消す' : '予報を出す');
    $('up').disabled = look.range === 'all'; // 全体は、いつも北が上
    listedAt = -Infinity; // 一覧も、すぐに書き直す
    render();
  }

  const choices = (id, key, list) =>
    $(id).replaceChildren(
      ...list.map(([value, name]) => {
        const b = document.createElement('button');
        Object.assign(b, { type: 'button', value, textContent: name, onclick: () => setLook({ [key]: value }) });
        return b;
      }),
    );
  choices('plans', 'range', RANGES);
  choices('views', 'view', VIEWS);
  $('span').onclick = () => setLook({ span: look.span === 120 ? 600 : 120 });
  $('up').onclick = () => setLook({ up: look.up === 'north' ? 'track' : 'north' });
  $('mesh').onclick = () => setLook({ mesh: look.mesh === '1' ? '0' : '1' });
  $('fetch').onclick = async () => {
    text($('fetch'), '取得中');
    const done = await forecast.load();
    text($('fetch'), done || '予報を取る');
    setLook(done ? {} : { mesh: '1' });
  };

  // タブレットでは、地図、グラフ、一覧を全部並べる。高さが足りないときは、スマホと同じ切り替えにする。
  // 想定フライトのページの枠は、横の画面に分けた残りなので、少し狭くても並べる
  const tablet = matchMedia(`(min-width: 700px) and (min-height: 900px), (min-width: ${player.remote ? 800 : 900}px) and (min-height: 561px) and (orientation: landscape)`);
  (tablet.onchange = () => document.body.classList.toggle('tablet', tablet.matches))();

  // 画面の試験と撮影で使う
  self.chase = {
    step: (seconds) => player.step(seconds),
    set(venue, scene, seconds, more) {
      player.jump(venue, scene, seconds);
      setLook(more || {});
      return Object.fromEntries(['notice', 'speed', 'gs', 'alt', 'rpm', 'wind', 'home', 'flown', 'gap', 'lean', 'rudder', 'elevator', 'strip', 'forecast'].map((k) => [k, $(k).textContent.trim()]));
    },
  };

  player.setVenue();
  setLook({});
  player.run();
})();
