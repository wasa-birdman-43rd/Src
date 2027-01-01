// 追走用のアプリ。機体のすぐ後ろをボートなどで追う人が見て、気付いたことを声で伝える。計測基板のBLEを直接受ける。
// 受けるだけで、機体へは何も送らない。
(() => {
  const $ = (id) => document.getElementById(id);
  const sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
  const map = new MapView($('canvas'));
  const steady = { speed: new Core.Steady(), alt: new Core.Steady(), rpm: new Core.Steady(), gs: new Core.Steady(), roll: new Core.Steady() };
  for (const k of ['rudder', 'elevator']) steady[k] = new Core.Steady();
  const plot = new PlotView($('plot'));
  const look = { view: 'map', span: 120, range: 'all', up: 'track', color: 'light', wind: '1', mesh: '1' };
  const trial = new PhoneTrial({ button: $('phone'), level: $('level'), rate: $('rate'), changed: () => restart() });
  let session;
  const forecast = new Forecast();
  let from = null;

  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };
  const num = (id, s) => text($(id).querySelector('b'), s);

  function render() {
    const { v, at, ahead, dir, wind, reception } = session.last;
    const t = v.now;
    const say = Core.notice(v, at, true, ahead); // 追走用では、入る前からも必ず知らせる
    $('stage').dataset.notice = say ? say.tone : '';
    text($('notice'), say ? say.word : '');

    if (v.speedFrom !== from) steady.speed.push(null, t);
    from = v.speedFrom;
    num('speed', Core.fmtShort(steady.speed.push(v.speed, t)));
    const gs = Core.fix(steady.gs.push(v.gs, t), 1);
    $('gs').classList.toggle('long', gs.length > 3);
    num('gs', gs); // 追い風で10 m/sを超えても、0.1まで出す
    num('alt', Core.fmtShort(steady.alt.push(v.alt, t)));
    const rpm = steady.rpm.push(v.rpm, t);
    num('rpm', rpm === null ? '—' : String(Math.round(rpm)));
    const small = $('speed').querySelector('small');
    text(small, v.speedDiffers ? '差あり' : v.speedFrom === 'ピトー管' ? '' : v.speedFrom || '');
    small.className = 'odd';
    small.hidden = !small.textContent;

    // 「右前から 2」と、そのまま声で伝えられる形にする。弱い風は向きが当てにならないので、言い切らない。
    const w = Core.windClear(wind) ? Core.windFrom(wind, v.heading) : null;
    text($('wind').querySelector('i'), wind && !w ? '弱い' : w && w.side ? `${w.side}から` : '');
    text($('wind').querySelector('b span'), !wind ? '—' : w ? String(Math.round(wind.speed)) : '');

    const guess = look.mesh === '1' && v.pos && forecast.at(t, session.site.proj.toLL(v.pos));
    const a = guess && Core.windFrom(guess, v.heading);
    text($('wind').querySelector('small'), !guess ? '' : `予報 ${Math.round(guess.speed) ? `${a.side || a.point} ${Math.round(guess.speed)}` : '0'}`);

    // 10 mごとに出す。プラットホームの位置は仮。富士川には無い
    num('home', v.pos && session.home ? (Core.dist(v.pos, session.home) / 1000).toFixed(2) : '—');
    num('flown', (session.flown / 1000).toFixed(2)); // 途切れても、そこまでの道のりを出し続ける
    const gap = Core.gap(v.pos, session.chaser, t);
    num('gap', gap === null ? '—' : gap > 990 ? '遠い' : String(gap));
    num('rudder', rudderWord(steady.rudder.push(v.rudder, t), 1)); // 舵角。入力は、一覧とグラフに出す
    num('elevator', elevatorWord(steady.elevator.push(v.elevator, t), 1));
    text($('link'), `受信 ${reception ?? '—'}%`);
    $('link').classList.toggle('bad', reception !== null && reception < 80); // 【仮】
    const rec = $('rec');
    text(rec, !v.link ? (v.silence === Infinity ? '受信待ち' : `途切れ ${Math.floor(Math.min(999, v.silence))} s`) : trial.on ? '試験中' : v.recording ? '記録中' : '記録なし');
    rec.classList.toggle('bad', !v.link || !(v.recording || trial.on));
    [$('source'), $('fake')].forEach((el, i) => text(el, trial.tags[i]));
    const roll = steady.roll.push(v.roll, t);
    num('lean', roll === null ? '—' : `${sided(roll, '右', '左', 1)}°`);
    renderList(v, t);
    plot.draw(session.log, t, look.span);
    text($('forecast'), look.mesh === '1' ? forecast.label(t) : '');
    text($('credit'), Lake.credit + (look.mesh === '1' ? Forecast.credit + (forecast.own ? 'を加工' : '') : ''));

    const u = parseFloat(getComputedStyle($('unit')).width) / 10;
    map.draw({ now: t, pos: v.pos, dir, last: session.seen, parts: session.trail.parts, inside: at === 'inside', wind, mesh: look.mesh === '1' ? forecast.grid(t) : null, chaser: session.chaser.pos, pins: session.demo.pins, ahead, alert: !!at, busy: !!at, cover: say ? $('notice').offsetHeight : 0, look, u });
  }

  // ---- 一覧 ----
  const { fix, sided, rudderWord, elevatorWord } = Core;
  const meters = (d, n = 1) => (!Core.num(d) ? '—' : d < 1000 ? `${Math.round(d / 10) * 10} m` : `${(d / 1000).toFixed(n)} km`);
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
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
      ['横へ流される角度', (v) => `${Core.num(v.track) && Core.num(v.heading) && v.gs > 2 ? sided(Core.norm360(v.track - v.heading + 180) - 180, '右へ', '左へ', 0) : '—'}°`],
    ]],
    ['場所', [
      ['プラホからの距離（位置は仮）', (v) => meters(v.pos && session.home ? Core.dist(v.pos, session.home) : null, 2)],
      ['飛んだ道のり', () => meters(session.flown, 2)],
      ['禁止区域まで', (v) => { const c = v.pos ? session.zone.clearance(v.pos) : null; return c !== null && c < 0 ? '中' : meters(c); }],
      ['緯度', (v) => fix(v.lat, 5)],
      ['経度', (v) => fix(v.lon, 5)],
      ['誤差 ／ 衛星の数', (v) => `${fix(v.acc, 1)} m ／ ${fix(v.sats, 0)}`],
    ]],
    ['基板', [
      ['受け始めてから', (v, t) => clock(t - session.start)],
      ['計測基板の電池', (v) => `${fix(v.battery, 1)} V`],
      ['気温（基板）', (v) => `${fix(v.temp, 0)} ℃`],
      ['印の数', (v) => fix(v.marks, 0)],
      ['抜けたデータ', (v) => `${v.lost} 個`],
    ]],
  ];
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
  // タブレットでは、地図、グラフ、一覧を全部並べる。高さが足りないときは、スマホと同じ切り替えにする。
  // 想定フライトのページの枠は、横の画面に分けた残りなので、少し狭くても並べる
  const remote = location.hash === '#flight' && parent !== self;
  const wide = matchMedia(`(min-width: 700px) and (min-height: 900px), (min-width: ${remote ? 800 : 900}px) and (min-height: 561px) and (orientation: landscape)`);
  (wide.onchange = () => document.body.classList.toggle('wide', wide.matches))();
  let listed = -Infinity;
  function renderList(v, t) {
    if (Math.abs(t - listed) < 0.5) return; // 読めるように、0.5 sごとに変える
    listed = t;
    for (const [dd, get] of cells) text(dd, get(v, t));
  }

  const RANGES = [['close', 'そば'], ['wide', '広く'], ['all', '全体']];
  function setLook(more) {
    Object.assign(look, more);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === look.range);
    for (const b of $('views').children) b.setAttribute('aria-pressed', b.value === look.view);
    $('stage').dataset.view = look.view;
    text($('span'), look.span === 120 ? '10分を表示' : '2分を表示');
    listed = -Infinity;
    text($('up'), look.up === 'north' ? '前を上に' : '北を上に');
    text($('mesh'), look.mesh === '1' ? '予報を消す' : '予報を出す');
    $('up').disabled = look.range === 'all'; // 全体は、いつも北が上
    if (session) render();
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
  choices('views', 'view', [['map', '地図'], ['graph', 'グラフ'], ['list', '一覧']]);
  $('span').onclick = () => setLook({ span: look.span === 120 ? 600 : 120 });
  $('up').onclick = () => setLook({ up: look.up === 'north' ? 'track' : 'north' });

  $('mesh').onclick = () => setLook({ mesh: look.mesh === '1' ? '0' : '1' });
  $('fetch').onclick = async () => {
    text($('fetch'), '取得中');
    const done = await forecast.load();
    text($('fetch'), done || '予報を取る');
    setLook(done ? {} : { mesh: '1' });
  };

  const fillSelect = (el, list) => el.replaceChildren(...list.map((x) => new Option(x.name, x.key)));
  function restart() {
    for (const k of Object.values(steady)) k.push(null, session.now);
    session.restart(trial.on ? trial.make(session.site) : $('scene').value);
    $('scene').disabled = trial.on;
    forecast.stage(session.demo.mesh, session.now);
    $('fetch').disabled = !!session.demo.mesh; // 想定フライトでは使わない
  }
  function setVenue() {
    const site = sites[$('venue').value];
    fillSelect($('scene'), [...(site.venue.type === 'lake' ? missions : []), ...scenesOf(site.venue.type)]);
    $('scene').value = scenesOf(site.venue.type)[0].key;
    session = new Session(site, $('scene').value);
    map.setSite(site, Field);
    text($('provisional'), site.venue.provisional);
    for (const k of Object.values(steady)) k.push(null, session.now); // 前の会場の値と混ぜない
    forecast.open(site.venue, session.now);
    $('fetch').disabled = false;
    if (trial.on) restart();
  }
  $('venue').onchange = setVenue;
  $('scene').onchange = restart;

  let prev = null;
  let acc = 0;
  let ended = null;
  function loop(ms) {
    requestAnimationFrame(loop);
    const real = Date.now(); // 画面が消えている間も進む時計
    acc += prev === null ? 0 : Math.max(0, real - prev) / 1000;
    prev = real;
    if (acc < 0.1) return;
    session.step(trial.pace(acc));
    acc = 0;
    render();
    if (session.demo.done && session.demo.speed < 0.5) ended ??= ms;
    else ended = null;
    if (ended !== null && ms - ended > 10000) restart();
  }

  // 想定フライトのページ（flight.html）の枠の中では、そこから届く時刻に合わせて動く。自分では進めない。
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
      if (RANGES.some(([k]) => k === data.range)) setLook({ range: data.range });
      follow(data.flight);
    });
    addEventListener('resize', render);
    parent.postMessage('flight-ready', '*');
  }

  // 画面の試験と撮影で使う
  self.chase = {
    step(seconds) {
      session.step(seconds);
      render();
      return { t: session.demo.t, events: session.demo.events };
    },
    set(venue, scene, seconds, more) {
      $('venue').value = venue;
      setVenue();
      $('scene').value = scene;
      restart();
      session.step(seconds);
      setLook(more || {});
      return Object.fromEntries(['notice', 'speed', 'gs', 'alt', 'rpm', 'wind', 'home', 'flown', 'gap', 'lean', 'rudder', 'elevator', 'strip', 'forecast'].map((k) => [k, $(k).textContent.trim()]));
    },
  };

  fillSelect($('venue'), Object.values(Venues));
  setVenue();
  setLook({});
  if (remote) listen();
  else requestAnimationFrame(loop);
})();
