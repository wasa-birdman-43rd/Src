// Tailの設定と、設定から決まる舵の位置。位置の単位はICSの目盛り。
#pragma once

#include <algorithm>
#include <cstdint>

#include "protocol/can_messages.hpp"

namespace tail {

// 軸の番号。配列の添字に使う。
inline constexpr int kRudder = 0;
inline constexpr int kElevator = 1;
inline constexpr int kAxisCount = 2;

// ICSで指令できる位置の範囲。0を送るとサーボが脱力するので、範囲外は送らない。
inline constexpr int kIcsMin = 3500;
inline constexpr int kIcsMax = 11500;

// すべてint16_tにして、詰め物のバイトを作らない（CRCで検査するため）。
struct AxisSettings {
    std::int16_t center;       // 舵の中立
    std::int16_t lower;        // 下限
    std::int16_t upper;        // 上限
    std::int16_t direction;    // 舵面の向き。+1か-1
    std::int16_t stick_plus;   // 操縦桿が+10000のときの移動量
    std::int16_t stick_minus;  // 操縦桿が-10000のときの移動量（正の値）
    std::int16_t trim_range;   // トリムが±10000のときの移動量。トリムの無い軸は0
    std::int16_t launch_trim;  // 発進時のトリム（-10000〜+10000）
};

struct Settings {
    AxisSettings axis[kAxisCount];
};

inline bool is_normalized(int value) {
    return value >= protocol::kCommandMin && value <= protocol::kCommandMax;
}

inline bool is_valid(const AxisSettings& s) {
    constexpr int kMaxRange = kIcsMax - kIcsMin;
    return kIcsMin <= s.lower && s.lower < s.center && s.center < s.upper && s.upper <= kIcsMax &&
           (s.direction == 1 || s.direction == -1) && s.stick_plus > 0 &&
           s.stick_plus <= kMaxRange && s.stick_minus > 0 && s.stick_minus <= kMaxRange &&
           s.trim_range >= 0 && s.trim_range <= kMaxRange && is_normalized(s.launch_trim);
}

inline bool is_valid(const Settings& s) {
    return is_valid(s.axis[kRudder]) && is_valid(s.axis[kElevator]);
}

// 操縦桿の分の移動量。舵面の向きを掛ける前の値。
inline float stick_offset(const AxisSettings& s, int stick) {
    const int range = stick >= 0 ? s.stick_plus : s.stick_minus;
    return static_cast<float>(stick) * range / protocol::kCommandMax;
}

inline float trim_offset(const AxisSettings& s, int trim) {
    return static_cast<float>(trim) * s.trim_range / protocol::kCommandMax;
}

// 位置 = 中立 + 向き ×（操縦桿 + トリム）。必ず下限〜上限に収める。
inline float surface_position(const AxisSettings& s, int stick, int trim) {
    const float position = s.center + s.direction * (stick_offset(s, stick) + trim_offset(s, trim));
    return std::clamp(position, static_cast<float>(s.lower), static_cast<float>(s.upper));
}

}  // namespace tail
