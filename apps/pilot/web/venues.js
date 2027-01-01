// 会場ごとのコースと、しきい値。大会の規定、滑走路、機体に合わせて変える値は、ここだけに書く。
//
// 【仮】と書いた値は、画面の動きを見るために置いたもので、飛行に使わない。
// しきい値をnullにすると、その警報を出さない。
(function (root) {
  // 両方の会場で同じにする値
  const stale = { flight: 1.0, position: 1.5 }; // データが届かなくなってから、値を消すまでの時間 [s]【仮】

  // 動き出したか、止まったかの判定
  const start = {
    gs: 3, // 対地速度がこれを超えて、 [m/s]【仮】
    hold: 1, // この時間続いたら、動き出したとみなす [s]【仮】
    air: 5, // 位置が取れないときだけは、対気速度がこれを超え、 [m/s]【仮】
    rpm: 40, // 回転数もこれを超えて、 [rpm]【仮】
    airHold: 3, // この時間続いたら、動き出したとみなす [s]【仮】
    still: 0.8, // 滑走路で、対地速度がこれを下回って、 [m/s]【仮】
    restHold: 5, // 湖の発進位置で、stillを下回るのがこの時間続いたら、発進前に戻す [s]【仮】
    stillHold: 2, // この時間続いたら、止まったとみなす [s]【仮】
    restore: 1800, // アプリが再起動したとき、前の区間に戻してよい時間 [s]【仮】
  };

  // ---- 琵琶湖（本番） ----
  // 旋回点と発進位置は、42.195 kmの4分の1ずつになるように地図の上で置いただけで、大会の資料と照合していない。
  const biwa = {
    key: 'biwa',
    name: '琵琶湖',
    type: 'lake',
    provisional: '仮のコース', // 空にするまで、画面に出し続ける
    origin: { lat: 35.3, lon: 136.1 },
    acc: 30, // 位置の誤差がこれより大きければ、位置を使わない [m]【仮】
    stale,
    start,

    base: { name: 'プラットホーム', lat: 35.2945, lon: 136.2535 }, // 【仮】

    // 旋回点。sideは回る向き（Lは左回り。旋回点を左に見て回る）。【仮】
    points: {
      south: { name: '南の旋回点', lat: 35.2487, lon: 136.1516, side: 'R' },
      home: { name: '手前の旋回点', lat: 35.2975, lon: 136.244, side: 'R' },
      north: { name: '北の旋回点', lat: 35.3772, lon: 136.1815, side: 'R' },
      goal: { name: '着水区域', lat: 35.2975, lon: 136.244, side: null },
    },
    // 飛行前に選ぶもの
    choices: [
      { key: 'south', name: '南が先', list: ['south', 'home', 'north', 'goal'] },
      { key: 'north', name: '北が先', list: ['north', 'home', 'south', 'goal'] },
    ],

    pass: {
      offset: 100, // 旋回点の横を通る間隔 [m]【仮】
      beyond: 30, // 旋回点の真横を過ぎてから、次へ切り替えるまでの距離 [m]【仮】
      lateral: 600, // これより横に離れて通り過ぎても、回ったことにしない [m]【仮】
      hold: 60, // 旋回点のこの手前から切り替えまでは、区間の向きを保つ [m]【仮】
      gap: 5, // 位置がこの時間より長く途切れたら、区間を見直す [s]【仮】
      goal: 150, // 着水区域に着いたとみなす距離 [m]【仮】
    },

    steer: {
      on: 12, // ずれがこの角度を超えたら「右へ」「左へ」を出す [度]【仮】
      off: 6, // この角度まで戻ったら「直進」に戻す [度]【仮】
      lead: 1.5, // 操縦者の反応と機体の遅れの分だけ、早めに「直進」へ戻す時間 [s]【仮】
      turnEnd: 20, // 旋回点を回った後、次の目標までこの角度になったら旋回の案内を終える [度]【仮】
      trackOn: 1.5, // この速さ以上になったら、進んでいる向きで案内する [m/s]【仮】
      trackOff: 1.0, // この速さ未満に落ちたら、機首方位で案内する [m/s]【仮】
      near: 500, // 次の旋回点までこの距離になったら、旋回の予告を出す [m]【仮】
    },

    zone: {
      shore: 350, // 湖岸と島から、この距離の内側を禁止区域とする [m]【仮。その年の規定と照合する】
      launchRadius: 700, // 発進直後の扱いにする、発進位置からの距離 [m]【仮】
      launchOff: 30, // その中で、針路のずれを警報にする角度 [度]【仮】
      warn: 20, // あと何秒で入るなら警報にするか [s]【仮】
      caution: 60, // 同じく、注意にするか [s]【仮】
      turnRadius: 150, // 曲がる側を比べるときの旋回半径 [m]【仮】
    },

    // diffは、ピトー管と風車の差がこれを超えてdiffHold [s]続いたら知らせる値。shownは目盛りの範囲。afterは、発進からこの時間までは警報を出さない [s]。【すべて仮】
    speed: { low: 6.2, min: 6.6, max: 7.8, shown: [5, 9], after: 8, diff: 1.0, diffHold: 3 }, // [m/s]
    alt: { low: 1.0, min: 1.5, max: 8.0, high: 9.5, shown: [0, 10], after: 15 }, // [m]

    view: { far: 3200, near: 900 }, // 地図の縦に入れる距離 [m]
    landmarks: [
      { name: '多景島', lat: 35.29653, lon: 136.17808 },
      { name: '沖島', lat: 35.20681, lon: 136.06334 },
      { name: '竹生島', lat: 35.42209, lon: 136.14344 },
      { name: '沖の白石', lat: 35.31276, lon: 136.05726 },
    ],
  };

  // ---- 富士川滑空場（試験飛行） ----
  // 滑走路の両端と幅は、OpenStreetMap（way 374224302、滑走路18/36、850 × 30 m）による。現地で測っていない。
  // 両端の座標の間は837 mで、850 mより13 m短い。理由は分かっていない。
  const fujikawa = {
    key: 'fujikawa',
    name: '富士川',
    type: 'runway',
    provisional: '仮の減速位置',
    origin: { lat: 35.121, lon: 138.6317 },
    acc: 3, // 位置の誤差がこれより大きければ、位置を使わない [m]【仮】
    stale,
    start,

    runway: {
      north: { lat: 35.1246327, lon: 138.6308361 },
      south: { lat: 35.1172295, lon: 138.6325175 },
      width: 30,
      // 横道（滑走路の半分の位置の目印）。北の端からの距離 [m]。OpenStreetMapの道から読んだ値。
      half: 424,
    },
    // 向きの決め方は、設計の担当に確認する。
    // slowは、減速を始める位置。halfは横道の手前、endは進む先の端の手前の距離 [m]。
    // 実際の試験でどこから減速するかは確認していない。【仮】
    choices: [
      { key: 'north-full', name: '北向き・端まで', to: 'north', slow: { end: 100 } },
      { key: 'north-half', name: '北向き・半分', to: 'north', slow: { half: 30 } },
      { key: 'south-full', name: '南向き・端まで', to: 'south', slow: { end: 100 } },
      { key: 'south-half', name: '南向き・半分', to: 'south', slow: { half: 30 } },
    ],

    steer: {
      on: 5, // 【仮】
      off: 2.5, // 【仮】
      trackOn: 1.5, // 【仮】
      trackOff: 1.0, // 【仮】
      lead: 1.5, // 【仮】
      ahead: 60, // 中心線の、この距離だけ先を目指す [m]【仮】
    },

    edge: {
      caution: 6, // 中心線からこれ以上ずれたら注意 [m]【仮】
      warn: 9, // 同じく警報 [m]【仮】
      look: 2, // この時間だけ先の位置で比べる [s]【仮】
      end: 8, // 端まであと何秒になったら警報にするか [s]【仮】
    },

    // aboveは、この高さより上にいる間だけ、速度の警報を出す [m]（滑走中と着陸では出さない）。【すべて仮】
    speed: { low: 6.2, min: 6.6, max: 7.8, shown: [5, 9], after: 0, above: 0.7, diff: 1.0, diffHold: 3 },
    alt: { low: null, min: null, max: 3.0, high: 4.0, shown: [0, 5], after: 0 },

    view: { far: 420, near: 200 },
    landmarks: [],
  };

  const Venues = { biwa, fujikawa };
  if (typeof module === 'object' && module.exports) module.exports = Venues;
  else root.Venues = Venues;
})(typeof self === 'object' ? self : this);
