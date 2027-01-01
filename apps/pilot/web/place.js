// 地図の上で、名前と印をどこに置くかを決める。先に置いたものと重ねず、動く地図でも跳んだり点滅したりしないようにする。画面には触らない。
// 四角は、どれも [左, 上, 右, 下] で表す。
(function (root) {
  // 文字の並びの、およその幅。字の大きさを1とする
  const spread = (text) => [...text].reduce((n, c) => n + (c < '\u0100' ? 0.6 : 1), 0);
  // 点を中心とする四角。halfは幅と高さの半分
  const boxAt = ([x, y], [hx, hy]) => [x - hx, y - hy, x + hx, y + hy];
  const contains = (b, [x, y]) => x > b[0] && x < b[2] && y > b[1] && y < b[3];
  // 四角が、一覧のどれかと重なるか
  const hits = (list, b) => list.some((t) => b[2] > t[0] && b[0] < t[2] && b[3] > t[1] && b[1] < t[3]);
  // 四角が、一覧の四角と重なる広さの合計
  const overlap = (list, b) => list.reduce((n, t) => n + Math.max(0, Math.min(b[2], t[2]) - Math.max(b[0], t[0])) * Math.max(0, Math.min(b[3], t[3]) - Math.max(b[1], t[1])), 0);

  // 点qのまわりの、名前の置き場所。stepsは、置いてみる順に並べた、qからのずれ。areaは、置いてよい範囲で、左右は内へ寄せる。
  // どこも空いていなければ、重なりのいちばん小さい所にする。costは重なる広さ
  function freest(q, half, steps, taken, area) {
    return steps
      .map(([dx, dy]) => [Math.max(area[0] + half[0], Math.min(area[2] - half[0], q[0] + dx)), q[1] + dy])
      .filter(([, y]) => y - half[1] > area[1] && y + half[1] < area[3])
      .map((at) => ({ at, cost: overlap(taken, boxAt(at, half)) }))
      .reduce((a, b) => (b.cost < a.cost ? b : a), { at: q, cost: Infinity });
  }

  const STEADY = 1000; // 出し直すか、よりよい所へ移すまでに、空いたままでいる時間 [ms]【仮】

  // 動く地図で、印の置き場所を決める。置いた所が空いている間は動かさない。使えなくなったら、すぐ近くへ移すか、消す。
  // 離れた所へ移すのと、消したものを出すのは、そこがしばらく空いていたときだけにする。旋回中に、跳んだり点滅したりして読めなくなるため
  class Keeper {
    // 置き場所の候補は、縁からの段（0からrows - 1）と、名前を置く側（0からsides - 1）の組。小さいほどよい
    constructor(rows, sides) {
      this.rows = rows;
      this.sides = [...Array(sides).keys()];
      this.old = {}; // 名前ごとの、前に置いた所
    }

    shown(name) {
      return !!this.old[name]?.shown;
    }

    // spot(row, side)は、そこへ置いたときの { x, y, … } か、空いていなければnullを返す。nearは、すぐ近くとみなす長さ。
    // keyが変わったとき（画面の大きさや地図の範囲）と、1秒呼ばれなかったときは、初めから決め直す
    choose(name, key, spot, near, ms) {
      const last = this.old[name];
      const old = last && last.key === key && ms - last.ms < 1000 ? last : null;
      const best = (old && this.find([old.side], spot)) || this.find(this.sides, spot);
      let put = old ? null : best;
      let since = null; // bestが空いたままでいる、初めの時刻
      if (old && old.shown) {
        const held = spot(old.row, old.side);
        const better = held && best.row < old.row;
        if (better) since = old.since ?? ms;
        if (held) put = better && ms - since > STEADY ? best : { ...held, row: old.row, side: old.side };
        else if (best && Math.hypot(best.x - old.x, best.y - old.y) < near) put = best;
      } else if (old && best) {
        since = old.since ?? ms;
        if (ms - since > STEADY) put = best;
      }
      const { row, side, x, y } = put || old || { row: 0, side: 0, x: 0, y: 0 };
      this.old[name] = { key, ms, shown: !!put, row, side, x, y, since: put === best ? null : since };
      return put;
    }

    find(sides, spot) {
      for (let row = 0; row < this.rows; row++) {
        for (const side of sides) {
          const p = spot(row, side);
          if (p) return { ...p, row, side };
        }
      }
      return null;
    }
  }

  const Place = { spread, boxAt, contains, hits, overlap, freest, Keeper };
  if (typeof module === 'object' && module.exports) module.exports = Place;
  else root.Place = Place;
})(typeof self === 'object' ? self : this);
