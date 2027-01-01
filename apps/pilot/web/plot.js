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

    draw(log, now, span) {
      const el = this.canvas;
      const box = el.parentElement.getBoundingClientRect();
      const w = Math.round(box.width);
      if (w < 50 || box.height < 20) return; // 隠れている
      // 1段の高さに下限を置く。足りない分は、縦に動かして見る。低すぎると、線が平らに見える。
      const h = Math.max(Math.floor(box.height), CHARTS.length * 62 + 18);
      const px = Math.min(2, root.devicePixelRatio || 1);
      if (el.width !== Math.round(w * px) || el.height !== Math.round(h * px)) {
        el.width = Math.round(w * px);
        el.height = Math.round(h * px);
        Object.assign(el.style, { width: `${w}px`, height: `${h}px` });
      }
      const g = this.g;
      g.setTransform(px, 0, 0, px, 0, 0);
      g.clearRect(0, 0, w, h);
      const left = 36;
      const right = w - 12;
      const head = 18; // 時間の軸。下に置くと、画面が低いときに隠れる
      const tall = (h - head) / CHARTS.length;
      const x = (t) => right - ((now - t) / span) * (right - left);
      const touched = this.cursor !== null && this.cursor >= left && this.cursor <= right ? now - ((right - this.cursor) / (right - left)) * span : null;
      const rows = log.recent(now, span);
      const write = (s, px0, py, { size = 12, bold = 400, color = SOFT, align = 'left' } = {}) => {
        g.font = `${bold} ${size}px Roboto, "Hiragino Sans", "Noto Sans JP", sans-serif`;
        g.fillStyle = color;
        g.textAlign = align;
        g.textBaseline = 'middle';
        g.fillText(s, px0, py);
        return g.measureText(s).width;
      };
      // 触っていなければ最後の行。1 sより古ければ、今の値とはしない
      const last = log.rows.at(-1);
      const shown = touched !== null ? log.near(touched) : last && now - last.now <= 1 ? last : null;

      CHARTS.forEach((c, i) => {
        const y0 = head + i * tall;
        const top = y0 + 29;
        const bottom = y0 + tall - 7;
        let [lo, hi] = Core.range(rows.flatMap((r) => c.lines.map(([k]) => r[k])), c.min);
        if (c.zero) {
          hi = Math.max(-lo, hi, c.min / 2);
          lo = -hi;
        }
        const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
        // 名前と値
        let at = 8 + write(c.name, 8, y0 + 12, { size: 13, bold: 700, color: INK }) + 4;
        at += write(c.unit, at, y0 + 12) + 8;
        let end = right;
        for (const [key, name, color] of [...c.lines].reverse()) {
          const v = shown?.[key];
          end -= write(Core.num(v) ? v.toFixed(c.digits).replace(/^-(0(\.0)?)$/, '$1') : '—', end, y0 + 12, { size: 15, bold: 700, color: INK, align: 'right' }) + 4;
          if (!name) continue;
          end -= write(name, end, y0 + 12, { align: 'right' }) + 4;
          g.fillStyle = color;
          g.fillRect(end - 12, y0 + 10.5, 12, 3);
          end -= 20;
        }
        // 目盛り
        g.lineWidth = 1;
        for (const v of [lo, (lo + hi) / 2, hi]) {
          g.strokeStyle = c.zero && v === 0 ? '#8a949f' : GRID;
          g.beginPath();
          g.moveTo(left, Math.round(y(v)) + 0.5);
          g.lineTo(right, Math.round(y(v)) + 0.5);
          g.stroke();
          if (v !== (lo + hi) / 2 || (c.zero && tall > 70)) write(String(+v.toFixed(1)), left - 5, y(v), { size: 11, align: 'right' });
        }
        // 線。値が無い所と、0.6 sを超えて空いた所は、つながない
        for (const [key, , color] of [...c.lines].reverse()) {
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
          if (!Core.num(v)) continue;
          g.beginPath();
          g.arc(x(shown.now), y(v), 4, 0, 7);
          g.fillStyle = color;
          g.fill();
          g.lineWidth = 2;
          g.strokeStyle = '#fff';
          g.stroke();
        }
      });
      // 時間の軸
      const base = head / 2;
      write(`${span / 60}分前`, left, base);
      write(`${span / 120}分前`, (left + right) / 2, base, { align: 'center' });
      write('今', right, base, { align: 'right' });
      if (touched !== null) {
        g.strokeStyle = INK;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(this.cursor, head);
        g.lineTo(this.cursor, h);
        g.stroke();
        const s = Math.round(now - touched);
        g.fillStyle = '#fff';
        g.fillRect(Math.min(right - 62, Math.max(left, this.cursor - 31)), base - 8, 62, 17);
        write(s < 60 ? `${s}秒前` : `${Math.floor(s / 60)}分${s % 60}秒前`, Math.min(right - 31, Math.max(left + 31, this.cursor)), base, { bold: 700, color: INK, align: 'center' });
      }
    }
  }

  root.PlotView = PlotView;
})(self);
