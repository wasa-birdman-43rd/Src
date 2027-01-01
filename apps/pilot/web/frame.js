// 計測基板からスマホへ送るデータの形。作業案で、凍結していない。
//
// BLEの通知は、何も交渉しなければ1回20バイトまでしか運べない。どちらの形も20バイトに収め、
// 位置が届かなくても、対気速度と高度は届くようにする。数はすべてリトルエンディアン。
//
// 飛行（FLIGHT）                          位置（POSITION）
//  0 u8  種類<<4 | 版                       0 u8  種類<<4 | 版
//  1 u8  連番                               1 u8  連番
//  2 u32 基板の時刻 [ms]                    2 u8  解の種類（0は測位なし。1以上の意味は未定）
//  6 u16 有効と状態の印（FLAG）             3 u8  測位からの経過 [10 ms]（255は2.55 s以上）
//  8 i16 対気速度 ピトー管 [0.01 m/s]       4 i32 緯度 [1e-7度]
// 10 i16 対気速度 風車 [0.01 m/s]           8 i32 経度 [1e-7度]
// 12 u16 対水面高度 [0.01 m]               12 u16 対地速度 [0.01 m/s]
// 14 u16 プロペラ回転数 [0.1 rpm]          14 u16 進んでいる向き [0.01度]
// 16 u16 機首方位 [0.01度]                 16 u16 水平の誤差の目安 [0.01 m]
// 18 u8  記録した印の数                    18 u8  衛星の数
// 19 u8  電池の電圧 [0.05 V]               19 u8  有効の印（POS）
//
// 姿勢（MOTION）                          操舵（CONTROL）。追走用だけが受ける
//  0 u8  種類<<4 | 版                       0 u8  種類<<4 | 版
//  1 u8  連番                               1 u8  連番
//  2 u32 基板の時刻 [ms]                    2 u32 基板の時刻 [ms]
//  6 u16 有効の印                          6 u8  有効の印
//                                          7 u8  サーボの電池（Tailの3S）の電圧 [0.1 V]。0は測れていない
//  8 i16 左右の傾き [0.01度] 右が下で正     8 i16 ラダーの入力 [0.1 %] 後縁が右で正
// 10 i16 前後の傾き [0.01度] 機首上げで正  10 i16 ラダーの実位置 [0.1 %] 同上
// 12 i16 曲がる速さ [0.01度/s] 右で正      12 i16 エレベーターの入力 [0.1 %] 後縁が上で正
// 14 i16 昇降の速さ [0.01 m/s] 上で正      14 i16 エレベーターの実位置 [0.1 %] 同上
// 16 i16 上下の加速度 [0.001 G]            16 i16 ラダーのサーボの電流 [mA]
// 18 i16 基板の気温 [0.1 ℃]                18 i16 エレベーターのサーボの電流 [mA]
// 舵の正の向きは決定済み。CANで届く実位置、電流、電池の電圧の形は提案の段階で、100 %の基準も決まっていない。
(function (root) {
  const VERSION = 0;
  const TYPE = { FLIGHT: 1, POSITION: 2, MOTION: 3, CONTROL: 4 };
  const FLAG = {
    PITOT: 1 << 0, // 対気速度（ピトー管）が有効
    WIND: 1 << 1, // 対気速度（風車）が有効
    ALT: 1 << 2, // 対水面高度が有効
    RPM: 1 << 3, // 回転数が有効
    HEADING: 1 << 4, // 機首方位が有効
    RECORDING: 1 << 8, // microSDに記録中
    REC_ERROR: 1 << 9, // 記録の異常
    CAN: 1 << 10, // 操舵CANを受信中
  };
  const POS = {
    GS: 1 << 0, // 対地速度が有効
    TRACK: 1 << 1, // 進んでいる向きが有効
    ACC: 1 << 2, // 水平の誤差が有効
  };
  // 姿勢と操舵の項目。[名前, 有効の印, 倍率, 符号つきか] を、8バイト目から2バイトずつ並べる。
  // 舵の4つは割合 [%]。Cmdは操縦桿の入力（トリムを含まない）で、操縦桿の範囲の端が100 %。
  // 無印はサーボの実位置で、トリムを含むので100 %を大きく超え得る。同じ基準で送れるとみなす【仮。CANの実位置の基準は未定】
  // 正の向きは決定済みで、ラダーは後縁が右、エレベーターは後縁が上。
  const FIELDS = {
    motion: [['roll', 1, 100, true], ['pitch', 2, 100, true], ['turn', 4, 100, true], ['climb', 8, 100, true], ['load', 16, 1000, true], ['temp', 32, 10, true]],
    control: [['rudderCmd', 1, 10, true], ['rudder', 2, 10, true], ['elevatorCmd', 4, 10, true], ['elevator', 8, 10, true], ['rudderAmp', 16, 1000, true], ['elevatorAmp', 32, 1000, true]],
  };
  const LENGTH = 20;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
  const has = (v) => typeof v === 'number' && Number.isFinite(v);

  function encodeFlight(d) {
    const b = new DataView(new ArrayBuffer(LENGTH));
    let f = 0;
    const put = (flag, v, at, scale, signed) => {
      if (!has(v)) return; // 値がないときは印を立てず、0のまま送る
      f |= flag;
      if (signed) b.setInt16(at, clamp(v * scale, -32768, 32767), true);
      else b.setUint16(at, clamp(v * scale, 0, 65535), true);
    };
    put(FLAG.PITOT, d.pitot, 8, 100, true);
    put(FLAG.WIND, d.wind, 10, 100, true);
    put(FLAG.ALT, d.alt, 12, 100);
    put(FLAG.RPM, d.rpm, 14, 10);
    put(FLAG.HEADING, has(d.heading) ? Math.min(359.99, ((d.heading % 360) + 360) % 360) : null, 16, 100);
    if (d.recording) f |= FLAG.RECORDING;
    if (d.recError) f |= FLAG.REC_ERROR;
    if (d.can) f |= FLAG.CAN;
    b.setUint8(0, (TYPE.FLIGHT << 4) | VERSION);
    b.setUint8(1, d.seq & 255);
    b.setUint32(2, d.t >>> 0, true);
    b.setUint16(6, f, true);
    b.setUint8(18, (d.marks || 0) & 255);
    b.setUint8(19, clamp((d.battery || 0) / 0.05, 0, 255));
    return b;
  }

  function encodePosition(d) {
    const b = new DataView(new ArrayBuffer(LENGTH));
    const ok = d.fix > 0 && has(d.lat) && has(d.lon);
    b.setUint8(0, (TYPE.POSITION << 4) | VERSION);
    b.setUint8(1, d.seq & 255);
    b.setUint8(2, ok ? d.fix : 0);
    b.setUint8(3, clamp((d.age || 0) / 0.01, 0, 255));
    if (!ok) return b;
    b.setInt32(4, Math.round(d.lat * 1e7), true);
    b.setInt32(8, Math.round(d.lon * 1e7), true);
    let f = 0;
    const put = (flag, v, at, max) => {
      if (!has(v)) return;
      f |= flag;
      b.setUint16(at, clamp(v * 100, 0, max), true);
    };
    put(POS.GS, d.gs, 12, 65535);
    put(POS.TRACK, has(d.track) ? ((d.track % 360) + 360) % 360 : null, 14, 35999);
    put(POS.ACC, d.acc, 16, 65535);
    b.setUint8(18, clamp(d.sats || 0, 0, 255));
    b.setUint8(19, f);
    return b;
  }

  function encodeTable(type, d) {
    const b = new DataView(new ArrayBuffer(LENGTH));
    let f = 0;
    FIELDS[type].forEach(([name, flag, scale, signed], i) => {
      if (!has(d[name])) return;
      const x = Math.round(d[name] * scale);
      if (x < (signed ? -32768 : 0) || x > (signed ? 32767 : 65535)) return; // 入りきらない値は、端の値にせず無効にする
      f |= flag;
      if (signed) b.setInt16(8 + i * 2, x, true);
      else b.setUint16(8 + i * 2, x, true);
    });
    b.setUint8(0, (TYPE[type.toUpperCase()] << 4) | VERSION);
    b.setUint8(1, d.seq & 255);
    b.setUint32(2, d.t >>> 0, true);
    b.setUint16(6, f, true);
    return b;
  }
  const encodeMotion = (d) => encodeTable('motion', d);
  const encodeControl = (d) => {
    const b = encodeTable('control', d);
    if (has(d.servoBattery)) b.setUint8(7, clamp(d.servoBattery * 10, 0, 255));
    return b;
  };

  // 読めないとき（長さ、種類、版が違うとき）はnullを返す。版の違う値を、数字として出さないため。
  function decode(b) {
    if (!b || b.byteLength < LENGTH) return null;
    const head = b.getUint8(0);
    if ((head & 15) !== VERSION) return null;
    const type = head >> 4;
    const seq = b.getUint8(1);
    if (type === TYPE.FLIGHT) {
      const f = b.getUint16(6, true);
      const get = (flag, v) => (f & flag ? v : null);
      return {
        type: 'flight',
        seq,
        t: b.getUint32(2, true),
        pitot: get(FLAG.PITOT, b.getInt16(8, true) / 100),
        wind: get(FLAG.WIND, b.getInt16(10, true) / 100),
        alt: get(FLAG.ALT, b.getUint16(12, true) / 100),
        rpm: get(FLAG.RPM, b.getUint16(14, true) / 10),
        heading: get(FLAG.HEADING, b.getUint16(16, true) / 100),
        recording: !!(f & FLAG.RECORDING),
        recError: !!(f & FLAG.REC_ERROR),
        can: !!(f & FLAG.CAN),
        marks: b.getUint8(18),
        battery: b.getUint8(19) ? b.getUint8(19) * 0.05 : null, // 0は、測れていないことを示す
      };
    }
    for (const name of ['motion', 'control']) {
      if (type !== TYPE[name.toUpperCase()]) continue;
      const f = b.getUint16(6, true);
      const m = { type: name, seq, t: b.getUint32(2, true) };
      FIELDS[name].forEach(([key, flag, scale, signed], i) => {
        m[key] = f & flag ? (signed ? b.getInt16(8 + i * 2, true) : b.getUint16(8 + i * 2, true)) / scale : null;
      });
      if (name === 'control') m.servoBattery = b.getUint8(7) ? b.getUint8(7) / 10 : null;
      return m;
    }
    if (type === TYPE.POSITION) {
      const fix = b.getUint8(2);
      const age = b.getUint8(3) / 100;
      if (!fix) return { type: 'position', seq, fix: 0, age };
      const f = b.getUint8(19);
      const get = (flag, at) => (f & flag ? b.getUint16(at, true) / 100 : null);
      return {
        type: 'position',
        seq,
        fix,
        age,
        lat: b.getInt32(4, true) / 1e7,
        lon: b.getInt32(8, true) / 1e7,
        gs: get(POS.GS, 12),
        track: get(POS.TRACK, 14),
        acc: get(POS.ACC, 16),
        sats: b.getUint8(18),
      };
    }
    return null;
  }

  const Frame = { VERSION, TYPE, FLAG, POS, LENGTH, encodeFlight, encodePosition, encodeMotion, encodeControl, FIELDS, decode };
  if (typeof module === 'object' && module.exports) module.exports = Frame;
  else root.Frame = Frame;
})(typeof self === 'object' ? self : this);
