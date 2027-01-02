// 操舵CANの共有定義。CAN IDとペイロードは、このファイルにだけ書く。
//
// 正本はDocsの interface/can_id_list.md と specifications/steering_can_interface.md、ビットの並びは
// decisions/records/ の 2027-01-01_can-steering-frames.md（操舵）、2027-01-02_power-over-can.md
// （電圧と電流）、2027-01-02_status-can.md（状態と時刻）。ここに無いIDは未決定なので、使わない。
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>

namespace protocol {

inline constexpr std::uint32_t kBitrate = 500'000;  // CAN 2.0、500 kbps
inline constexpr std::uint32_t kTimeoutMs = 300;    // CANタイムアウトの初期値
// タイムアウト後、最後の有効なトリム位置へ戻す時間（約0.7 s）
inline constexpr std::uint32_t kReturnToTrimMs = 700;

// 操縦桿の指令とトリムは、-10000〜+10000 を -100〜+100 % として扱う。
inline constexpr std::int16_t kCommandMin = -10000;
inline constexpr std::int16_t kCommandMax = 10000;
inline constexpr bool is_normalized(int value) {
    return value >= kCommandMin && value <= kCommandMax;
}

// 通信の版。値の意味や並びを変えたら上げる。0は使わない（全部0のフレームを捨てるため）。
inline constexpr std::uint16_t kVersion = 1;

using Sequence = std::uint16_t;  // 送るたびに1進め、65535の次は0に戻る

// 以下の配列は、ラダー、エレベーターの順。

// 操縦桿の指令。Cockpit→Tail、50 Hz。
struct Stick {
    static constexpr std::uint32_t kId = 0x020;
    std::int16_t stick[2];
    bool valid[2];  // falseの軸は、Tailがトリムの位置へ戻す
    Sequence sequence;
};

// トリム。Cockpit→Tail、50 Hz。Cockpitのトリムが決まるまでは送らない。
struct Trim {
    static constexpr std::uint32_t kId = 0x021;
    std::int16_t trim[2];
    Sequence sequence;
};

// Tailが持つトリム。Tail→Cockpit、10 Hz。receivedもlaunchもfalseなら、値は使えない。
struct TailTrim {
    static constexpr std::uint32_t kId = 0x245;
    std::int16_t trim[2];
    bool received;      // Cockpitから受けた値
    bool launch;        // 設定に保存した、発進時の値
    Sequence sequence;  // 最後に受けた0x021の番号
};

// 電圧と電流。測る場所ごとに1本、1回測るごとに送る（約10 Hz）。どの場所も、IDのほかは同じ形。
struct Power {
    std::uint32_t id;
    std::uint16_t millivolts;
    std::int16_t milliamps;  // 電池から負荷へ流れる向きが正
    bool valid;              // falseなら測れていない。値は0にする
    Sequence sequence;       // その場所を測るたびに1進める
};
inline constexpr std::uint32_t kCockpitBatteryId = 0x221, kCockpitVddId = 0x223,
                               kCockpitBuckId = 0x224;
inline constexpr std::uint32_t kTailBatteryId = 0x241, kTailVddId = 0x243, kTailBuckId = 0x244,
                               kTailRudderId = 0x246, kTailElevatorId = 0x247;

// ここから下の、状態と時刻は、表示、記録、点検だけに使う。操舵指令を変えない。まだ送っていない。

// 時刻同期。Cockpit→Tail、計測基板、10 Hz。
struct TimeSync {
    static constexpr std::uint32_t kId = 0x220;
    std::uint32_t milliseconds;  // Cockpitが起動してからの時刻
    std::uint16_t session_id;    // 起動ごとの乱数。0は使わない
    Sequence sequence;           // 下位12 bitだけを送る
};

// 起動報告。1 Hz。どちらの基板も、IDのほかは同じ形。
inline constexpr std::uint32_t kCockpitBootId = 0x22F, kTailBootId = 0x24F;
struct Boot {
    std::uint32_t id;
    std::uint32_t git_hash;      // 先頭8桁
    std::uint16_t settings_crc;  // 起動時に読んだ設定のCRC-32の下位16 bit。使えなければ0
    std::uint8_t reset_reason;   // esp_reset_reason()の値（0〜15）
    bool modified;               // コミットしていない変更を含む
    bool settings_ok;
    bool only_copy;  // 設定が片方の組しか残っていない
};

// Tailの診断。10 Hz。回数は起動時に0へ戻り、上限で止める。
struct TailDiagnostics {
    static constexpr std::uint32_t kId = 0x242;
    std::uint16_t missed;       // 0x020の欠落数
    std::uint8_t timeouts;      // 0x020が途絶えた回数
    std::uint8_t longest_gap;   // 0x020の最大の途絶時間 [20 ms]
    std::uint8_t tx_errors;     // CANの送信エラーカウンタ
    std::uint8_t rx_errors;     // CANの受信エラーカウンタ
    std::uint8_t no_reply;      // サーボが返信しなかった回数。2台の合計
    std::uint8_t can_restarts;  // CANを始め直した回数（0〜15）
};

// サーボの角度。舵の中立から、操舵指令の正の向きを正として、0.01度単位で表す。
// 8000目盛りを270度とした固定の換算で、舵面の角度ではない。
struct ServoAngles {
    std::int16_t centidegrees[2];
    bool valid[2];        // falseなら、値は0にする
    std::uint16_t cycle;  // 組の番号。下位10 bitだけを送る。同じ回の2本に、同じ番号を入れる
};

// サーボへ送った指令。Tail→Cockpit、計測基板、50 Hz。
struct ServoCommand {
    static constexpr std::uint32_t kId = 0x248;
    ServoAngles angles;
    Sequence stick_sequence;  // 最後に使った0x020の番号
};

// 実位置と操舵の状態。Tail→Cockpit、計測基板、50 Hz。
struct ServoPosition {
    static constexpr std::uint32_t kId = 0x249;
    ServoAngles angles;
    std::uint8_t phase[2];  // 0：待機、1：追いつき中、2：通常、3：戻り中、4：トリムの位置で待機
    bool limited[2];        // 上限か下限で止められた
    bool servo_fault[2];    // サーボが続けて返信しない
    bool maintenance;
    std::uint8_t trim_source;  // 0：無い、1：推定、2：再起動の前に受けた値、3：受けた値
};

using Payload = std::array<std::uint8_t, 8>;

namespace detail {

// 全部のメッセージに共通の並び。16 bitずつ、下位のバイトを先に置く。最後の4 bitは通信の版。
constexpr Payload pack_words(int first, int second, Sequence sequence, int flags) {
    const int words[] = {first, second, sequence, (kVersion << 12) | flags};
    Payload payload{};
    for (std::size_t i = 0; i < std::size(words); ++i) {
        const auto word = static_cast<std::uint16_t>(words[i]);
        payload[2 * i] = static_cast<std::uint8_t>(word & 0xFF);
        payload[2 * i + 1] = static_cast<std::uint8_t>(word >> 8);
    }
    return payload;
}

// 操舵の3本に共通の中身
struct Fields {
    std::int16_t value[2];
    Sequence sequence;
    bool bit[2];
};

constexpr Payload pack(const Fields& fields) {
    return pack_words(fields.value[0], fields.value[1], fields.sequence,
                      (fields.bit[1] ? 2 : 0) | (fields.bit[0] ? 1 : 0));
}

// 版が違うか、値が範囲外なら、nulloptを返す。
constexpr std::optional<Fields> unpack(const Payload& payload) {
    const auto word = [&](std::size_t i) {
        return static_cast<std::uint16_t>(payload[2 * i] | (payload[2 * i + 1] << 8));
    };
    const std::uint16_t flags = word(3);
    const Fields fields{{static_cast<std::int16_t>(word(0)), static_cast<std::int16_t>(word(1))},
                        word(2),
                        {(flags & 1) != 0, (flags & 2) != 0}};
    if (flags >> 12 != kVersion || !is_normalized(fields.value[0]) ||
        !is_normalized(fields.value[1])) {
        return std::nullopt;
    }
    return fields;
}

}  // namespace detail

constexpr Payload pack(const Stick& m) {
    return detail::pack({{m.stick[0], m.stick[1]}, m.sequence, {m.valid[0], m.valid[1]}});
}
constexpr Payload pack(const Trim& m) {
    return detail::pack({{m.trim[0], m.trim[1]}, m.sequence, {false, false}});
}
constexpr Payload pack(const TailTrim& m) {
    return detail::pack({{m.trim[0], m.trim[1]}, m.sequence, {m.received, m.launch}});
}
constexpr Payload pack(const Power& m) {
    return detail::pack_words(m.millivolts, m.milliamps, m.sequence, m.valid ? 1 : 0);
}

constexpr Payload pack(const TimeSync& m) {
    return detail::pack_words(static_cast<int>(m.milliseconds & 0xFFFF),
                              static_cast<int>(m.milliseconds >> 16), m.session_id,
                              m.sequence & 0xFFF);
}
constexpr Payload pack(const Boot& m) {
    const int flags = (m.modified ? 1 : 0) | (m.reset_reason & 0xF) << 1 |
                      (m.settings_ok ? 1 << 5 : 0) | (m.only_copy ? 1 << 6 : 0);
    return detail::pack_words(static_cast<int>(m.git_hash & 0xFFFF),
                              static_cast<int>(m.git_hash >> 16), m.settings_crc, flags);
}
constexpr Payload pack(const TailDiagnostics& m) {
    return detail::pack_words(m.missed, m.timeouts | m.longest_gap << 8,
                              static_cast<Sequence>(m.tx_errors | m.rx_errors << 8),
                              m.no_reply | (m.can_restarts & 0xF) << 8);
}
namespace detail {
constexpr Payload pack_angles(const ServoAngles& a, std::uint16_t word) {
    return pack_words(a.centidegrees[0], a.centidegrees[1], word,
                      (a.valid[0] ? 1 : 0) | (a.valid[1] ? 2 : 0) | (a.cycle & 0x3FF) << 2);
}
}  // namespace detail
constexpr Payload pack(const ServoCommand& m) {
    return detail::pack_angles(m.angles, m.stick_sequence);
}
constexpr Payload pack(const ServoPosition& m) {
    const int state = (m.phase[0] & 7) | (m.phase[1] & 7) << 3 | (m.limited[0] ? 1 << 6 : 0) |
                      (m.limited[1] ? 1 << 7 : 0) | (m.servo_fault[0] ? 1 << 8 : 0) |
                      (m.servo_fault[1] ? 1 << 9 : 0) | (m.maintenance ? 1 << 10 : 0) |
                      (m.trim_source & 3) << 11;
    return detail::pack_angles(m.angles, static_cast<std::uint16_t>(state));
}

// 受けた8バイトを、unpack<Stick>(payload) のように取り出す。使えなければ、nulloptを返す。
template <typename Message>
std::optional<Message> unpack(const Payload& payload) = delete;

template <>
[[nodiscard]] constexpr std::optional<Stick> unpack<Stick>(const Payload& payload) {
    const auto f = detail::unpack(payload);
    if (!f) return std::nullopt;
    return Stick{{f->value[0], f->value[1]}, {f->bit[0], f->bit[1]}, f->sequence};
}
template <>
[[nodiscard]] constexpr std::optional<Trim> unpack<Trim>(const Payload& payload) {
    const auto f = detail::unpack(payload);
    if (!f) return std::nullopt;
    return Trim{{f->value[0], f->value[1]}, f->sequence};
}
template <>
[[nodiscard]] constexpr std::optional<TailTrim> unpack<TailTrim>(const Payload& payload) {
    const auto f = detail::unpack(payload);
    if (!f) return std::nullopt;
    return TailTrim{{f->value[0], f->value[1]}, f->bit[0], f->bit[1], f->sequence};
}

}  // namespace protocol
