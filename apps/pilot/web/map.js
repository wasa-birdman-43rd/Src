// 地図を描く。湖は真上から見た図、滑走路は道路のように奥行きを付けた図にする。
// どちらも、進んでいる向きを上にし、自機の位置を固定する。
(function (root) {
  const RAD = Math.PI / 180;
  const C = { water: '#cfe2ee', land: '#d8cfb6', shore: '#6d6651', route: '#0a3fa8', grass: '#cfd6b4', road: '#f4f1e6', asphalt: '#5b6168', ink: '#0b0f14', zone: '#8d99a3', alert: '#c40018' };

  class MapView {
    constructor(canvas) {
      this.canvas = canvas;
      this.g = canvas.getContext('2d');
      this.scale = null;
    }

    setSite(site, field) {
      this.site = site;
      this.field = field;
      this.scale = null;
      if (site.shore) {
        const p = new Path2D();
        for (const r of site.shore.rings) {
          r.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
          p.closePath();
        }
        this.lake = p;
        this.marks = site.venue.landmarks.map((m) => ({ name: m.name, at: site.proj.toXY(m) }));
      }
    }

    // 斜線の模様。色ごとに1回だけ作る。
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
          g.moveTo(d, size);
          g.lineTo(d + size, 0);
        }
        g.stroke();
        this.hatchKey = key;
        this.pattern = this.g.createPattern(t, 'repeat');
      }
      return this.pattern;
    }

    draw(v, nav, line, u) {
      const c = this.canvas;
      const r = c.getBoundingClientRect();
      const px = Math.min(2, root.devicePixelRatio || 1);
      const w = Math.round(r.width * px);
      const h = Math.round(r.height * px);
      if (!w || !h) return;
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      this.u = u * px;
      const g = this.g;
      g.setTransform(1, 0, 0, 1, 0, 0);
      if (!v.pos) {
        // 位置がないときは地図を消す。最後の位置を、今の位置のように見せない。
        g.fillStyle = '#c9ced4';
        g.fillRect(0, 0, w, h);
        return;
      }
      const dir = nav.ok ? nav.ref : 0;
      if (this.site.shore) this.drawLake(v, nav, line, dir, w, h);
      else this.drawRunway(v, nav, dir, w, h);
    }

    me(x, y, s) {
      const g = this.g;
      g.beginPath();
      g.moveTo(x, y - s * 1.25);
      g.lineTo(x + s * 0.9, y + s * 0.9);
      g.lineTo(x, y + s * 0.45);
      g.lineTo(x - s * 0.9, y + s * 0.9);
      g.closePath();
      g.lineJoin = 'round';
      g.lineWidth = s * 0.5;
      g.strokeStyle = '#fff';
      g.stroke();
      g.fillStyle = C.ink;
      g.fill();
    }

    label(text, x, y, size) {
      const g = this.g;
      g.font = `700 ${size}px "Hiragino Sans", "Noto Sans JP", sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.lineJoin = 'round';
      g.lineWidth = size * 0.3;
      g.strokeStyle = '#fff';
      g.strokeText(text, x, y);
      g.fillStyle = C.ink;
      g.fillText(text, x, y);
    }

    // ---- 湖 ----
    drawLake(v, nav, line, dir, w, h) {
      const g = this.g;
      const u = this.u;
      const view = this.site.venue.view;
      const close = !!nav.zone || nav.kind === 'turn' || (nav.next !== null && nav.dist < view.near);
      const want = h / (close ? view.near * 1.5 : view.far);
      this.scale = this.scale ? this.scale + (want - this.scale) * 0.12 : want;
      const s = this.scale;
      const ox = w / 2;
      const oy = h * 0.76;
      const a = -dir * RAD;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const at = ([x, y]) => {
        const dx = x - v.pos[0];
        const dy = y - v.pos[1];
        return [ox + s * (dx * cos + dy * sin), oy - s * (dy * cos - dx * sin)];
      };

      g.fillStyle = C.land;
      g.fillRect(0, 0, w, h);
      const world = () => {
        // 東をx、北をyのまま描けるようにする
        g.setTransform(s * cos, s * sin, s * sin, -s * cos, ox - s * (v.pos[0] * cos + v.pos[1] * sin), oy + s * (v.pos[1] * cos - v.pos[0] * sin));
      };
      world();
      g.fillStyle = C.water;
      g.fill(this.lake, 'evenodd');
      // 禁止区域：湖岸から決めた距離の帯
      const alert = !!nav.zone && !nav.zone.near && !nav.zone.sub?.startsWith('コース');
      const m = this.site.venue.zone.shore;
      g.save();
      g.clip(this.lake, 'evenodd');
      g.lineJoin = 'round';
      g.strokeStyle = alert ? C.alert : C.zone;
      g.lineWidth = 2 * m + (u * 1.6) / s;
      g.stroke(this.lake);
      g.strokeStyle = alert ? '#f6ccd0' : '#dfe4e8';
      g.lineWidth = 2 * m;
      g.stroke(this.lake);
      const p = this.hatch(alert ? C.alert : C.zone, Math.max(6, Math.round(u * 4)));
      const inv = g.getTransform().inverse();
      p.setTransform(inv);
      g.strokeStyle = p;
      g.stroke(this.lake);
      g.restore();
      world();
      g.strokeStyle = C.shore;
      g.lineWidth = (u * 0.6) / s;
      g.stroke(this.lake);
      g.setTransform(1, 0, 0, 1, 0, 0);

      // 経路：今の区間を太く、先の区間は細く
      const pts = line.map(at);
      g.lineJoin = g.lineCap = 'round';
      // 先の区間は、旋回が近いときだけ出す。行きと帰りの線が並んで、取り違えないように。
      if (pts.length > 2 && nav.next) {
        g.beginPath();
        pts.slice(1).forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
        g.strokeStyle = C.route;
        g.globalAlpha = 0.45;
        g.lineWidth = u * 1.4;
        g.stroke();
        g.globalAlpha = 1;
      }
      const goal = at(nav.aim);
      // 目標が真横へ回る間と、禁止区域をよける間は、目標へ線を引かず、向ける方位へ引く
      const lead = nav.passing || nav.detour ? at(Core.move(v.pos, nav.ref + nav.err, 300)) : goal;
      g.beginPath();
      g.moveTo(ox, oy);
      if (!nav.unknown) g.lineTo(lead[0], lead[1]);
      g.strokeStyle = '#fff';
      g.lineWidth = u * 4.6;
      g.stroke();
      g.strokeStyle = C.route;
      g.lineWidth = u * 3;
      g.stroke();
      for (const k of this.marks) {
        const q = at(k.at);
        if (q[0] > 0 && q[0] < w && q[1] > 0 && q[1] < h) this.label(k.name, q[0], q[1], u * 5.4);
      }
      // 目標
      g.beginPath();
      if (!nav.unknown) g.arc(goal[0], goal[1], u * 3.6, 0, 7);
      g.fillStyle = '#fff';
      g.fill();
      g.lineWidth = u * 1.8;
      g.strokeStyle = C.route;
      g.stroke();
      this.me(ox, oy, u * 5.5);
    }

    // ---- 滑走路：後ろ上から見た図 ----
    drawRunway(v, nav, dir, w, h) {
      const g = this.g;
      const u = this.u;
      const run = this.run;
      const back = 45;
      const up = 30;
      const ct = Math.cos(25 * RAD);
      const st = Math.sin(25 * RAD);
      const f = Math.min(1.25 * w, 1.9 * h);
      const own = h * 0.8;
      const meDepth = back * ct + up * st;
      const cy = own + (f * (back * st - up * ct)) / meDepth;
      const cs = Math.cos(dir * RAD);
      const sn = Math.sin(dir * RAD);
      // 地面の点を、自機から見た [右, 前] に直す
      const body = ([x, y]) => {
        const dx = x - v.pos[0];
        const dy = y - v.pos[1];
        return [dx * cs - dy * sn, dx * sn + dy * cs];
      };
      const depth = (b) => (b[1] + back) * ct + up * st;
      const show = (b) => {
        const d = depth(b);
        return [w / 2 + (f * b[0]) / d, cy - (f * ((b[1] + back) * st - up * ct)) / d];
      };
      const NEAR = 6;
      const cut = (a, b) => {
        const t = (NEAR - depth(a)) / (depth(b) - depth(a));
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      };
      // 手前（カメラの後ろ）を切り取ってから描く
      const poly = (pts) => {
        const p = pts.map(body);
        const out = [];
        p.forEach((b, i) => {
          const a = p[(i + p.length - 1) % p.length];
          const ia = depth(a) >= NEAR;
          const ib = depth(b) >= NEAR;
          if (ia !== ib) out.push(cut(a, b));
          if (ib) out.push(b);
        });
        out.map(show).forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
        if (out.length) g.closePath();
      };
      const fill = (rings, color) => {
        g.beginPath();
        rings.forEach(poly);
        g.fillStyle = color;
        g.fill('evenodd');
      };

      g.fillStyle = C.grass;
      g.fillRect(0, 0, w, h);
      const sky = cy - (f * st) / ct;
      for (const p of this.field.water) fill(p, C.water);
      for (const p of this.field.strip) fill(p, '#bdc79c');
      const at = (ahead, side) => Core.move(Core.move(run.from, run.dir, ahead), run.dir + 90, side);
      const band = (a0, a1, s0, s1) => [at(a0, s0), at(a1, s0), at(a1, s1), at(a0, s1)];
      for (const r of this.field.roads) {
        for (let i = 1; i + 3 < r.length; i += 2) {
          const a = [r[i], r[i + 1]];
          const b = [r[i + 2], r[i + 3]];
          const n = Core.bearing(a, b) + 90;
          const q = r[0] / 2;
          fill([[Core.move(a, n, q), Core.move(b, n, q), Core.move(b, n, -q), Core.move(a, n, -q)]], C.road);
        }
      }
      const half = this.site.venue.runway.width / 2;
      fill([band(0, run.length, -half, half)], C.asphalt);
      fill([band(0, run.length, -half, -half + 0.7)], '#fff');
      fill([band(0, run.length, half - 0.7, half)], '#fff');
      for (let d = 10; d < run.length - 20; d += 40) fill([band(d, d + 22, -0.5, 0.5)], '#fff');
      // 減速を始める線と、滑走路の端
      fill([band(run.slow - 3, run.slow + 3, -half, half)], '#fff');
      fill([band(run.slow - 2, run.slow + 2, -half, half)], C.route);
      fill([band(run.length - 3, run.length, -half, half)], '#fff');
      if (sky > 0) {
        g.fillStyle = '#e9f0f4';
        g.fillRect(0, 0, w, sky);
      }
      const tag = (text, ahead) => {
        const b = body(at(ahead, 0));
        if (depth(b) < 30) return;
        const [x, y] = show(b);
        this.label(text, x, Math.max(u * 4, y - u * 4), u * 5.4);
      };
      // 目指す先（中心線の少し先）
      const goal = show(body(at(Core.along(v.pos, run.from, run.dir)[0] + this.site.venue.steer.ahead, 0)));
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(w / 2, own);
      g.lineTo(goal[0], goal[1]);
      g.strokeStyle = '#fff';
      g.lineWidth = u * 4.2;
      g.stroke();
      g.strokeStyle = C.route;
      g.lineWidth = u * 2.6;
      g.stroke();
      // 字は経路の線より後に描く
      if (nav.slow) tag('滑走路の端', run.length);
      else tag('減速', run.slow);
      this.me(w / 2, own, u * 5.5);
    }
  }

  root.MapView = MapView;
})(self);
