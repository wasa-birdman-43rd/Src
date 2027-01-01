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
inline constexpr std::uint16_t kSettingsVersion = 1;

// 校正で取り込んだ1点。
struct Point {
    std::uint16_t wiper;  // 操縦桿の値
    std::uint16_t rtn;    // そのときのRTNの値
};

// 正常な回路で出る値か。線が切れたり短絡したりしたまま校正すると、外れる。
// 範囲は仮。計算では、操縦桿の値が80 %FS以下、RTNが6.1〜8.3 %FS（Cockpit仕様 §8.5）。
inline bool is_plausible(const Point& p) {
    return p.wiper <= 0.85f * kFullScale && p.rtn >= 0.04f * kFullScale &&
           p.rtn <= 0.12f * kFullScale;
}

// すべて16 bitにして、詰め物のバイトを作らない（CRCで検査するため）。
struct AxisSettings {
    Point low;               // 値が最も小さい端
    Point center;            // 手を離したとき
    Point high;              // 値が最も大きい端
    std::int16_t direction;  // 値が増える向きが、指令の＋なら+1、−なら-1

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

struct Settings {
    AxisSettings axis[kAxisCount];
    TrimSettings trim;
    std::uint16_t self_test_a;  // 整備で記録した自己診断の値。0なら未記録
    std::uint16_t self_test_b;
};

// 校正と操舵感が使えるか。0で埋まった設定（未校正）は不合格になる。
// 操舵感とトリムの範囲は仮（Docsの maintenance_tool.md §7.4）。
inline bool is_valid(const AxisSettings& s) {
    const int span = s.high.wiper - s.low.wiper;
    const int lower = s.center.wiper - s.low.wiper;
    const int upper = s.high.wiper - s.center.wiper;
    return is_plausible(s.low) && is_plausible(s.center) && is_plausible(s.high) &&
           lower >= kMinHalfSpan && upper >= kMinHalfSpan && lower >= 0.4f * span &&
           lower <= 0.6f * span && (s.direction == 1 || s.direction == -1) &&
           s.smoothing_ms <= 500 && s.deadband <= 1000 && s.gain >= 3000 && s.gain <= 10000 &&
           s.softness <= 6000;
}

inline bool is_valid(const TrimSettings& s) {
    return s.step >= 50 && s.step <= 500 && s.per_second >= 500 && s.per_second <= 5000;
}

// 校正の中立から両端までの幅の平均。変化率の単位に使う。
inline float half_span(const AxisSettings& s) { return (s.high.wiper - s.low.wiper) / 2.0f; }

// 操縦桿の値を、中立が0、両端が±1の量に直す。
inline float stick_deflection(const AxisSettings& s, float code) {
    const float offset = code - s.center.wiper;
    const int range = offset >= 0 ? s.high.wiper - s.center.wiper : s.center.wiper - s.low.wiper;
    return s.direction * std::clamp(offset / range, -1.0f, 1.0f);
}

// その操縦桿の位置で、正常なら出るはずのRTNの値。校正の3点の間を直線でつなぐ。
inline float expected_rtn(const AxisSettings& s, float code) {
    const Point& end = code >= s.center.wiper ? s.high : s.low;
    const float ratio = (code - s.center.wiper) / (end.wiper - s.center.wiper);
    return s.center.rtn + std::clamp(ratio, 0.0f, 1.0f) * (end.rtn - s.center.rtn);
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
