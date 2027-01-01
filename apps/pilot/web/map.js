// 地図を描く。真上から見た図に、軌跡と自機を重ねる。
(function (root) {
  const { spread, boxAt, contains, hits, overlap, freest } = root.Place;
  const RAD = Math.PI / 180;
  const COLORS = {
    light: { water: '#cfe2ee', land: '#d8cfb6', shore: '#6d6651', grass: '#cfd6b4', strip: '#bdc79c', road: '#f4f1e6', asphalt: '#5b6168', line: '#ffffff', zone: '#7f8c97', fill: '#dfe4e8', trail: '#0a3fa8', mesh: '#7a1f8a', ahead: '#c44a00', aheadFill: '#ffe0c2', old: '#7d9bd0', case: '#ffffff', ink: '#0b0f14', halo: '#ffffff', alert: '#c40018', alertFill: '#f6ccd0' },
    dark: { water: '#10202c', land: '#3a352a', shore: '#a59c80', grass: '#262c1d', strip: '#313a24', road: '#4a4a42', asphalt: '#767d85', line: '#e8ecef', zone: '#8796a3', fill: '#22303b', trail: '#5cc8ff', mesh: '#e3a6f0', ahead: '#ff9a3c', aheadFill: '#55300f', old: '#3d7390', case: '#06090c', ink: '#ffffff', halo: '#06090c', alert: '#ff5a66', alertFill: '#5a1018' },
  };

  const AHEAD = 300; // 「そば」で区域の知らせが出ている間に、自機から前へ見せる距離 [m]【仮】
  // 画面の外の島は、far [m] までの、近い順にmost個だけ方向を出す。縁から文字の大きさのback倍より内へ寄せないと入らないものは、
  // 島がそこにあるように見えるので出さない【仮】
  const ISLES = { far: 10000, most: 2, back: 27 };
  const AIM_STEP = 2; // 島の方向を内へ寄せるときの、1段の長さ [文字の大きさの単位]

  class MapView {
    constructor(canvas) {
      this.canvas = canvas;
      this.g = canvas.getContext('2d');
    }

    setSite(site, field) {
      this.site = site;
      this.field = field;
      this.view = null;
      this.aims = new Place.Keeper(Math.ceil(ISLES.back / AIM_STEP), 5); // 画面の外の島の方向を、どこに出しているか
      this.slot = 0; // パイロンの札の置き場所
      const toXY = site.proj.toXY;
      const a = toXY(site.venue.all.sw);
      const b = toXY(site.venue.all.ne);
      this.all = { x0: a[0], y0: a[1], x1: b[0], y1: b[1] };
      this.wet = new Map(); // 予報の格子の点が、湖の上か
      this.marks = site.venue.landmarks.map((m) => ({ name: m.name, size: m.size, at: toXY(m) }));
      this.pylons = site.venue.pylons.map((m) => ({ name: m.name, at: toXY(m) }));
      if (!site.shore) return;
      this.lake = new Path2D();
      for (const r of site.shore.rings) {
        r.forEach(([x, y], i) => (i ? this.lake.lineTo(x, y) : this.lake.moveTo(x, y)));
        this.lake.closePath();
      }
      this.base = toXY(site.venue.base);
      // 発進位置のまわりは、禁止区域から外す
      this.open = new Path2D();
      this.open.rect(-1e5, -1e5, 2e5, 2e5);
      this.open.arc(...this.base, site.venue.zone.exempt, 0, 7);
      this.areas = new Path2D();
      for (const r of site.areas) {
        r.forEach(([x, y], i) => (i ? this.areas.lineTo(x, y) : this.areas.moveTo(x, y)));
        this.areas.closePath();
      }
    }

    // 斜線の模様。色と大きさが変わったときだけ作る。
    hatch(color, size) {
      const key = color + size;
      if (this.hatchKey !== key) {
        const t = document.createElement('canvas');
        t.width = t.height = size;
        const g = t.getContext('2d');
        g.strokeStyle = color;
        g.lineWidth = size * 0.22;
        g.beginPath();
        for (const d of [-size, 0, size]) {
          g.moveTo(d - size, size * 2); // 模様の外まで引く。端で止めると、継ぎ目で線が欠ける
          g.lineTo(d + size * 2, -size);
        }
        g.stroke();
        this.hatchKey = key;
        this.pattern = this.g.createPattern(t, 'repeat');
      }
      return this.pattern;
    }

    // wを渡すと、画面の端で切れないように内側へ寄せる
    label(text, x, y, size, align = 'center', w = 0, color = this.c.ink) {
      const g = this.g;
      g.font = `700 ${size}px "Hiragino Sans", "Noto Sans JP", sans-serif`;
      const half = g.measureText(text).width / 2 + size * 0.8;
      if (w) x = Math.max(half, Math.min(w - half, x));
      g.textAlign = align;
      g.textBaseline = 'middle';
      g.lineJoin = 'round';
      g.lineWidth = size * 0.3;
      g.strokeStyle = this.c.halo;
      g.strokeText(text, x, y);
      g.fillStyle = color;
      g.fillText(text, x, y);
    }

    // 1コマを描く。inputは次のとおり
    // - now：今の時刻。u：文字の大きさの単位 [px]。look：見せ方の設定（range、up、color、wind、aim）
    // - pos：今の位置。なければnull。dir：今の向き。last：最後に取れた位置と向き。parts：軌跡
    // - wind：測った風。まだ分からなければnull。mesh：予報の格子の風。chaser：追走する人の位置。pins：会場のパイロンの代わりに出す目印
    // - inside：禁止区域の中か。ahead：区域に向かっているときの、入る場所。nearEdge：自機に近い区域の縁を太くするか
    // - showEntry：「そば」で、区域に入る場所まで見えるように広げるか。warned：区域の知らせが出ているか
    // - cover：知らせの帯が、地図の上から隠す高さ [px]。smooth：帯に合わせて地図をずらし、範囲をなめらかに変えるか
    // - atLeast：地図の縦に、最低限入れる距離 [m]
    draw(input) {
      const f = this.frame(input);
      if (!f) return; // 隠れている
      const { g, u } = this;
      const { own, dir, turn, all, look, taken, w, h } = f;
      f.screen();
      g.lineJoin = g.lineCap = 'round';
      if (this.site.shore) this.drawLake(f);
      else this.drawField(f);

      // 名前と印は、先に置いたものを避けて置く。描く順と、takenに足す順には意味がある
      taken.push([w - u * 21, 0, w, f.top + u * 21]); // 北の印
      taken.push([0, f.under, u * 6 + Math.max(u * 14, this.ruler(f) * f.s), f.under + u * 12]); // 距離の目安
      if (f.card) taken.push(f.card);
      if (look.wind === '1') taken.push([w - u * 25, u * 14, w, u * 50]);
      if (f.mesh) this.drawForecast(f); // 測った風や北の印と重なる所には出さない。混ざって読み違えないため
      taken.push([0, h - u * 13, u * 78, h]); // 下の札
      this.drawTrail(f); // 名前とパイロンの印を消さないように、先に描く
      const islands = this.drawIslands(f);
      this.drawPylons(f);
      if (this.base && this.site.shore) this.drawBase(f);
      // 島の方向は、位置が分からないときは出さない。区域の知らせの間も、そちらを見てもらうために出さない
      if (own && look.aim !== '0' && !f.warned) this.drawAims(f, islands);

      if (own && f.entry && Core.dist(own, f.entry) > u * 9) this.drawAhead(own, f.entry); // 短いと、自機に隠れる
      if (own) this.me(own[0], own[1], ((dir ?? 0) - turn) * RAD, u * (all ? 4.4 : 5.5), dir !== null);
      else {
        // 位置がないときは、自機を消して地図を薄くする。最後の位置を、今の位置のように見せない。
        g.fillStyle = look.color === 'dark' ? '#06090cb0' : '#c9ced4c0';
        g.fillRect(0, 0, w, h);
      }
      // 機体と重なるほど引いた地図では、追走する人を出さない
      if (f.chaserAt && (!own || Core.dist(f.chaserAt, own) > u * 7)) this.drawChaser(...f.chaserAt);
      this.drawNorth(w - u * 10, f.top + u * 10, -turn * RAD);
      this.drawScale(f);
      if (f.card) this.drawCard(f);
      if (look.wind === '1') this.drawWind(w - u * 11, u * 31, f.wind, turn);
    }

    // ---- 1コマ分の、範囲と縮尺 ----

    // キャンバスの大きさを、画面に合わせる。隠れていればnull
    fit() {
      const el = this.canvas;
      const r = el.getBoundingClientRect();
      const px = Math.min(2, root.devicePixelRatio || 1);
      const [w, h] = [Math.round(r.width * px), Math.round(r.height * px)];
      if (!w || !h) return null;
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
      }
      return { w, h, px };
    }

    // inputに、描くときに使う値を足す。長さは、どれもキャンバスの点の数
    frame(input) {
      const size = this.fit();
      if (!size) return null;
      const { w, h, px } = size;
      const { last, look, ahead, chaser, pins, pos, smooth, showEntry } = input;
      this.c = COLORS[look.color];
      this.u = input.u * px;
      const cover = input.cover * px;
      const all = look.range === 'all' || !last;
      const north = all || look.up === 'north';
      const turn = north ? 0 : last.dir; // 地図を回す角度
      const close = look.range === 'close';
      const view = all ? this.wholeView(w, h, last) : this.followView({ ...input, w, h, cover }, close, north);
      const [s, oy] = this.glide(close || smooth, view.s, view.oy);
      const ox = w / 2;
      const { center } = view;

      const cos = Math.cos(-turn * RAD);
      const sin = Math.sin(-turn * RAD);
      // 位置 [東, 北] を、画面の点に直す
      const at = ([x, y]) => {
        const dx = x - center[0];
        const dy = y - center[1];
        return [ox + s * (dx * cos + dy * sin), oy - s * (dy * cos - dx * sin)];
      };
      const { g } = this;
      const f = {
        ...input,
        ...{ w, h, s, all, turn, cover, at, taken: [] },
        screen: () => g.setTransform(1, 0, 0, 1, 0, 0),
        // 東をx、北をyのまま描けるようにする
        world: () => g.setTransform(s * cos, s * sin, s * sin, -s * cos, ox - s * (center[0] * cos + center[1] * sin), oy + s * (center[1] * cos - center[0] * sin)),
        top: smooth ? cover : 0, // 北の印を下げる分
        under: (close && showEntry) || smooth ? cover : 0, // 距離の目安を、帯の下に出すために下げる分
        own: pos && at(pos),
        entry: ahead && at(ahead.spot),
        chaserAt: chaser && at(chaser),
        gates: (pins?.length ? pins : this.pylons).map((k) => ({ ...k, q: at(k.at) })),
      };
      // 「全体」では、地図の横が空いているときだけ札を出す。空いていなければ、地図の中の名前に距離を添える
      const room = !all || at([view.box.x0, 0])[0] > this.u * 36;
      f.card = room && look.aim !== '0' && f.gates.length ? this.cardAt(f) : null;
      return f;
    }

    // 「全体」。会場の全部と、外へ出た自機が入るようにする。自機が下に隠れないように、知らせの帯と下の札が出る所を空けておく
    wholeView(w, h, last) {
      const { u } = this;
      const top = u * 23;
      const room = h - top - u * 10;
      const box = Core.cover(this.all, last && last.pos, (u * 7 * (this.all.y1 - this.all.y0)) / room);
      return { box, center: [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2], s: Math.min(w / (box.x1 - box.x0), room / (box.y1 - box.y0)), oy: top + room / 2 };
    }

    // 機体を追う地図。途切れている間は、最後の位置のまま動かさない
    followView({ w, h, cover, last, ahead, chaser, look, atLeast = 0, showEntry }, close, north) {
      const { u } = this;
      const center = last.pos;
      // 「そば」では、追走する人が離れても、下の札に隠れずに入るように、範囲を広げる
      const apart = close && chaser ? Core.dist(last.pos, chaser) : 0;
      const tall = Math.max(this.site.venue.range[look.range], atLeast, Math.min(1000, (apart * h) / Math.max(h * 0.2, h * 0.58 - u * 18)));
      const s = h / tall;
      if (!close || !showEntry) return { center, s, oy: north ? h / 2 : h * (close ? 0.42 : 0.68) }; // 進む向きが上のときは、前を広く取る
      // 「そば」のままでは、区域に入る場所が画面の外か、知らせの帯の下になる。知らせの間だけ、自機を下げて、行き先まで入るように広げる
      const reach = ahead ? Core.dist(last.pos, ahead.spot) * 1.2 : 0;
      const end = h - u * 13; // 下の札の上の端
      const oy = north ? (cover + end) / 2 : Math.max(h * 0.5, end - u * 7);
      return { center, s: Math.min(s, (oy - cover - u * 3) / Math.max(AHEAD, reach)), oy };
    }

    // ---- 名前と印 ----

    // 予報の格子の風。地図を引いて矢印が重なるときは、1つおき、2つおきに間引く
    drawForecast({ mesh, all, s, w, h, at, turn, taken }) {
      const { u } = this;
      const skip = Math.max(1, Math.ceil((u * 6.5) / (s * 5560)));
      const seen = [-u * 4, -u * 4, w + u * 4, h + u * 4];
      for (const k of mesh) {
        if (Math.round(k.lat / 0.05) % skip || Math.round(k.lon / 0.0625) % skip) continue;
        if (all && !this.onLake(k)) continue; // 「全体」では、飛ばない陸の上の分は出さない
        const q = at(this.site.proj.toXY(k));
        if (!contains(seen, q) || taken.some((b) => contains(b, q))) continue;
        if (all) this.drawBreeze(q[0], q[1], k, turn, Math.min(u * 9, s * 5560 * skip));
        else this.drawMesh(q[0], q[1], k, turn);
      }
    }

    // 点のまわりの、幅と高さがどちらも文字の大きさの2k倍の四角
    around(q, k) {
      return boxAt(q, [this.u * k, this.u * k]);
    }

    // 知らせの帯にも、下の札にも隠れていないか
    visible({ w, h, cover }, q) {
      return contains([0, cover, w, h - this.u * 13], q);
    }

    // 名前が避ける、パイロンのひし形と自機
    marksOf(f) {
      const marks = f.gates.filter((k) => this.visible(f, k.q)).map((k) => this.around(k.q, 3));
      return f.own ? [...marks, this.around(f.own, 7)] : marks;
    }

    // 見えている島の名前。名前を出した島の範囲を返す
    drawIslands(f) {
      const { u } = this;
      const { s, w, h, cover, at, all, card, taken } = f;
      const shore = this.site.venue.zone?.shore || 0;
      const marks = this.marksOf(f);
      const islands = [];
      for (const k of this.marks) {
        const q = at(k.at);
        if (!contains([0, 0, w, h], q) || q[1] > h - u * 13) continue; // 下の札に隠れるものは、方向として出す
        const half = [k.name.length * u * 2.3, u * 2.3];
        const round = (k.size + shore) * s; // 島と、まわりの区域の半径
        const drop = round + u * 3.5; // 島と区域が隠れないように、名前を下へ離す
        let spot = [q[0], q[1] + (drop < u * 16 ? drop : 0)];
        if (all) {
          // 島どうしが近く映って名前が重なるので、空いている所へずらす。動く地図では、跳んで見えるのでずらさない
          const aside = half[0] + u * 3;
          spot = freest(q, half, [[0, drop], [0, -drop], [aside, 0], [-aside, 0]], [...taken, ...marks], [0, cover, w, h]).at;
          if (hits(taken, boxAt(spot, half))) continue; // ほかの名前と重なるほど小さく映るときは、先の名前だけにする
        } else if (card && (contains(card, q) || hits([card], boxAt(spot, half)))) spot = this.besideCard(f, q, half, spot[1]);
        this.label(k.name, ...spot, u * 4.6, 'center', w);
        taken.push(boxAt(spot, half));
        islands.push(this.around(q, Math.min(16, round / u))); // 大きく映っているときは、中心のまわりだけにする
      }
      return islands;
    }

    // パイロンの札に隠れる名前を、札の右へ出す。島から離れるときは、三角で島を指す
    besideCard({ card, w }, q, half, y) {
      const { u } = this;
      const behind = contains(card, q);
      if (behind) y = Math.max(card[1] + u * 2.5, Math.min(card[3] - u * 2.5, q[1]));
      const left = Math.min(card[2] + u * 1.5, w - half[0] * 2 - u * 5);
      if (!behind && left + half[0] - q[0] <= u * 6) return [left + half[0], y];
      const mid = [left + u * 2, y];
      this.spike(mid, Math.atan2(q[0] - mid[0], mid[1] - q[1]), -u * 2, u * 4, u * 1.6);
      return [left + half[0] + u * 4.5, y];
    }

    // 見えているパイロン。ひし形で示し、名前を添える
    drawPylons(f) {
      const { g, c, u } = this;
      const { pos, w, h, cover, all, card, taken } = f;
      const marks = this.marksOf(f);
      for (const k of f.gates) {
        const { q } = k;
        if (!this.visible(f, q)) continue;
        g.fillStyle = c.ink;
        g.strokeStyle = c.halo;
        g.lineWidth = u * 0.8;
        g.beginPath();
        [[0, -2.6], [2.6, 0], [0, 2.6], [-2.6, 0]].forEach(([x, y], i) => g[i ? 'lineTo' : 'moveTo'](q[0] + x * u, q[1] + y * u));
        g.closePath();
        g.stroke();
        g.fill();
        const name = all && pos && !card ? `${k.name} ${Core.away(Core.dist(pos, k.at))}` : k.name; // 札があるときは、距離は札に出す
        const half = [spread(name) * u * 2.3 + u, u * 2.6];
        const aside = half[0] + u * 4;
        const steps = [[0, -6], [0, 6], [0, 10], [aside / u, 0], [-aside / u, 0], [aside / u, -5], [-aside / u, -5], [aside / u, 5], [-aside / u, 5], [0, -10], [0, 14], [0, -14]];
        const spot = freest(q, half, steps.map(([x, y]) => [x * u, y * u]), [...taken, ...marks], [0, cover, w, h]);
        // 名前と距離は札にあるので、読めない所へは重ねない。字の1割までが札に隠れるのは、読めるとみなす
        const letters = [half[0] - u, u * 2.3];
        if (card && (all ? spot.cost : overlap([card], boxAt(spot.at, letters)) > 0.4 * letters[0] * letters[1])) continue;
        this.label(name, ...spot.at, u * 4.6);
        taken.push(boxAt(spot.at, half));
      }
      taken.push(...f.gates.filter((k) => this.visible(f, k.q)).map((k) => this.around(k.q, 3)));
    }

    // 画面の外の島の方向。近い順に決めるが、今出しているものを、あとから出るものが押しのけないようにする
    drawAims(f, islands) {
      const { u } = this;
      const { own, pos, w, h, cover, at, look, taken } = f;
      taken.push(this.around(own, 7), ...islands); // 見えている島に、ほかの島の三角と名前を載せない
      if (f.chaserAt) taken.push(this.around(f.chaserAt, 9));
      const box = [u * 1.5, cover + u * 1.5, w - u * 1.5, h - u * 13.5];
      this.marks
        .map((k) => ({ ...k, q: at(k.at), far: Core.dist(pos, k.at) }))
        .filter((k) => k.far < ISLES.far && !this.visible(f, k.q))
        .sort((a, b) => a.far - b.far)
        .slice(0, ISLES.most)
        .sort((a, b) => this.aims.shown(b.name) - this.aims.shown(a.name))
        .forEach((k) => this.drawAim(own, k, box, taken, `${w} ${h} ${look.range} ${look.up}`));
    }

    // プラットホームの絵と名前
    drawBase(f) {
      const [x, y] = f.at(this.base);
      const a = (this.site.venue.base.dir - f.turn) * RAD;
      const u = this.u * (f.all ? 0.6 : 0.9);
      this.drawDeck(x, y, a, u);
      if (!contains([-u * 16, -u * 16, f.w + u * 16, f.h + u * 16], [x, y])) return;
      const size = this.u * 4.8;
      const half = [size * 1.8, size * 0.75];
      const spot = this.besideDeck(f, [x, y], a, u, half);
      this.label(this.site.venue.base.name, ...spot, size);
      f.taken.push(boxAt(spot, half), boxAt([x, y], [u * 9, u * 9]));
    }

    // 上から見た台と通路を、沖へ向けて描く。先端の中央が発進位置。
    // 見分けられるように、実際より大きく描く。地図の縮尺に合わせて大きさは変えない。形は絵で、寸法ではない。
    drawDeck(x, y, a, u) {
      const { g } = this;
      // 沖を上にした図。台は幅12、奥行き9、通路は幅4.4、長さ7
      const shape = () => {
        g.beginPath();
        g.moveTo(-6, 0);
        for (const [px, py] of [[6, 0], [6, 9], [2.2, 9], [2.2, 16], [-2.2, 16], [-2.2, 9], [-6, 9]]) g.lineTo(px, py);
        g.closePath();
      };
      const place = (dx, dy) => {
        g.translate(x + dx * u, y + dy * u);
        g.rotate(a);
        g.scale(u, u);
      };
      // 影。高い台だと分かるように、画面の右下へずらす
      g.save();
      place(1.5, 1.9);
      shape();
      g.fillStyle = '#0b0f1466';
      g.fill();
      g.restore();

      g.save();
      place(0, 0);
      g.lineJoin = 'miter';
      shape();
      g.lineWidth = 2.6;
      g.strokeStyle = this.c.halo;
      g.stroke();
      g.fillStyle = '#f3e3bd';
      g.fill();
      // 板の継ぎ目
      g.beginPath();
      for (const py of [3, 5, 7]) {
        g.moveTo(-6, py);
        g.lineTo(6, py);
      }
      for (const py of [11, 13, 15]) {
        g.moveTo(-2.2, py);
        g.lineTo(2.2, py);
      }
      g.lineWidth = 0.35;
      g.strokeStyle = '#8a6d3a';
      g.stroke();
      shape();
      g.lineWidth = 0.9;
      g.strokeStyle = '#0b0f14';
      g.stroke();
      // 飛び出す先端
      g.beginPath();
      g.moveTo(-6, 0.5);
      g.lineTo(6, 0.5);
      g.lineWidth = 1.7;
      g.strokeStyle = '#c40018';
      g.stroke();
      g.restore();
    }

    // 台の名前の置き場所。飛び出す側と軌跡を避けて、岸の側か、台の横に置く。画面の中へ寄せたうえで、
    // 台、風、北の印、距離の目安、下の札、ほかの名前に重ならない所を選ぶ
    besideDeck({ w, h, taken }, [x, y], a, u, half) {
      const sin = Math.sin(a);
      const cos = Math.cos(a);
      const local = (px, py) => [(px * cos + py * sin) / u, (py * cos - px * sin) / u]; // 画面の向きから、台の図の向きへ
      const onDeck = (px, py) => {
        for (const fx of [-1, -0.5, 0, 0.5, 1]) for (const fy of [-1, 0, 1]) {
          const [lx, ly] = local(px + fx * half[0] - x, py + fy * half[1] - y);
          if (ly > -1 && ly < 17 && Math.abs(lx) < (ly < 10 ? 7 : 3)) return true;
        }
        return false;
      };
      let best = null;
      // [沖へ向かう量, 右へ向かう量, 台の端までの長さ, 台の図での起点]
      for (const [front, side, len, from] of [[-1, 0, 17, 0], [0, 1, 7.5, 4.5], [0, -1, 7.5, 4.5]]) {
        const dx = front * sin + side * cos;
        const dy = side * sin - front * cos;
        const far = len * u + half[0] * Math.abs(dx) + half[1] * Math.abs(dy);
        const px = Math.max(half[0], Math.min(w - half[0], x + dx * far - sin * from * u));
        const py = Math.max(half[1] * 1.3, Math.min(h - half[1] * 1.3, y + dy * far + cos * from * u));
        const bad = (onDeck(px, py) ? 2 : 0) + (hits(taken, boxAt([px, py], half)) ? 1 : 0);
        if (!best || bad < best.bad) best = { bad, spot: [px, py] };
      }
      return best.spot;
    }

    // パイロンの札。画面の中にあるかに関わらず、全部のパイロンの方向と距離を、決まった場所に出す。
    // 三角は、地図の上で、自機から見たパイロンの方向を指す。位置が分からないときは「—」にする
    drawCard({ card: [x0, y0, x1, y1], gates, pos, turn }) {
      const { g, u } = this;
      g.fillStyle = this.c.halo;
      g.strokeStyle = this.c.ink;
      g.lineWidth = u * 0.4;
      g.fillRect(x0, y0, x1 - x0, y1 - y0);
      g.strokeRect(x0, y0, x1 - x0, y1 - y0);
      gates.forEach((k, i) => {
        const y = y0 + u * (0.5 + 11.5 * i);
        if (pos) this.spike([x0 + u * 6.2, y + u * 5.9], (Core.bearing(pos, k.at) - turn) * RAD, -u * 4.4, u * 8.4, u * 2.7);
        this.label(k.name, x0 + u * 12.4, y + u * 3, u * 4.2, 'left');
        this.label(pos ? Core.away(Core.dist(pos, k.at)) : '—', x0 + u * 12.4, y + u * 8.2, u * 6.2, 'left');
      });
    }

    // 画面の外にある島の方向。自機から島へ引いた線の上の、画面の縁に三角を置き、名前と距離を添える。
    // 北の印などと重なるときは、線に沿って内へ寄せる。横へずらすと、方向が違って見えるため。
    drawAim(own, { name, q, far }, box, taken, key) {
      const { u } = this;
      const end = Core.edge(own, q, box);
      if (!end) return;
      const [dx, dy] = end.dir;
      const size = u * 4.6;
      const words = [name, Core.away(far)];
      const half = [(Math.max(...words.map(spread)) * size) / 2 + u * 0.8, size * 1.12];
      const wide = size * 0.4; // 三角の長さは字の大きさと同じ、幅はその0.8倍
      const r = [(Math.abs(dx) * size) / 2 + Math.abs(dy) * wide, (Math.abs(dy) * size) / 2 + Math.abs(dx) * wide];
      // 名前は、三角の手前か、右、左、上、下に置く
      const gap = half[0] * Math.abs(dx) + half[1] * Math.abs(dy) + size / 2 + u;
      const [ax, ay] = [half[0] + r[0] + u, half[1] + r[1] + u * 0.5];
      const sides = [[-dx * gap, -dy * gap], [ax, 0], [-ax, 0], [0, -ay], [0, ay]];
      // 縁からrow段だけ内へ寄せて、名前をside番目の側に置く。空いていなければnull
      const spot = (row, side) => {
        const back = row * u * AIM_STEP;
        if (end.far - back <= u * 9) return null;
        const mid = [end.at[0] - dx * (back + size / 2), end.at[1] - dy * (back + size / 2)];
        const mark = boxAt(mid, r);
        if (hits(taken, mark)) return null;
        const x = Math.max(box[0] + half[0], Math.min(box[2] - half[0], mid[0] + sides[side][0]));
        const y = Math.max(box[1] + half[1], Math.min(box[3] - half[1], mid[1] + sides[side][1]));
        const area = boxAt([x, y], half);
        return hits([...taken, mark], area) ? null : { x, y, mid, mark, area };
      };
      const put = this.aims.choose(name, key, spot, u * 6, performance.now());
      if (!put) return;
      taken.push(put.area, put.mark);
      this.spike(put.mid, Math.atan2(dx, -dy), -size / 2, size, wide);
      this.label(words[0], put.x, put.y - size * 0.56, size);
      this.label(words[1], put.x, put.y + size * 0.56, size);
    }

    // パイロンの札の置き場所。いつもは左上。区域へ向かっていて、入る場所か自機が札の裏になるなら、右か左下へ移し、
    // 知らせが終わるまでそこに置く。どこも空いていなければ、区域を見せるためにnullを返す
    cardAt({ own, entry, under, cover, look, gates, w, h }) {
      const { u } = this;
      const top = Math.max(under + u * 13, cover + u * 1.5); // 知らせの帯の下になる分は下げる。距離の目安は帯に隠れる
      const tall = u * (1 + 11.5 * gates.length);
      const place = (x, y) => [x, y, x + u * 37, y + tall];
      const slots = [place(u * 2, top), look.wind !== '1' && place(w - u * 39, Math.max(top, cover + u * 21)), place(u * 2, h - u * 13.5 - tall)];
      if (!entry || !own) this.slot = 0;
      else {
        const avoid = [this.around(entry, 5), this.around(own, 6)];
        const free = (b) => !!b && b[1] >= top && !hits(avoid, b);
        if (!free(slots[this.slot])) this.slot = slots.findIndex(free);
      }
      return slots[this.slot] || null;
    }

    // 方向を指す細い三角。正三角形に近いと、どの角が先か分からないので、細長くする。
    // aは上から右回りの角度 [rad]。上を向けたとき、先は点のtopだけ下、長さはlong、幅はwideの2倍
    spike([x, y], a, top, long, wide) {
      const g = this.g;
      g.save();
      g.translate(x, y);
      g.rotate(a);
      g.beginPath();
      g.moveTo(0, top);
      g.lineTo(wide, top + long);
      g.lineTo(-wide, top + long);
      g.closePath();
      g.lineWidth = this.u * 1.2;
      g.strokeStyle = this.c.halo;
      g.stroke();
      g.fillStyle = this.c.ink;
      g.fill();
      g.restore();
    }

    // 軌跡。2分より前に通った分は、細く薄い線にする。来た道を戻るときに、どちらが今の跡か分かるように。
    // 「全体」では、全部を同じ濃さで出す
    drawTrail({ parts, at, own, all, now }) {
      const g = this.g;
      const since = all ? -Infinity : now - 120;
      const wide = all ? 1.6 : 2.4;
      const old = new Path2D();
      const fresh = new Path2D();
      const near = this.u * 0.8; // 画面の上でほとんど動かない点は省く。長く飛んでも、描く時間を増やさないため。
      parts.forEach((part, k) => {
        let path = null;
        let x, y;
        part.forEach((p, i) => {
          const q = at(p);
          const next = p[2] >= since ? fresh : old;
          if (path && next === path && i < part.length - 1 && Math.abs(q[0] - x) + Math.abs(q[1] - y) < near) return;
          if (path && next === path) path.lineTo(...q);
          else {
            if (path) path.lineTo(...q);
            next.moveTo(...q);
            path = next;
          }
          [x, y] = q;
        });
        if (own && k === parts.length - 1) path.lineTo(...own);
      });
      const line = (path, color, size) => {
        g.strokeStyle = this.c.case;
        g.lineWidth = this.u * (size + 1.4);
        g.stroke(path);
        g.strokeStyle = color;
        g.lineWidth = this.u * size;
        g.stroke(path);
      };
      line(old, this.c.old, wide * 0.6);
      line(fresh, this.c.trail, wide);
    }

    // このまま進むと区域に入る場所まで、点線と×で示す
    drawAhead(a, b) {
      const g = this.g;
      const u = this.u;
      const k = u * 2.4;
      for (const [color, size] of [[this.c.halo, 3.2], [this.c.ahead, 1.8]]) {
        g.strokeStyle = color;
        g.lineWidth = u * size;
        g.setLineDash([u * 3, u * 3.4]);
        g.beginPath();
        g.moveTo(...a);
        g.lineTo(...b);
        g.stroke();
        g.setLineDash([]);
        g.beginPath();
        g.moveTo(b[0] - k, b[1] - k);
        g.lineTo(b[0] + k, b[1] + k);
        g.moveTo(b[0] + k, b[1] - k);
        g.lineTo(b[0] - k, b[1] + k);
        g.stroke();
      }
    }

    drawChaser(x, y) {
      const g = this.g;
      const u = this.u;
      g.beginPath();
      g.arc(x, y, u * 2.2, 0, 7);
      g.lineWidth = u * 2.6;
      g.strokeStyle = this.c.halo;
      g.stroke();
      g.lineWidth = u * 1.2;
      g.strokeStyle = this.c.ink;
      g.stroke();
      this.label('自分', x, y + u * 6, u * 4.6);
    }

    // 自機。向きが分からないときは丸にする。
    me(x, y, a, s, known) {
      const g = this.g;
      g.save();
      g.translate(x, y);
      g.rotate(a);
      g.beginPath();
      if (known) {
        g.moveTo(0, -s * 1.25);
        g.lineTo(s * 0.9, s * 0.9);
        g.lineTo(0, s * 0.45);
        g.lineTo(-s * 0.9, s * 0.9);
        g.closePath();
      } else g.arc(0, 0, s * 0.7, 0, 7);
      g.lineWidth = s * 0.5;
      g.strokeStyle = this.c.halo;
      g.stroke();
      g.fillStyle = this.c.ink;
      g.fill();
      g.restore();
    }

    drawNorth(x, y, a) {
      const { u } = this;
      this.spike([x, y], a, -u * 9.2, u * 5.6, u * 1.9);
      this.label('北', x, y, u * 4.6);
    }

    // 風。矢印は、吹いていく向きを地図の向きに合わせて指す。弱いときと、まだ分からないときは矢印を出さない。
    drawWind(x, y, wind, turn) {
      const g = this.g;
      const u = this.u;
      const n = wind && Math.round(wind.speed);
      const clear = Core.windClear(wind);
      if (clear) {
        g.save();
        g.translate(x, y);
        g.rotate((wind.to - turn) * RAD);
        g.beginPath();
        g.moveTo(0, u * 6);
        g.lineTo(0, -u * 3);
        g.moveTo(-u * 3.4, -u * 1.6);
        g.lineTo(0, -u * 6);
        g.lineTo(u * 3.4, -u * 1.6);
        for (const [color, size] of [[this.c.halo, 3.8], [this.c.ink, 1.8]]) {
          g.strokeStyle = color;
          g.lineWidth = u * size;
          g.stroke();
        }
        g.restore();
      }
      this.label(`風 ${wind ? n : '—'}`, x, y + u * (clear ? 10.5 : 0), u * 7);
    }

    // 「そば」の広さと自機の位置を、0.3秒ほどかけて変える。急に跳ぶと、どこを見ていたか分からなくなるため。
    glide(on, s, oy) {
      const ms = performance.now();
      const old = this.view;
      if (on && old && ms - old.ms < 1000) {
        const k = 1 - Math.exp((old.ms - ms) / 150);
        s = old.s * (s / old.s) ** k;
        oy = old.oy + (oy - old.oy) * k;
      }
      this.view = on ? { s, oy, ms } : null;
      return [s, oy];
    }

    onLake(k) {
      if (!this.site.shore) return true;
      const key = `${k.lat} ${k.lon}`;
      if (!this.wet.has(key)) this.wet.set(key, this.site.shore.signed(this.site.proj.toXY(k)) > 0);
      return this.wet.get(key);
    }

    // 「全体」の予報。地図と軌跡の邪魔をしないように、薄く細い矢印だけにする。強いほど長く、濃くする。
    // fullは、いちばん長い矢印の長さ。隣の点の矢印と重ならない長さにする
    drawBreeze(x, y, { speed, to }, turn, full) {
      const g = this.g;
      const u = this.u;
      const len = (full * Math.min(1, 0.15 + speed / 6)) / 2;
      const head = Math.min(u * 1.3, len * 0.9);
      g.save();
      g.translate(x, y);
      g.rotate((to - turn) * RAD);
      g.globalAlpha = Math.min(0.9, 0.42 + speed * 0.09);
      g.strokeStyle = this.c.mesh;
      g.lineWidth = u * 0.7;
      g.beginPath();
      if (speed >= 0.5) {
        g.moveTo(0, len);
        g.lineTo(0, -len);
        g.moveTo(-head, -len + head);
        g.lineTo(0, -len);
        g.lineTo(head, -len + head);
      } else g.arc(0, 0, u * 0.3, 0, 7);
      g.stroke();
      g.restore();
    }

    // 予報の格子の1点。測った風と間違えないように、色を変えて細くする。矢印は強いほど長い。
    drawMesh(x, y, { speed, to }, turn) {
      const g = this.g;
      const u = this.u;
      const n = Math.round(speed);
      const len = u * Math.min(6, 2.2 + speed * 0.7);
      g.save();
      g.translate(x, y);
      g.rotate((to - turn) * RAD);
      g.beginPath();
      if (n) {
        g.moveTo(0, len);
        g.lineTo(0, -len);
        g.moveTo(-u * 1.8, -len + u * 2);
        g.lineTo(0, -len);
        g.lineTo(u * 1.8, -len + u * 2);
      } else g.arc(0, 0, u * 0.4, 0, 7);
      for (const [color, size] of [[this.c.halo, 2.2], [this.c.mesh, 0.9]]) {
        g.strokeStyle = color;
        g.lineWidth = u * size;
        g.stroke();
      }
      g.restore();
      // 数字は、矢印と重ならない横に置く
      const a = (to - turn) * RAD;
      const k = Math.cos(a) >= 0 ? 1 : -1;
      this.label(String(n), x + Math.cos(a) * k * u * 3.6, y + Math.sin(a) * k * u * 3.6, u * 4.2, 'center', 0, this.c.mesh);
    }

    // 距離の目安の長さ [m]。画面の高さの3割に収まる、切りのよい長さにする
    ruler({ s, h }) {
      const max = Math.min(h * 0.3, this.u * 32) / s;
      return [5000, 2000, 1000, 500, 200, 100, 50, 20, 10].find((d) => d <= max) || 10;
    }

    drawScale(f) {
      const { g, u } = this;
      const { s } = f;
      const len = this.ruler(f);
      const x = u * 4;
      const y = f.under + u * 5;
      const line = () => {
        g.beginPath();
        g.moveTo(x, y - u * 1.6);
        g.lineTo(x, y);
        g.lineTo(x + len * s, y);
        g.lineTo(x + len * s, y - u * 1.6);
        g.stroke();
      };
      g.strokeStyle = this.c.halo;
      g.lineWidth = u * 2;
      line();
      g.strokeStyle = this.c.ink;
      g.lineWidth = u * 0.9;
      line();
      this.label(len >= 1000 ? `${len / 1000} km` : `${len} m`, x, y + u * 4, u * 4.6, 'left');
    }

    drawLake({ world, screen, inside, entry, own, nearEdge, s, w, h }) {
      const g = this.g;
      const c = this.c;
      const u = this.u;
      g.fillStyle = c.land;
      g.fillRect(0, 0, w, h);
      world();
      g.fillStyle = c.water;
      g.fill(this.lake, 'evenodd');
      this.drawZone(inside ? 'alert' : 'zone', s);
      // 入る場所のまわりの区域だけを橙にする。どこに入るのかが分かるように。近いだけのときは、自機のまわりの縁を太くする
      for (const [q, tone] of [[nearEdge && own, 'near'], [entry, 'ahead']]) {
        if (!q) continue;
        g.save();
        screen();
        g.beginPath();
        g.arc(...q, Math.max(u * 12, 500 * s), 0, 7);
        g.clip();
        world();
        this.drawZone(tone, s);
        g.restore();
      }
      world();
      g.strokeStyle = c.shore;
      g.lineWidth = (u * 0.6) / s;
      g.stroke(this.lake);
      screen();
    }

    // 禁止区域：湖岸から決めた距離の帯と、多角形。toneは色で、ふだんは灰色（zone）にする。
    drawZone(tone, s) {
      const g = this.g;
      const c = this.c;
      const u = this.u;
      const m = this.site.venue.zone.shore;
      const near = tone === 'near';
      const edge = near ? c.ink : c[tone];
      const fill = near || tone === 'zone' ? c.fill : c[`${tone}Fill`];
      g.save();
      g.clip(this.lake, 'evenodd');
      g.clip(this.open, 'evenodd');
      g.strokeStyle = edge;
      g.lineWidth = 2 * m + (u * (near ? 5 : 1.6)) / s;
      g.stroke(this.lake);
      g.strokeStyle = fill;
      g.lineWidth = 2 * m;
      g.stroke(this.lake);
      // 斜線は地図に貼り付ける。画面に貼ると、向きが変わるたびに区域の中を流れて見える。
      // 間隔も、切りのよい長さ [m] の段階だけで変える。縮尺に合わせて少しずつ変えると、地図を広げる間に流れて見える。
      const size = Math.max(6, Math.round(u * 4));
      const p = this.hatch(near ? c.zone : c[tone], size);
      const ten = 10 ** Math.floor(Math.log10(size / s));
      const k = ([1, 2, 5, 10].find((x) => x * ten >= (size / s) * 0.75) * ten) / size;
      p.setTransform(new DOMMatrix([k, 0, 0, k, 0, 0]));
      g.strokeStyle = p;
      g.stroke(this.lake);
      g.restore();
      g.save();
      g.clip(this.lake, 'evenodd');
      for (const color of [fill, p]) {
        g.fillStyle = color;
        g.fill(this.areas);
      }
      g.strokeStyle = edge;
      g.lineWidth = (u * (near ? 2.5 : 0.8)) / s;
      g.stroke(this.areas);
      g.restore();
    }

    drawField({ world, screen, w, h }) {
      const g = this.g;
      const c = this.c;
      g.fillStyle = c.grass;
      g.fillRect(0, 0, w, h);
      world();
      const fill = (rings, color) => {
        g.beginPath();
        for (const r of rings) {
          r.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
          g.closePath();
        }
        g.fillStyle = color;
        g.fill('evenodd');
      };
      for (const p of this.field.water) fill(p, c.water);
      for (const p of this.field.strip) fill(p, c.strip);
      g.strokeStyle = c.road;
      for (const r of this.field.roads) {
        g.beginPath();
        for (let i = 1; i + 1 < r.length; i += 2) g.lineTo(r[i], r[i + 1]);
        g.lineWidth = r[0];
        g.stroke();
      }
      const run = this.site.venue.runway;
      const a = this.site.proj.toXY(run.north);
      const b = this.site.proj.toXY(run.south);
      const dir = Core.bearing(a, b);
      const length = Core.dist(a, b);
      const side = (d, x) => Core.move(Core.move(a, dir, d), dir + 90, x);
      const bar = (d0, d1, x0, x1, color) => fill([[side(d0, x0), side(d1, x0), side(d1, x1), side(d0, x1)]], color);
      const half = run.width / 2;
      bar(0, length, -half, half, c.asphalt);
      for (let d = 10; d < length - 20; d += 40) bar(d, d + 22, -0.5, 0.5, c.line);
      bar(0, length, -half, -half + 0.8, c.line);
      bar(0, length, half - 0.8, half, c.line);
      bar(0, 3, -half, half, c.line);
      bar(length - 3, length, -half, half, c.line);
      bar(run.half - 1.5, run.half + 1.5, -half, half, c.line); // 半分の位置
      screen();
    }
  }

  root.MapView = MapView;
})(self);
