#include "steering.hpp"

#include <algorithm>
#include <cmath>

namespace cockpit {
namespace {
bool is_steering(AxisPhase phase) {
    return phase == AxisPhase::kActive || phase == AxisPhase::kHolding;
}
}  // namespace

void Steering::begin(const Settings& settings, bool skip_neutral, TimeUs now) {
    settings_.seal(settings);
    settings_corrupted_ = false;
    began_at_ = last_step_at_ = now;
    for (int i = 0; i < kAxisCount; ++i) {
        axes_[i] = Axis{};
        if (is_valid(settings.axis[i])) axes_[i].phase = AxisPhase::kWaiting;
        axes_[i].skip_neutral = skip_neutral;
    }
}

void Steering::update_phase(Axis& axis, const InputState& input, const AxisInput& in, TimeUs now) {
    if (axis.phase == AxisPhase::kUncalibrated) return;

    // 取込みが止まっていれば、止まった時刻から候補とみなす。
    const bool stalled = now - input.updated_at >= kInputStallUs;
    if (in.candidate || stalled) {
        const TimeUs since = in.candidate ? in.candidate_since : input.updated_at;
        if (now - since >= kConfirmUs) {
            axis.phase = AxisPhase::kFault;
            axis.skip_neutral = false;  // 異常からの復帰では、中立を待つ
        } else if (axis.phase == AxisPhase::kActive) {
            axis.phase = AxisPhase::kHolding;
        }
        return;
    }

    const bool active = is_steering(axis.phase) || in.neutral || axis.skip_neutral;
    axis.phase = active ? AxisPhase::kActive : AxisPhase::kWaiting;
}

StickCommand Steering::step(const InputState& input, TimeUs now) {
    StickCommand out{};
    out.made_at = now;
    const TimeUs elapsed = std::clamp<TimeUs>(now - last_step_at_, 0, kMaxStepUs);
    last_step_at_ = now;

    // begin()より前に検査した入力は、前の設定によるものなので使わない。
    const bool started = input.started && input.updated_at > began_at_;
    Settings settings{};
    settings_corrupted_ = !settings_.open(settings) || (started && !input.settings_ok);
    for (int i = 0; i < kAxisCount; ++i) {
        Axis& axis = axes_[i];
        const bool was_steering = is_steering(axis.phase);
        if (settings_corrupted_) {
            axis.phase = AxisPhase::kFault;
            axis.skip_neutral = false;
        } else if (started) {
            update_phase(axis, input, input.axis[i], now);
        }
        // 0・無効を送る。滑らかに戻すのは、Tailの役割。入力が無い周期の値（0）は、操縦桿の端にあたる。
        if (stopped_ || !started || !is_steering(axis.phase)) continue;
        const AxisSettings& s = settings.axis[i];
        const float target = shape_command(s, stick_deflection(s, input.axis[i].code));
        // 有効にした直後は、今の操縦桿の値から始める。0から始めると、Tailがすぐに追いついて
        // 変化率の制限を終え、その後の立ち上がりで舵が速く動く。
        if (!was_steering) axis.command = target;
        if (elapsed > 0) {
            const float smoothing_us = s.smoothing_ms * 1000.0f;
            axis.command += (target - axis.command) * elapsed / (smoothing_us + elapsed);
        }
        out.stick[i] = static_cast<std::int16_t>(std::lround(axis.command));
        out.valid[i] = 1;
    }
    return out;
}

std::optional<protocol::Stick> StickSender::step(const core::Sealed<StickCommand>& latest,
                                                 TimeUs now) {
    StickCommand command{};
    if (!latest.open(command)) {
        if (received_) {  // 最初の指令が届く前は、壊れたとみなさない
            ++consecutive_corrupted_;
            ++corrupted_count_;
        }
        return std::nullopt;
    }
    received_ = true;
    consecutive_corrupted_ = 0;
    if (now - command.made_at >= kStaleCommandUs) return std::nullopt;

    protocol::Stick frame{};
    for (int i = 0; i < kAxisCount; ++i) {
        frame.stick[i] = command.stick[i];
        frame.valid[i] = command.valid[i] == 1;
    }
    frame.sequence = sequence_++;
    return frame;
}

}  // namespace cockpit
