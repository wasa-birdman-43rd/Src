// Cockpitの設定と、設定から決まる操縦桿の指令。
//
// 操縦桿の値は、ADCの16 bitのコードで持つ。0〜65536が、操縦桿の電源（JOY_SUP）の0〜100 %にあたる。
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>

#include "core/types.hpp"
#include "protocol/can_messages.hpp"

namespace cockpit {

using core::kAxisCount;
using core::kElevator;
using core::kRudder;
using core::TimeUs;

inline constexpr float kFullScale = 65536;

// 「仮」の値は、実機で測ってから決める。
inline constexpr float kMinHalfSpan = 0.20f * kFullScale;  // 仮。校正の中立から両端までの最小の幅
inline constexpr float kNeutralBand = 0.10f;  // 仮。中立付近とみなす幅（片側の幅に対する割合）

// 下の構造体か値の意味を変えたら、1増やす。前の版で保存した設定は使えなくなる。
inline constexpr std::uint16_t kSettingsVersion = 2;

// 校正で取り込む1点が、正常な回路で出る値か。線が切れたり短絡したりしたまま校正すると、外れる。
// 範囲は仮。計算では、操縦桿の値が80 %FS以下、RTNが6.1〜8.3 %FS（Cockpit仕様 §8.5）。
inline bool is_plausible(float wiper, float rtn) {
    return wiper <= 0.85f * kFullScale && rtn >= 0.04f * kFullScale && rtn <= 0.12f * kFullScale;
}

// すべて16 bitにして、詰め物のバイトを作らない（CRCで検査するため）。
struct AxisSettings {
    // 校正で取り込む、操縦桿の値と、そのときのRTNの値。指令の＋は、右か手前へ倒す向き。
    // 向きは、＋と−の端の大小で決まる。
    std::uint16_t minus;  // −の端（左か前）
    std::uint16_t minus_rtn;
    std::uint16_t center;  // 手を離したとき
    std::uint16_t center_rtn;
    std::uint16_t plus;  // ＋の端（右か手前）
    std::uint16_t plus_rtn;

    // 操舵感。割合は10000を100 %とする。
    std::uint16_t smoothing_ms;  // なめらかさ（時定数）
    std::uint16_t deadband;      // 中央の不感帯
    std::uint16_t gain;          // 効き
    std::uint16_t softness;      // 中央の穏やかさ
};

struct TrimSettings {
    std::uint16_t step;        // 1回の押下で変わる量
    std::uint16_t per_second;  // 長押しで1秒に変わる量
};
inline constexpr TrimSettings kDefaultTrim = {150, 2500};  // 仮

// 校正のときに記録した、自己診断の値。0なら未記録
struct SelfTest {
    std::uint16_t a;
    std::uint16_t b;
};

// 自己診断の設計値と、記録する前に許す差（Cockpit仕様 §8.5）。差は仮（OPEN-04）。
inline constexpr float kSelfTestDesignA = 0.3377f * kFullScale;
inline constexpr float kSelfTestDesignB = 0.6623f * kFullScale;
inline constexpr float kSelfTestWide = 0.012f * kFullScale;

inline bool is_plausible(const SelfTest& s) {
    return std::abs(s.a - kSelfTestDesignA) <= kSelfTestWide &&
           std::abs(s.b - kSelfTestDesignB) <= kSelfTestWide;
}

struct Settings {
    AxisSettings axis[kAxisCount];
    TrimSettings trim;
    SelfTest self_test;
};

// 校正のほかを、始める値（maintenance_tool.md §7.4）にした設定。
inline constexpr AxisSettings kDefaultAxis = {.minus = 0,
                                              .minus_rtn = 0,
                                              .center = 0,
                                              .center_rtn = 0,
                                              .plus = 0,
                                              .plus_rtn = 0,
                                              .smoothing_ms = 100,
                                              .deadband = 200,
                                              .gain = 10000,
                                              .softness = 0};
inline constexpr Settings kDefaultSettings = {{kDefaultAxis, kDefaultAxis}, kDefaultTrim, {0, 0}};

// 校正と操舵感が使えるか。0で埋まった設定（未校正）は不合格になる。
// 操舵感とトリムの範囲は仮（Docsの maintenance_tool.md §7.4）。
inline bool is_valid(const AxisSettings& s) {
    const int sign = s.plus > s.minus ? 1 : -1;
    const int span = sign * (s.plus - s.minus);
    const int minus_side = sign * (s.center - s.minus);
    const int plus_side = sign * (s.plus - s.center);
    return is_plausible(s.minus, s.minus_rtn) && is_plausible(s.center, s.center_rtn) &&
           is_plausible(s.plus, s.plus_rtn) && minus_side >= kMinHalfSpan &&
           plus_side >= kMinHalfSpan && minus_side >= 0.4f * span && minus_side <= 0.6f * span &&
           s.smoothing_ms <= 500 && s.deadband <= 1000 && s.gain >= 3000 && s.gain <= 10000 &&
           s.softness <= 6000;
}

inline bool is_valid(const TrimSettings& s) {
    return s.step >= 50 && s.step <= 500 && s.per_second >= 500 && s.per_second <= 5000;
}

// 校正の中立から両端までの幅の平均。変化率の単位に使う。
inline float half_span(const AxisSettings& s) { return std::abs(s.plus - s.minus) / 2.0f; }

// 操縦桿の値を、中立が0、両端が±1の量に直す。
inline float stick_deflection(const AxisSettings& s, float code) {
    const float plus = (code - s.center) / (s.plus - s.center);
    if (plus >= 0) return std::min(plus, 1.0f);
    return -std::min((code - s.center) / (s.minus - s.center), 1.0f);
}

// その操縦桿の位置で、正常なら出るはずのRTNの値。校正の3点の間を直線でつなぐ。
inline float expected_rtn(const AxisSettings& s, float code) {
    const float deflection = stick_deflection(s, code);
    const int end_rtn = deflection >= 0 ? s.plus_rtn : s.minus_rtn;
    return s.center_rtn + std::abs(deflection) * (end_rtn - s.center_rtn);
}

// 操舵感を加えた指令（平滑化の前）。Docsの maintenance_tool.md §7.4。
inline float shape_command(const AxisSettings& s, float deflection) {
    constexpr float kPercent100 = 10000;
    const float deadband = s.deadband / kPercent100;
    const float softness = s.softness / kPercent100;
    const float x = std::max(0.0f, (std::abs(deflection) - deadband) / (1 - deadband));
    const float shaped = (1 - softness) * x + softness * x * x * x;
    return std::copysign(shaped * s.gain, deflection);
}

}  // namespace cockpit
