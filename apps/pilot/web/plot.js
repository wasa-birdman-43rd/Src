// 追走用のグラフ。1つの量を1段に描き、時間の軸をそろえて縦に並べる。
(function (root) {
  const BLUE = '#257de0';
  const ORANGE = '#f47230';
  // linesは [記録の名前, 呼び名, 色]。minは縦の範囲の最小の幅。zeroは0を必ず真ん中にする。
  const CHARTS = [
    { name: 'ラダー', unit: '°（＋は右）', digits: 1, min: 10, zero: true, lines: [['rudder', '舵角', BLUE], ['rudderCmd', '入力', ORANGE]] },
    { name: 'エレベーター', unit: '°（＋は上）', digits: 1, min: 10, zero: true, lines: [['elevator', '舵角', BLUE], ['elevatorCmd', '入力', ORANGE]] },
    { name: '対気速度', unit: 'm/s', digits: 1, min: 2, lines: [['pitot', 'ピトー管', BLUE], ['wind', '風車', ORANGE]] },
    { name: '高度', unit: 'm', digits: 1, min: 2, lines: [['alt', '', BLUE]] },
    { name: '左右の傾き', unit: '°（＋は右）', digits: 1, min: 10, zero: true, lines: [['roll', '', BLUE]] },
    { name: '回転数', unit: 'rpm', digits: 0, min: 20, lines: [['rpm', '', BLUE]] },
  ];
  const INK = '#0b0f14';
  const SOFT = '#56616c';
  const GRID = '#d5dadf';

  class PlotView {
    constructor(canvas) {
      this.canvas = canvas;
      this.g = canvas.getContext('2d');
      this.cursor = null; // 触っている横の位置 [画面の点]
      // 触っている間は、その時刻の値を出す
      const at = (e) => {
        this.cursor = e.clientX - canvas.getBoundingClientRect().left;
      };
      canvas.onpointerdown = (e) => {
        canvas.setPointerCapture(e.pointerId);
        at(e);
      };
      canvas.onpointermove = (e) => {
        if (e.pointerType === 'mouse' || e.buttons) at(e);
      };
      canvas.onpointerup = canvas.onpointercancel = canvas.onpointerleave = () => {
        this.cursor = null;
      };
    }

    // logは記録、nowは今の時刻、spanは出す長さ [s]
    draw(log, now, span) {
      const size = this.fit();
      if (!size) return;
      const area = { left: 36, right: size.w - 12, head: 18, h: size.h }; // headは時間の軸。下に置くと、画面が低いときに隠れる
      const long = area.right - area.left;
      const x = (t) => area.right - ((now - t) / span) * long;
      const touching = this.cursor !== null && this.cursor >= area.left && this.cursor <= area.right;
      const touched = touching ? now - ((area.right - this.cursor) / long) * span : null;
      // 触っていなければ最後の行。1 sより古ければ、今の値とはしない
      const last = log.rows.at(-1);
      const shown = touching ? log.near(touched) : last && now - last.now <= 1 ? last : null;
      const rows = log.recent(now, span);
      const tall = (area.h - area.head) / CHARTS.length;
      // 線の端の形は、次の段と、触った線にも残る
      CHARTS.forEach((c, i) => this.drawChart(c, { ...area, y0: area.head + i * tall, tall, x }, rows, shown));
      this.drawTime(area, span);
      if (touching) this.drawTouch(area, Math.round(now - touched));
    }

    // キャンバスの大きさを合わせて、消す。隠れていればnull
    fit() {
      const el = this.canvas;
      const box = el.parentElement.getBoundingClientRect();
      const w = Math.round(box.width);
      if (w < 50 || box.height < 20) return null;
      // 1段の高さに下限を置く。足りない分は、縦に動かして見る。低すぎると、線が平らに見える。
      const h = Math.max(Math.floor(box.height), CHARTS.length * 62 + 18);
      const px = Math.min(2, root.devicePixelRatio || 1);
      if (el.width !== Math.round(w * px) || el.height !== Math.round(h * px)) {
        el.width = Math.round(w * px);
        el.height = Math.round(h * px);
        Object.assign(el.style, { width: `${w}px`, height: `${h}px` });
      }
      this.g.setTransform(px, 0, 0, px, 0, 0);
      this.g.clearRect(0, 0, w, h);
      return { w, h };
    }

    // 字を書き、その幅を返す
    write(s, x, y, { size = 12, bold = 400, color = SOFT, align = 'left' } = {}) {
      const { g } = this;
      g.font = `${bold} ${size}px Roboto, "Hiragino Sans", "Noto Sans JP", sans-serif`;
      g.fillStyle = color;
      g.textAlign = align;
      g.textBaseline = 'middle';
      g.fillText(s, x, y);
      return g.measureText(s).width;
    }

    // 1段。y0は段の上の端、tallは段の高さ
    drawChart(c, area, rows, shown) {
      const top = area.y0 + 29;
      const bottom = area.y0 + area.tall - 7;
      let [lo, hi] = Core.range(rows.flatMap((r) => c.lines.map(([k]) => r[k])), c.min);
      if (c.zero) {
        hi = Math.max(-lo, hi, c.min / 2);
        lo = -hi;
      }
      const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
      this.drawHead(c, area, shown);
      this.drawGrid(c, area, lo, hi, y);
      for (const [key, , color] of [...c.lines].reverse()) this.drawLine(key, color, area.x, y, rows, shown);
    }

    // 名前と値
    drawHead(c, { y0, right }, shown) {
      const { g } = this;
      const y = y0 + 12;
      const from = 8 + this.write(c.name, 8, y, { size: 13, bold: 700, color: INK }) + 4;
      this.write(c.unit, from, y);
      let end = right;
      for (const [key, name, color] of [...c.lines].reverse()) {
        end -= this.write(Core.fix(shown?.[key], c.digits), end, y, { size: 15, bold: 700, color: INK, align: 'right' }) + 4;
        if (!name) continue;
        end -= this.write(name, end, y, { align: 'right' }) + 4;
        g.fillStyle = color;
        g.fillRect(end - 12, y - 1.5, 12, 3);
        end -= 20;
      }
    }

    // 目盛り
    drawGrid(c, { left, right, tall }, lo, hi, y) {
      const { g } = this;
      const mid = (lo + hi) / 2;
      g.lineWidth = 1;
      for (const v of [lo, mid, hi]) {
        g.strokeStyle = c.zero && v === 0 ? '#8a949f' : GRID;
        g.beginPath();
        g.moveTo(left, Math.round(y(v)) + 0.5);
        g.lineTo(right, Math.round(y(v)) + 0.5);
        g.stroke();
        if (v !== mid || (c.zero && tall > 70)) this.write(String(+v.toFixed(1)), left - 5, y(v), { size: 11, align: 'right' });
      }
    }

    // 線と、値を出している時刻の点。値が無い所と、0.6 sを超えて空いた所は、つながない
    drawLine(key, color, x, y, rows, shown) {
      const { g } = this;
      g.beginPath();
      let before = null;
      for (const r of rows) {
        if (!Core.num(r[key])) {
          before = null;
          continue;
        }
        if (before !== null && r.now - before <= 0.6) g.lineTo(x(r.now), y(r[key]));
        else g.moveTo(x(r.now), y(r[key]));
        before = r.now;
      }
      g.strokeStyle = color;
      g.lineWidth = 2;
      g.lineJoin = g.lineCap = 'round';
      g.stroke();
      const v = shown?.[key];
      if (!Core.num(v)) return;
      g.beginPath();
      g.arc(x(shown.now), y(v), 4, 0, 7);
      g.fillStyle = color;
      g.fill();
      g.lineWidth = 2;
      g.strokeStyle = '#fff';
      g.stroke();
    }

    // 時間の軸
    drawTime({ left, right, head }, span) {
      const y = head / 2;
      this.write(`${span / 60}分前`, left, y);
      this.write(`${span / 120}分前`, (left + right) / 2, y, { align: 'center' });
      this.write('今', right, y, { align: 'right' });
    }

    // 触っている時刻の線と、何秒前かの札
    drawTouch({ left, right, head, h }, ago) {
      const { g, cursor } = this;
      const y = head / 2;
      g.strokeStyle = INK;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(cursor, head);
      g.lineTo(cursor, h);
      g.stroke();
      g.fillStyle = '#fff';
      g.fillRect(Math.min(right - 62, Math.max(left, cursor - 31)), y - 8, 62, 17);
      this.write(ago < 60 ? `${ago}秒前` : `${Math.floor(ago / 60)}分${ago % 60}秒前`, Math.min(right - 31, Math.max(left + 31, cursor)), y, { bold: 700, color: INK, align: 'center' });
    }
  }

  root.PlotView = PlotView;
})(self);
