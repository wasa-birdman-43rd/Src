// 追走用のアプリ。機体のすぐ後ろをボートなどで追う人が見て、気付いたことを声で伝える。計測基板のBLEを直接受ける。
// 受けるだけで、機体へは何も送らない。
(() => {
  const $ = (id) => document.getElementById(id);
  const sites = { biwa: new Core.Site(Venues.biwa, Lake), fujikawa: new Core.Site(Venues.fujikawa) };
  const map = new MapView($('canvas'));
  const steady = { speed: new Core.Steady(), alt: new Core.Steady(), rpm: new Core.Steady() };
  const look = { range: 'all', up: 'track', color: 'light', wind: '1', mesh: '1' };
  let session;
  const forecast = new Forecast();
  let from = null;

  const text = (el, s) => {
    if (el.textContent !== s) el.textContent = s;
  };
  const num = (id, s) => text($(id).querySelector('b'), s);

  function render() {
    const { v, at, dir, wind, reception } = session.last;
    const t = v.now;
    const say = Core.notice(v, at, true); // 追走用では、近づいたときも必ず知らせる
    $('stage').dataset.notice = say ? say.tone : '';
    text($('notice'), say ? say.word : '');

    if (v.speedFrom !== from) steady.speed.push(null, t);
    from = v.speedFrom;
    num('speed', Core.fmtShort(steady.speed.push(v.speed, t)));
    num('alt', Core.fmtShort(steady.alt.push(v.alt, t)));
    const rpm = steady.rpm.push(v.rpm, t);
    num('rpm', rpm === null ? '—' : String(Math.round(rpm)));
    const small = $('speed').querySelector('small');
    text(small, v.speedDiffers ? '差あり' : v.speedFrom === '風車' ? '風車' : '');
    small.className = 'odd';
    small.hidden = !small.textContent;

    // 「右前から 2」と、そのまま声で伝えられる形にする。弱い風は向きが当てにならないので、言い切らない。
    const w = Core.windClear(wind) ? Core.windFrom(wind, v.heading) : null;
    text($('wind').querySelector('i'), wind && !w ? '弱い' : w && w.side ? `${w.side}から` : '');
    text($('wind').querySelector('b span'), !wind ? '—' : w ? String(Math.round(wind.speed)) : '');

    const ahead = look.mesh === '1' && v.pos && forecast.at(t, session.site.proj.toLL(v.pos));
    const a = ahead && Core.windFrom(ahead, v.heading);
    text($('wind').querySelector('small'), !ahead ? '' : `予報 ${Math.round(ahead.speed) ? `${a.side || a.point} ${Math.round(ahead.speed)}` : '0'}`);

    const gap = Core.gap(v.pos, session.chaser, t);
    num('gap', gap === null ? '—' : gap > 990 ? '遠い' : String(gap));
    text($('link'), `受信 ${reception ?? '—'}%`);
    $('link').classList.toggle('bad', reception !== null && reception < 80); // 【仮】
    const rec = $('rec');
    text(rec, !v.link ? (v.silence === Infinity ? '受信待ち' : `途切れ ${Math.floor(Math.min(999, v.silence))} s`) : v.recording ? '記録中' : '記録なし');
    rec.classList.toggle('bad', !v.link || !v.recording);
    text($('battery'), `電池 ${v.battery === null ? '—' : v.battery.toFixed(1)} V`);
    text($('forecast'), look.mesh === '1' ? forecast.label(t) : '');
    text($('credit'), Lake.credit + (look.mesh === '1' ? Forecast.credit : ''));

    const u = parseFloat(getComputedStyle($('unit')).width) / 10;
    map.draw({ now: t, pos: v.pos, dir, last: session.seen, parts: session.trail.parts, inside: at === 'inside', wind, mesh: look.mesh === '1' ? forecast.grid(t) : null, chaser: session.chaser.pos, look, u });
  }

  const RANGES = [['close', 'そば'], ['wide', '広く'], ['all', '全体']];
  function setLook(more) {
    Object.assign(look, more);
    for (const b of $('plans').children) b.setAttribute('aria-pressed', b.value === look.range);
    text($('up'), look.up === 'north' ? '前を上に' : '北を上に');
    text($('mesh'), look.mesh === '1' ? '予報を消す' : '予報を出す');
    $('up').disabled = look.range === 'all'; // 全体は、いつも北が上
    if (session) render();
  }
  $('plans').replaceChildren(
    ...RANGES.map(([value, name]) => {
      const b = document.createElement('button');
      Object.assign(b, { type: 'button', value, textContent: name, onclick: () => setLook({ range: value }) });
      return b;
    }),
  );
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
    session.restart($('scene').value);
  }
  function setVenue() {
    const site = sites[$('venue').value];
    fillSelect($('scene'), scenesOf(site.venue.type));
    session = new Session(site, $('scene').value);
    map.setSite(site, Field);
    text($('provisional'), site.venue.provisional);
    for (const k of Object.values(steady)) k.push(null, session.now); // 前の会場の値と混ぜない
    forecast.open(site.venue, session.now);
  }
  $('venue').onchange = setVenue;
  $('scene').onchange = restart;

  let prev = null;
  let acc = 0;
  let ended = null;
  function loop(ms) {
    requestAnimationFrame(loop);
    acc += prev === null ? 0 : Math.min(0.5, (ms - prev) / 1000);
    prev = ms;
    if (acc < 0.1) return;
    session.step(Math.min(acc, 0.5) * Number($('rate').value));
    acc = 0;
    render();
    if (session.demo.done && session.demo.speed < 0.5) ended ??= session.now;
    else ended = null;
    if (ended !== null && session.now - ended > 10) restart();
  }

  // 画面の試験と撮影で使う
  self.chase = {
    set(venue, scene, seconds, more) {
      $('venue').value = venue;
      setVenue();
      $('scene').value = scene;
      restart();
      session.step(seconds);
      setLook(more || {});
      return Object.fromEntries(['notice', 'speed', 'alt', 'rpm', 'wind', 'gap', 'strip', 'forecast'].map((k) => [k, $(k).textContent.trim()]));
    },
  };

  fillSelect($('venue'), Object.values(Venues));
  setVenue();
  setLook({});
  requestAnimationFrame(loop);
})();
