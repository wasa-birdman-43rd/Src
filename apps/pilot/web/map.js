// 地図を描く。真上から見た図に、軌跡と自機を重ねる。
(function (root) {
  const RAD = Math.PI / 180;
  const COLORS = {
    light: { water: '#cfe2ee', land: '#d8cfb6', shore: '#6d6651', grass: '#cfd6b4', strip: '#bdc79c', road: '#f4f1e6', asphalt: '#5b6168', line: '#ffffff', zone: '#7f8c97', fill: '#dfe4e8', trail: '#0a3fa8', mesh: '#7a1f8a', ahead: '#c44a00', aheadFill: '#ffe0c2', old: '#7d9bd0', case: '#ffffff', ink: '#0b0f14', halo: '#ffffff', alert: '#c40018', alertFill: '#f6ccd0' },
    dark: { water: '#10202c', land: '#3a352a', shore: '#a59c80', grass: '#262c1d', strip: '#313a24', road: '#4a4a42', asphalt: '#767d85', line: '#e8ecef', zone: '#8796a3', fill: '#22303b', trail: '#5cc8ff', mesh: '#e3a6f0', ahead: '#ff9a3c', aheadFill: '#55300f', old: '#3d7390', case: '#06090c', ink: '#ffffff', halo: '#06090c', alert: '#ff5a66', alertFill: '#5a1018' },
  };

  const AHEAD = 300; // 「そば」で区域の知らせが出ている間に、自機から前へ見せる距離 [m]【仮】
  // 画面の外の島は、far [m] までの、近い順にmost個だけ方向を出す。縁から文字の大きさのback倍より内へ寄せないと入らないものは、
  // 島がそこにあるように見えるので出さない【仮】
  const ISLES = { far: 10000, most: 2, back: 27 };
  const STEADY = 1000; // 島の方向を、出し直すか、よりよい所へ移すまでに、空いたままでいる時間 [ms]【仮】
  // 文字の並びの、およその幅。字の大きさを1とする
  const spread = (text) => [...text].reduce((n, c) => n + (c < '\u0100' ? 0.6 : 1), 0);
  // 四角 [左, 上, 右, 下] が、どれかと重なるか
  const hits = (list, x0, y0, x1, y1) => list.some((t) => x1 > t[0] && x0 < t[2] && y1 > t[1] && y0 < t[3]);
  // 四角が、ほかの四角と重なる広さの合計
  const overlap = (list, x0, y0, x1, y1) => list.reduce((n, t) => n + Math.max(0, Math.min(x1, t[2]) - Math.max(x0, t[0])) * Math.max(0, Math.min(y1, t[3]) - Math.max(y0, t[1])), 0);

  class MapView {
    constructor(canvas) {
      this.canvas = canvas;
      this.g = canvas.getContext('2d');
    }

    setSite(site, field) {
      this.site = site;
      this.field = field;
      this.view = null;
      this.aims = {}; // 画面の外の島の方向を、どこに出しているか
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
      for (const r of site.venue.zone.areas) {
        r.map(toXY).forEach(([x, y], i) => (i ? this.areas.lineTo(x, y) : this.areas.moveTo(x, y)));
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

    // posは今の位置（なければnull）、dirは今の向き、lastは最後に取れた位置と向き、partsは軌跡、
    // nowは今の時刻、windは風（まだ分からなければnull）、meshは予報の格子の風、chaserは追走する人の位置、aheadは区域に向かっているときの入る場所、pinsは会場のパイロンの代わりに出す目印、insideは禁止区域の中か、nearは区域の縁を太くして近いことを知らせるか、smoothは範囲をなめらかに変えるか、alertは区域の知らせに合わせて範囲を変えるか、busyは区域の知らせが出ているか、coverは知らせの帯が上から隠す高さ [px]、tallは地図の縦に最低限入れる距離 [m]、uは文字の大きさの単位
    draw({ now, pos, dir, last, parts, inside, near, smooth, wind, mesh, chaser, ahead, pins, alert, busy, cover = 0, tall: least = 0, look, u }) {
      const el = this.canvas;
      const r = el.getBoundingClientRect();
      const px = Math.min(2, root.devicePixelRatio || 1);
      const w = Math.round(r.width * px);
      const h = Math.round(r.height * px);
      if (!w || !h) return;
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
      }
      const g = this.g;
      const c = (this.c = COLORS[look.color]);
      this.u = u *= px;
      cover *= px;
      const all = look.range === 'all' || !last;
      const north = all || look.up === 'north';
      const turn = north ? 0 : last.dir;
      // 全体では、知らせの帯と下の札が出る所を空けておく。自機が下に隠れないため。
      const top = all ? u * 23 : 0;
      const room = all ? h - top - u * 10 : h;
      const box = Core.cover(this.all, last && last.pos, (u * 7 * (this.all.y1 - this.all.y0)) / room);
      const center = all ? [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2] : last.pos; // 途切れている間は、最後の位置のまま動かさない
      // 「そば」では、追走する人が離れても、下の札に隠れずに入るように、範囲を広げる
      const close = look.range === 'close';
      const apart = close && chaser && last ? Core.dist(last.pos, chaser) : 0;
      const tall = Math.max(this.site.venue.range[look.range], least, Math.min(1000, (apart * h) / Math.max(h * 0.2, h * 0.58 - u * 18)));
      let s = all ? Math.min(w / (box.x1 - box.x0), room / (box.y1 - box.y0)) : h / tall;
      const ox = w / 2;
      let oy = north ? top + room / 2 : h * (close ? 0.42 : 0.68); // 進む向きが上のときは、前を広く取る
      if (close && alert) {
        // 「そば」のままでは、区域に入る場所が画面の外か、知らせの帯の下になる。知らせの間だけ、自機を下げて、行き先まで入るように広げる
        const ahead1 = ahead && last ? Core.dist(last.pos, ahead.at) * 1.2 : 0;
        const end = h - u * 13; // 下の札の上の端
        oy = north ? (cover + end) / 2 : Math.max(h * 0.5, end - u * 7);
        s = Math.min(s, (oy - cover - u * 3) / Math.max(AHEAD, ahead1));
      }
      const under = (close && alert) || smooth ? cover : 0; // 距離の目安を、帯の下に出す
      [s, oy] = this.glide(close || smooth, s, oy);
      const cos = Math.cos(-turn * RAD);
      const sin = Math.sin(-turn * RAD);
      const at = ([x, y]) => {
        const dx = x - center[0];
        const dy = y - center[1];
        return [ox + s * (dx * cos + dy * sin), oy - s * (dy * cos - dx * sin)];
      };
      const screen = () => g.setTransform(1, 0, 0, 1, 0, 0);
      // 東をx、北をyのまま描けるようにする
      const world = () => g.setTransform(s * cos, s * sin, s * sin, -s * cos, ox - s * (center[0] * cos + center[1] * sin), oy + s * (center[1] * cos - center[0] * sin));

      screen();
      g.lineJoin = g.lineCap = 'round';
      if (this.site.shore) this.drawLake(world, screen, inside, ahead && at(ahead.at), near && pos && at(pos), s, w, h);
      else this.drawField(world, screen, s, w, h);

      // 測った風、北の印、距離の目安と重なる所には、予報を出さない。混ざって読み違えないため。
      const taken = [[w - u * 21, 0, w, (smooth ? cover : 0) + u * 21], [0, under, u * 6 + Math.max(u * 14, this.ruler(s, h) * s), under + u * 12]];
      // パイロンの札。「全体」では、地図の横が空いているときだけ出す。空いていなければ、地図の中の名前に距離を添える
      const gates = pins?.length ? pins : this.pylons;
      const lift = Math.max(under + u * 13, cover + u * 1.5); // 知らせの帯の下になる分は下げる。距離の目安は帯に隠れる
      const own = pos && at(pos);
      const around = ([x, y], k) => [x - u * k, y - u * k, x + u * k, y + u * k];
      const card = (!all || at([box.x0, 0])[0] > u * 36) && look.aim !== '0' && gates.length ? this.cardAt(lift, u * (1 + 11.5 * gates.length), ahead && own ? [around(at(ahead.at), 5), around(own, 6)] : null, cover, look.wind === '1', w, h) : null;
      if (card) taken.push(card);
      const behind = ([x, y]) => !!card && x > card[0] && x < card[2] && y > card[1] && y < card[3];
      if (look.wind === '1') taken.push([w - u * 25, u * 14, w, u * 50]);
      // 地図を引いて矢印が重なるときは、1つおき、2つおきに間引く
      const skip = Math.max(1, Math.ceil((u * 6.5) / (s * 5560)));
      for (const k of mesh || []) {
        if (Math.round(k.lat / 0.05) % skip || Math.round(k.lon / 0.0625) % skip) continue;
        if (all && !this.onLake(k)) continue; // 「全体」では、飛ばない陸の上の分は出さない
        const q = at(this.site.proj.toXY(k));
        if (taken.some(([x0, y0, x1, y1]) => q[0] > x0 && q[0] < x1 && q[1] > y0 && q[1] < y1)) continue;
        if (q[0] > -u * 4 && q[0] < w + u * 4 && q[1] > -u * 4 && q[1] < h + u * 4) {
          if (all) this.drawBreeze(q[0], q[1], k, turn, Math.min(u * 9, s * 5560 * skip));
          else this.drawMesh(q[0], q[1], k, turn);
        }
      }
      // ここから先は、プラットホームの名前を置くときに避ける所。下の札と、ほかの名前
      taken.push([0, h - u * 13, u * 78, h]);

      // 軌跡。名前とパイロンの印を消さないように、先に描く
      this.drawTrail(parts, at, own, all ? -Infinity : now - 120, all ? 1.6 : 2.4); // 全体では、全部を同じ濃さで出す

      const named = (x, y, name) => taken.push([x - name.length * u * 2.3, y - u * 2.3, x + name.length * u * 2.3, y + u * 2.3]);
      const hidden = cover; // 知らせの帯の下になる所
      const seen = ([x, y]) => x > 0 && x < w && y > hidden && y < h - u * 13;
      const shown = gates.map((k) => ({ ...k, q: at(k.at) })).filter((k) => seen(k.q));
      // 名前は、全部のひし形と自機を避けて置く
      const blocks = [...shown.map((k) => around(k.q, 3)), ...(own ? [around(own, 7)] : [])];
      const islands = [];
      for (const k of this.marks) {
        const q = at(k.at);
        if (q[1] > h - u * 13) continue; // 下の札に隠れる。方向として出す
        const drop = (k.size + (this.site.venue.zone?.shore || 0)) * s + u * 3.5; // 島と区域が隠れないように、名前を下へ離す
        if (q[0] > 0 && q[0] < w && q[1] > 0 && q[1] < h) {
          const half = k.name.length * u * 2.3;
          let [x, y] = [q[0], q[1] + (drop < u * 16 ? drop : 0)];
          if (!all && (behind(q) || (card && hits([card], x - half, y - u * 2.3, x + half, y + u * 2.3)))) {
            // パイロンの札に隠れる名前は、札の右へ出す。島から離れるときは、三角で島を指す
            if (behind(q)) y = Math.max(card[1] + u * 2.5, Math.min(card[3] - u * 2.5, q[1]));
            const right = Math.min(card[2] + u * 1.5, w - half * 2 - u * 5);
            const apart = behind(q) || right + half - q[0] > u * 6;
            x = right + half + (apart ? u * 4.5 : 0);
            if (apart) {
              const mid = [right + u * 2, y];
              g.save();
              g.translate(...mid);
              g.rotate(Math.atan2(q[0] - mid[0], mid[1] - q[1]));
              this.spike(-u * 2, u * 4, u * 1.6);
              g.restore();
            }
          }
          // 「全体」では、島どうしが近く映って名前が重なるので、空いている所へずらす。動く地図では、跳んで見えるのでずらさない
          if (all) ({ x, y } = this.freest(q, [half, u * 2.3], [[0, drop / u], [0, -drop / u], [half / u + 3, 0], [-half / u - 3, 0]], [...taken, ...blocks], hidden, w, h));
          if (all && hits(taken, x - half, y - u * 2.3, x + half, y + u * 2.3)) continue; // ほかの名前と重なるほど小さく映るときは、先の名前だけにする
          this.label(k.name, x, y, u * 4.6, 'center', w);
          named(x, y, k.name);
          // 見えている島に、ほかの島の三角と名前を載せない。大きく映っているときは、中心のまわりだけを空ける
          const wide = Math.min(16, (k.size + (this.site.venue.zone?.shore || 0)) * s / u);
          islands.push(around(q, wide));
        }
      }

      // パイロン。ひし形で示す
      for (const k of shown) {
        const { q } = k;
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
        const beside = half[0] + u * 4;
        const side = beside / u;
        const { x, y, cost } = this.freest(q, half, [[0, -6], [0, 6], [0, 10], [side, 0], [-side, 0], [side, -5], [-side, -5], [side, 5], [-side, 5], [0, -10], [0, 14], [0, -14]], [...taken, ...blocks], hidden, w, h);
        if (all && card && cost) continue; // 名前と距離は札にあるので、読めない所へは重ねない
        this.label(name, x, y, u * 4.6);
        taken.push([x - half[0], y - half[1], x + half[0], y + half[1]]);
      }
      taken.push(...shown.map((k) => around(k.q, 3)));

      if (this.base && this.site.shore) this.drawBase(at(this.base), (this.site.venue.base.dir - turn) * RAD, all ? 0.6 : 0.9, w, h, taken);

      // 画面の外の島の方向。位置が分からないときは、方向も分からないので出さない。区域の知らせの間は、そちらを見てもらうために出さない
      if (own && look.aim !== '0' && !busy) {
        taken.push(around(own, 7), ...islands);
        if (chaser) taken.push(around(at(chaser), 9));
        const box = [u * 1.5, hidden + u * 1.5, w - u * 1.5, h - u * 13.5];
        this.marks
          .map((k) => ({ ...k, q: at(k.at), far: Core.dist(pos, k.at) }))
          .filter((k) => k.far < ISLES.far && !seen(k.q))
          .sort((a, b) => a.far - b.far)
          .slice(0, ISLES.most)
          .sort((a, b) => !!this.aims[b.name]?.shown - !!this.aims[a.name]?.shown) // 今出しているものを、あとから出るものが押しのけないようにする
          .forEach((k) => this.drawAim(own, k, box, taken, `${w} ${h} ${look.range} ${look.up}`));
      }

      if (own && ahead && Core.dist(own, at(ahead.at)) > u * 9) this.drawAhead(own, at(ahead.at)); // 短いと、自機に隠れる
      if (own) this.me(own[0], own[1], ((dir ?? 0) - turn) * RAD, u * (all ? 4.4 : 5.5), dir !== null);
      else {
        // 位置がないときは、自機を消して地図を薄くする。最後の位置を、今の位置のように見せない。
        g.fillStyle = look.color === 'dark' ? '#06090cb0' : '#c9ced4c0';
        g.fillRect(0, 0, w, h);
      }
      if (chaser) {
        const q = at(chaser);
        // 機体と重なるほど引いた地図では出さない
        if (!own || Math.hypot(q[0] - own[0], q[1] - own[1]) > u * 7) this.drawChaser(...q);
      }
      this.drawNorth(w - u * 10, (smooth ? cover : 0) + u * 10, -turn * RAD);
      this.drawScale(s, h, under);
      if (card) this.drawGates(card, gates, pos, turn);
      if (look.wind === '1') this.drawWind(w - u * 11, u * 31, wind, turn);
    }

    // プラットホーム。上から見た台と通路を、沖へ向けて描く。先端の中央が発進位置。
    // 見分けられるように、実際より大きく描く。地図の縮尺に合わせて大きさは変えない。形は絵で、寸法ではない。
    drawBase([x, y], a, k, w, h, taken) {
      const g = this.g;
      const u = this.u * k;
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

      const r = u * 16;
      if (x < -r || x > w + r || y < -r || y > h + r) return;
      // 名前は、飛び出す側と軌跡を避けて、岸の側か、台の横に置く。画面の中へ寄せたうえで、
      // 台、風、北の印、距離の目安、下の札、ほかの名前に重ならない所を選ぶ
      const size = this.u * 4.8;
      const half = [size * 1.8, size * 0.75];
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
        const hit = taken.some(([x0, y0, x1, y1]) => px + half[0] > x0 && px - half[0] < x1 && py + half[1] > y0 && py - half[1] < y1);
        const bad = (onDeck(px, py) ? 2 : 0) + (hit ? 1 : 0);
        if (!best || bad < best.bad) best = { bad, px, py };
      }
      this.label(this.site.venue.base.name, best.px, best.py, size);
      taken.push([best.px - half[0], best.py - half[1], best.px + half[0], best.py + half[1]], [x - u * 9, y - u * 9, x + u * 9, y + u * 9]);
    }

    // パイロンの札。画面の中にあるかに関わらず、全部のパイロンの方向と距離を、決まった場所に出す。
    // 三角は、地図の上で、自機から見たパイロンの方向を指す。位置が分からないときは「—」にする
    drawGates([x0, y0, x1, y1], gates, pos, turn) {
      const g = this.g;
      const { u } = this;
      g.fillStyle = this.c.halo;
      g.strokeStyle = this.c.ink;
      g.lineWidth = u * 0.4;
      g.fillRect(x0, y0, x1 - x0, y1 - y0);
      g.strokeRect(x0, y0, x1 - x0, y1 - y0);
      gates.forEach((k, i) => {
        const y = y0 + u * (0.5 + 11.5 * i);
        if (pos) {
          g.save();
          g.translate(x0 + u * 6.2, y + u * 5.9);
          g.rotate((Core.bearing(pos, k.at) - turn) * RAD);
          this.spike(-u * 4.4, u * 8.4, u * 2.7);
          g.restore();
        }
        this.label(k.name, x0 + u * 12.4, y + u * 3, u * 4.2, 'left');
        this.label(pos ? Core.away(Core.dist(pos, k.at)) : '—', x0 + u * 12.4, y + u * 8.2, u * 6.2, 'left');
      });
    }

    // 画面の外にある島の方向。自機から島へ引いた線の上の、画面の縁に三角を置き、名前と距離を添える。
    // 北の印などと重なるときは、線に沿って内へ寄せる。横へずらすと、方向が違って見えるため。
    drawAim(own, { name, q, far }, box, taken, key) {
      const g = this.g;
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
      // 縁からback段だけ内へ寄せて、名前をside番目の側に置く。空いていなければnull
      const spot = (back, side) => {
        const far = back * u * 2;
        if (back * 2 >= ISLES.back || end.far - far <= u * 9) return null;
        const mid = [end.at[0] - dx * (far + size / 2), end.at[1] - dy * (far + size / 2)];
        const mark = [mid[0] - r[0], mid[1] - r[1], mid[0] + r[0], mid[1] + r[1]];
        if (hits(taken, ...mark)) return null;
        const x = Math.max(box[0] + half[0], Math.min(box[2] - half[0], mid[0] + sides[side][0]));
        const y = Math.max(box[1] + half[1], Math.min(box[3] - half[1], mid[1] + sides[side][1]));
        const area = [x - half[0], y - half[1], x + half[0], y + half[1]];
        return hits([...taken, mark], ...area) ? null : { back, side, mid, mark, x, y, area };
      };
      const put = this.settle(name, key, spot);
      if (!put) return;
      const { mid, mark, x, y, area } = put;
      taken.push(area, mark);
      g.save();
      g.translate(...mid);
      g.rotate(Math.atan2(dx, -dy));
      this.spike(-size / 2, size, wide);
      g.restore();
      this.label(words[0], x, y - size * 0.56, size);
      this.label(words[1], x, y + size * 0.56, size);
    }

    // 島の方向の置き場所を決める。置いた所が空いている間は動かさない。使えなくなったら、すぐ近くへ移すか、消す。
    // 離れた所へ移すのと、消したものを出すのは、そこがしばらく空いていたときだけにする。旋回中に、跳んだり点滅したりして読めなくなるため
    settle(name, key, spot) {
      const ms = performance.now();
      const last = this.aims[name];
      const old = last && last.key === key && ms - last.ms < 1000 ? last : null;
      const find = (sides) => {
        for (let back = 0; back * 2 < ISLES.back; back++) {
          for (const side of sides) {
            const p = spot(back, side);
            if (p) return p;
          }
        }
        return null;
      };
      const best = (old && find([old.side])) || find([0, 1, 2, 3, 4]);
      let put = old ? null : best;
      let since = null; // bestが空いたままでいる、初めの時刻
      if (old && old.shown) {
        const held = spot(old.back, old.side);
        const better = held && best.back < old.back;
        if (better) since = old.since ?? ms;
        if (held) put = better && ms - since > STEADY ? best : held;
        else if (best && Math.hypot(best.x - old.x, best.y - old.y) < this.u * 6) put = best;
      } else if (old && best) {
        since = old.since ?? ms;
        if (ms - since > STEADY) put = best;
      }
      const at = put || old || { back: 0, side: 0, x: 0, y: 0 };
      this.aims[name] = { key, ms, shown: !!put, back: at.back, side: at.side, x: at.x, y: at.y, since: put && put === best ? null : since };
      return put;
    }

    // 点qのまわりの、名前の置き場所。stepsは、置いてみる順に並べた、qからのずれ（文字の大きさの倍数）。halfは名前の幅と高さの半分。
    // どこも空いていなければ、重なりのいちばん小さい所にする。costは重なる広さ
    freest(q, half, steps, taken, top, w, h) {
      const u = this.u;
      return steps
        .map(([dx, dy]) => [Math.max(half[0], Math.min(w - half[0], q[0] + dx * u)), q[1] + dy * u])
        .filter(([, y]) => y - half[1] > top && y + half[1] < h)
        .map(([x, y]) => ({ x, y, cost: overlap(taken, x - half[0], y - half[1], x + half[0], y + half[1]) }))
        .reduce((a, b) => (b.cost < a.cost ? b : a), { x: q[0], y: q[1], cost: Infinity });
    }

    // パイロンの札の置き場所。いつもは左上。区域へ向かっているときに、入る場所か自機（avoid）が札の裏になるなら、
    // 右か左下へ移し、知らせが終わるまでそこに置く。どこも空いていなければ、区域を見せるために出さない
    cardAt(lift, tall, avoid, cover, wind, w, h) {
      const { u } = this;
      const place = (x, y) => [x, y, x + u * 37, y + tall];
      const slots = [place(u * 2, lift), !wind && place(w - u * 39, Math.max(lift, cover + u * 21)), place(u * 2, h - u * 13.5 - tall)];
      if (!avoid) this.slot = 0;
      else {
        const free = (k) => slots[k] && slots[k][1] >= lift && !hits(avoid, ...slots[k]);
        if (this.slot < 0 || !free(this.slot)) this.slot = [0, 1, 2].findIndex(free);
      }
      return slots[this.slot] || null;
    }

    // 上を指す細い三角。正三角形に近いと、どの角が先か分からないので、細長くする
    spike(y, long, wide) {
      const g = this.g;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(wide, y + long);
      g.lineTo(-wide, y + long);
      g.closePath();
      g.lineWidth = this.u * 1.2;
      g.strokeStyle = this.c.halo;
      g.stroke();
      g.fillStyle = this.c.ink;
      g.fill();
    }

    // 軌跡。sinceより前に通った分は、細く薄い線にする。来た道を戻るときに、どちらが今の跡か分かるように。
    drawTrail(parts, at, own, since, wide) {
      const g = this.g;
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
      const g = this.g;
      const u = this.u;
      g.save();
      g.translate(x, y);
      g.rotate(a);
      this.spike(-u * 9.2, u * 5.6, u * 1.9);
      g.restore();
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
    ruler(s, h) {
      const max = Math.min(h * 0.3, this.u * 32) / s;
      return [5000, 2000, 1000, 500, 200, 100, 50, 20, 10].find((d) => d <= max) || 10;
    }

    drawScale(s, h, top = 0) {
      const g = this.g;
      const u = this.u;
      const len = this.ruler(s, h);
      const x = u * 4;
      const y = top + u * 5;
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

    // spotは、向かっているときに区域へ入る、画面の上の場所
    drawLake(world, screen, inside, spot, beside, s, w, h) {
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
      for (const [spot1, tone] of [[beside, 'near'], [spot, 'ahead']]) {
        if (!spot1) continue;
        g.save();
        screen();
        g.beginPath();
        g.arc(...spot1, Math.max(u * 12, 500 * s), 0, 7);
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

    drawField(world, screen, s, w, h) {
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
