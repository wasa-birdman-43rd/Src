#include "input_monitor.hpp"

#include <algorithm>
#include <cmath>
#include <iterator>

namespace cockpit {
namespace {

// 自己診断の設計値と、許す差（Cockpit仕様 §8.5）。
constexpr float kSelfTestDesignA = 0.3377f * kFullScale;
constexpr float kSelfTestDesignB = 0.6623f * kFullScale;
constexpr float kSelfTestWide = 0.012f * kFullScale;    // 記録する前
constexpr float kSelfTestNarrow = 0.004f * kFullScale;  // 記録した後
constexpr float kGroundLimit = 0.002f * kFullScale;

constexpr int kMaxConsecutiveBad = 3;
constexpr int kMaxBadInWindow = 10;

bool is_bad(const AdcCycle& cycle, int frame) { return (cycle.bad_frames >> frame) & 1; }

bool self_test_ok(std::uint16_t code, std::uint16_t recorded, float design) {
    // 設計値から大きく外れた記録は使わない。
    const bool usable = std::abs(recorded - design) <= kSelfTestWide;
    return usable ? std::abs(code - static_cast<float>(recorded)) <= kSelfTestNarrow
                  : std::abs(code - design) <= kSelfTestWide;
}

bool self_tests_ok(const Settings& s, const AdcCycle& cycle) {
    return (is_bad(cycle, kGroundA) || cycle.code[kGroundA] <= kGroundLimit) &&
           (is_bad(cycle, kGroundB) || cycle.code[kGroundB] <= kGroundLimit) &&
           (is_bad(cycle, kSelfTestA) ||
            self_test_ok(cycle.code[kSelfTestA], s.self_test_a, kSelfTestDesignA)) &&
           (is_bad(cycle, kSelfTestB) ||
            self_test_ok(cycle.code[kSelfTestB], s.self_test_b, kSelfTestDesignB));
}

InputFault check_position(const AxisSettings& s, float wiper, float rtn) {
    if (wiper > s.high.wiper + kWindowMargin) return InputFault::kTooHigh;
    if (wiper < s.low.wiper - kWindowMargin) return InputFault::kTooLow;
    const float expected = expected_rtn(s, wiper);
    if (std::abs(rtn - expected) > kRtnTolerance * expected) return InputFault::kRtn;
    return InputFault::kNone;
}

}  // namespace

void NoiseFilter::reset(float value) {
    recent_.fill(value);
    smoothed_ = value;
}

float NoiseFilter::update(float value) {
    recent_[next_] = value;
    next_ = (next_ + 1) % recent_.size();
    std::array<float, 5> sorted = recent_;
    std::sort(sorted.begin(), sorted.end());
    smoothed_ += (sorted[sorted.size() / 2] - smoothed_) / (1 + kFilterTimeMs);  // 1 ms周期
    return smoothed_;
}

void InputMonitor::begin(const Settings& settings, TimeUs now) {
    *this = InputMonitor();
    settings_.seal(settings);
    state_.started = true;
    state_.settings_ok = true;
    state_.updated_at = now;
    for (AxisInput& axis : state_.axis) axis.candidate_since = now;
}

// この周期に、両軸を候補にする（または候補のまま続ける）ADCの異常があったか。
bool InputMonitor::adc_disturbed(const Settings& s, const AdcCycle& cycle, bool stalled) {
    int bad = 0;
    bool burst = false;
    for (int frame = 0; frame < kAdcFrameCount; ++frame) {
        if (is_bad(cycle, frame)) {
            ++bad;
            burst |= ++consecutive_bad_ >= kMaxConsecutiveBad;
        } else {
            consecutive_bad_ = 0;
        }
    }
    bad_total_ += bad - bad_counts_[bad_next_];
    bad_counts_[bad_next_] = static_cast<std::uint8_t>(bad);
    bad_next_ = (bad_next_ + 1) % static_cast<int>(std::size(bad_counts_));

    const bool severe = stalled || cycle.device_fault || !self_tests_ok(s, cycle);
    if (!adc_candidate_) {
        adc_candidate_ = severe || burst || bad_total_ >= kMaxBadInWindow;
        adc_clean_samples_ = 0;
        return adc_candidate_;
    }
    // 候補の間は、フレーム1つの異常も新しい異常とみなす。100 msの計数は、解除の条件に含めない。
    if (severe || bad > 0) {
        adc_clean_samples_ = 0;
        return true;
    }
    if (++adc_clean_samples_ >= kReleaseSamples) {
        adc_candidate_ = false;
        std::fill(std::begin(bad_counts_), std::end(bad_counts_), std::uint8_t{0});
        bad_total_ = 0;
    }
    return false;
}

void InputMonitor::adopt(const AxisSettings& s, int index, float value, TimeUs now) {
    Axis& axis = axes_[index];
    AxisInput& out = state_.axis[index];
    axis.has_reference = true;
    axis.reference = value;
    axis.reference_at = now;
    out.code = axis.filter.update(value);
    axis.history[axis.next] = out.code;
    axis.next = (axis.next + 1) % kHoldSamples;

    const bool near_center = std::abs(stick_deflection(s, value)) <= kNeutralBand &&
                             std::abs(stick_deflection(s, out.code)) <= kNeutralBand;
    axis.neutral_samples = near_center ? std::min(axis.neutral_samples + 1, kNeutralSamples) : 0;
    out.neutral = axis.neutral_samples >= kNeutralSamples;
}

void InputMonitor::step_axis(const AxisSettings& s, int index, const AdcCycle& cycle,
                             bool adc_disturbed, TimeUs fault_at, TimeUs now) {
    Axis& axis = axes_[index];
    AxisInput& out = state_.axis[index];
    const int wiper_frame = index == kRudder ? kRudderWiper : kElevatorWiper;
    const int rtn_frame = index == kRudder ? kRudderRtn : kElevatorRtn;
    const float value = cycle.code[wiper_frame];

    InputFault fault = InputFault::kNone;
    if (adc_disturbed) {
        fault = InputFault::kAdc;
    } else if (is_bad(cycle, wiper_frame) || is_bad(cycle, rtn_frame)) {
        return;  // 前の値を使う。正常とも異常とも数えない
    } else {
        fault = check_position(s, value, cycle.code[rtn_frame]);
        if (fault == InputFault::kNone && axis.has_reference) {
            // 候補の間は値を採用しないので、経過時間が延び、許す差も広がる（2026-12-31決定）。
            const TimeUs elapsed = std::max(now - axis.reference_at, kSamplePeriodUs);
            const float limit = kMaxRatePerSecond * half_span(s) * elapsed / 1'000'000;
            if (std::abs(value - axis.reference) > limit) fault = InputFault::kJump;
        }
    }

    if (fault != InputFault::kNone) {
        axis.normal_samples = 0;
        axis.neutral_samples = 0;
        if (!out.candidate) {
            out.candidate = true;
            out.candidate_since = fault_at;
            out.code = axis.history[axis.next];
        }
        out.fault = fault;
        return;
    }

    if (out.candidate) {
        if (++axis.normal_samples < kReleaseSamples) return;
        // 長く途切れた後は、古い値を混ぜない。
        if (!axis.has_reference || now - out.candidate_since >= kConfirmUs) {
            axis.filter.reset(value);
            std::fill(std::begin(axis.history), std::end(axis.history), value);
        }
        out.candidate = false;
        out.fault = InputFault::kNone;
        axis.normal_samples = 0;
    }
    adopt(s, index, value, now);
}

const InputState& InputMonitor::step(const AdcCycle& cycle, TimeUs now) {
    const TimeUs previous = state_.updated_at;
    const bool stalled = now - previous >= kInputStallUs;
    state_.updated_at = now;

    Settings settings;
    state_.settings_ok = settings_.open(settings);
    if (!state_.settings_ok) return state_;

    const bool disturbed = adc_disturbed(settings, cycle, stalled);
    for (int i = 0; i < kAxisCount; ++i) {
        if (!is_valid(settings.axis[i])) continue;  // 未校正の軸は、候補のまま使わない
        step_axis(settings.axis[i], i, cycle, disturbed, stalled ? previous : now, now);
    }
    return state_;
}

}  // namespace cockpit
