// 操舵CANの共有定義。CAN IDとペイロードは、このファイルにだけ書く。
//
// 正本はDocsの interface/can_id_list.md と specifications/steering_can_interface.md、ビットの並びは
// decisions/records/ の 2027-01-01_can-steering-frames.md（操舵）と 2027-01-02_power-over-can.md
// （電圧と電流）。ここに無いIDは未決定なので、使わない。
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
