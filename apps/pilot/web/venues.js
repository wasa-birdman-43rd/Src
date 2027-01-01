// 会場ごとの地図の範囲と、しきい値。大会の規定や会場に合わせて変える値は、ここだけに書く。
//
// 【仮】と書いた値は、画面の動きを見るために置いたもので、飛行に使わない。
(function (root) {
  // データが届かなくなってから、値を消すまでの時間 [s]【仮】
  const stale = { flight: 1.0, position: 1.5 };
  // ピトー管と風車の差が、diff [m/s] を超えてdiffHold [s] 続いたら知らせる。same以下が同じ時間続いたら消す【仮】
  // slowは、対気速度 [m/s] がこれを下回ったら「遅い」とする値、fastは、消す値。
  // 【見え方を試すための仮の値。失速する速度も、目標の速度も決まっていないので、根拠は無い。
  // 初めは「遅い」とは出さないが、高度の▼を消すことには、いつも使う】
  const speed = { diff: 1.0, same: 0.7, diffHold: 3, slow: 6.5, fast: 6.8 };

  // ---- 琵琶湖（本番） ----
  const biwa = {
    key: 'biwa',
    name: '琵琶湖',
    type: 'lake',
    provisional: '仮の禁止区域', // 空にするまで、画面に出し続ける
    origin: { lat: 35.3, lon: 136.1 },
    stale,
    speed,
    acc: 30, // 位置の誤差がこれより大きければ、位置を使わない [m]【仮】

    base: { name: 'プラホ', lat: 35.2945, lon: 136.2535, dir: 278 }, // プラットホーム。dirは先端の向き [度]【位置も向きも仮。地図の上で置いた】
    zone: {
      shore: 350, // 湖岸と島から、この距離の内側を禁止区域とする [m]【仮。その年の規定と照合する】
      exempt: 700, // 発進位置からこの距離までは、湖岸からの帯を禁止区域とみなさない [m]【仮】
      ahead: 30, // このまま真っすぐ進むと、この時間までに区域へ入るなら「向かっている」とする [s]【仮】
      early: 45, // 同じ知らせを早めに出す設定で使う時間 [s]【仮。45 sは、傾きを約1.5度までにして避けるときの計算による】
      near: 150, // 区域の端までがこの距離を切ったら「近い」とする [m]【仮】
      areas: [], // 湖岸からの距離で表せない区域。[{ lat, lon }, …] の多角形を並べる
    },

    // 風の予報を取る範囲。メソモデルの格子（緯度0.05度、経度0.0625度）の上の点で書く
    mesh: { lat: [35.0, 35.55], lon: [135.8125, 136.3125] },
    trail: { step: 10, slack: 30 }, // 軌跡の点の間隔と、位置が飛んだとみなすときの余裕 [m]【仮】
    // 地図の枠の縦に入れる距離 [m]。closeは追走用だけで使う
    range: { close: 200, near: 1500, wide: 5000 },
    // 「全体」で出す範囲。自機が外へ出たら、入るまで広げる
    all: { sw: { lat: 35.2, lon: 136.04 }, ne: { lat: 35.44, lon: 136.28 } },
    // sizeは島のおよその半径 [m]。名前を離して置くために使う
    landmarks: [
      { name: '多景島', size: 60, lat: 35.29653, lon: 136.17808 },
      { name: '沖島', size: 0, lat: 35.20681, lon: 136.06334 },
      { name: '竹生島', size: 300, lat: 35.42209, lon: 136.14344 },
      { name: '沖の白石', size: 20, lat: 35.29343, lon: 136.12399 },
    ],
  };

  // ---- 富士川滑空場（試験飛行） ----
  // 滑走路の両端と幅は、OpenStreetMap（way 374224302、滑走路18/36、850 × 30 m）による。現地で測っていない。
  // 両端の座標の間は837 mで、850 mより13 m短い。理由は分かっていない。
  const fujikawa = {
    key: 'fujikawa',
    name: '富士川',
    type: 'runway',
    provisional: '',
    origin: { lat: 35.121, lon: 138.6317 },
    stale,
    speed,
    acc: 5, // 【仮】

    runway: {
      north: { lat: 35.1246327, lon: 138.6308361 },
      south: { lat: 35.1172295, lon: 138.6325175 },
      width: 30,
      half: 424, // 横道（滑走路の半分の位置の目印）。北の端からの距離 [m]。OpenStreetMapの道から読んだ値。
    },
    zone: null, // 禁止区域は決まっていない

    mesh: { lat: [35.05, 35.2], lon: [138.5625, 138.75] },
    trail: { step: 2, slack: 5 }, // 【仮】
    range: { close: 150, near: 150, wide: 450 },
    all: { sw: { lat: 35.1166, lon: 138.6285 }, ne: { lat: 35.1252, lon: 138.6348 } },
    landmarks: [],
  };

  const Venues = { biwa, fujikawa };
  if (typeof module === 'object' && module.exports) module.exports = Venues;
  else root.Venues = Venues;
})(typeof self === 'object' ? self : this);
