#include "steering.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>

namespace tail {
namespace {

// 変化率を制限して、目標へ近づける。
float move_toward(float from, float to, float max_change) {
    return from + std::clamp(to - from, -max_change, max_change);
}

float catch_up_change(const AxisSettings& s, TimeUs elapsed) {
    const int travel = std::max(s.upper - s.center, s.center - s.lower);
    return static_cast<float>(travel) * elapsed / kCatchUpFullTravelUs;
}

}  // namespace

void Steering::begin(const std::optional<Settings>& settings, bool use_retained, TimeUs now) {
    last_command_at_ = now;
    last_step_at_ = now;
    inhibited_ = !settings || !is_valid(*settings);
    if (!inhibited_) {
        settings_.seal(*settings);
        if (use_retained) load_retained(*settings);
    }
    // 使わなかった古い値を、次の再起動で使わないようにする。
    save_retained();
}

void Steering::load_retained(const Settings& settings) {
    RetainedState state{};
    if (!retained_.open(state)) return;
    bool position_ok = state.position_valid == 1;
    bool trim_ok = state.trim_valid == 1;
    for (int i = 0; i < kAxisCount; ++i) {
        const AxisSettings& s = settings.axis[i];
        position_ok &= s.lower <= state.position[i] && state.position[i] <= s.upper;
        trim_ok &= is_normalized(state.trim[i]);
    }
    for (int i = 0; i < kAxisCount; ++i) {
        if (position_ok) {
            axes_[i].position = state.position[i];
            axes_[i].sent = true;
        }
        if (trim_ok) trim_[i] = state.trim[i];
    }
    if (trim_ok) trim_source_ = TrimSource::kRetained;
}

void Steering::save_retained() {
    RetainedState state{};
    // 読んだだけで、まだ送っていない位置は残さない。次の起動までに、手や風で動くことがある。
    state.position_valid = axes_[kRudder].sent && axes_[kElevator].sent;
    // 推定したトリムは残さない。もう一度再起動したら、推定し直す。
    state.trim_valid = has_received_trim();
    for (int i = 0; i < kAxisCount; ++i) {
        state.position[i] = static_cast<std::int16_t>(std::lround(axes_[i].position.value_or(0)));
        state.trim[i] = trim_[i];
    }
    retained_.seal(state);
}

void Steering::on_servo_reply(int index, std::optional<int> position) {
    Axis& axis = axes_[index];
    if (!position) {
        axis.missed = std::min(axis.missed + 1, kServoFaultCount);
        return;
    }
    const bool recovered = axis.missed >= kServoFaultCount;
    axis.missed = 0;
    // 動かし始めるまでは、手や風で動いた分も追う。残したRAMの値があれば、そちらを使う。
    if (axis.sent && !recovered) return;
    axis.position = static_cast<float>(*position);
    // 速さを制限する段階へ移す。トリムへ戻す途中なら、戻す時間を数え直さない。
    if (axis.phase == AxisPhase::kNormal) axis.phase = AxisPhase::kCatchUp;
    if (axis.phase == AxisPhase::kReturning) axis.phase = AxisPhase::kAtTrim;
}

bool Steering::on_stick(const protocol::Stick& command, TimeUs received_at) {
    for (std::int16_t stick : command.stick) {
        if (!is_normalized(stick)) return false;
    }
    // 番号が戻るのは、Cockpitの再起動で起きるので受け入れる。同じ番号だけを捨てる。
    if (command_ && command.sequence == command_->sequence) return false;
    command_ = command;
    last_command_at_ = received_at;
    return true;
}

bool Steering::on_trim(const protocol::Trim& command) {
    for (std::int16_t trim : command.trim) {
        if (!is_normalized(trim)) return false;
    }
    for (int i = 0; i < kAxisCount; ++i) {
        // 途絶の間に変わった値や、推定した値と違う値が届いたときは、舵を急に動かさない。
        // 指令が無ければ、次の周期に、新しいトリムへ戻し直す。
        const bool jumped = std::abs(command.trim[i] - trim_[i]) > kTrimJump;
        if (jumped && axes_[i].phase != AxisPhase::kWaiting) axes_[i].phase = AxisPhase::kCatchUp;
        trim_[i] = command.trim[i];
    }
    trim_source_ = TrimSource::kReceived;
    trim_sequence_ = command.sequence;
    return true;
}

protocol::TailTrim Steering::trim_report() const {
    // 整備モードで設定を書き換えているときは、古い発進時の値をCockpitに採用させない。
    if (holding_) return {};
    if (has_received_trim()) {
        return {{trim_[kRudder], trim_[kElevator]}, true, false, trim_sequence_};
    }
    Settings settings{};
    if (inhibited_ || !settings_.open(settings)) return {};
    return {{settings.axis[kRudder].launch_trim, settings.axis[kElevator].launch_trim},
            false,
            true,
            trim_sequence_};
}

void Steering::estimate_trim_if_needed(const Settings& settings, bool fresh, TimeUs now) {
    if (trim_source_ != TrimSource::kUnknown) return;
    if (!command_ || !fresh) {
        waiting_trim_since_.reset();
        return;
    }
    if (!waiting_trim_since_) waiting_trim_since_ = now;
    if (now - *waiting_trim_since_ < kTrimWaitUs) return;
    // 返信の無いサーボは待たない。もう片方の舵まで動かせなくなる（2027-01-01決定）。
    for (const Axis& axis : axes_) {
        if (!axis.position && axis.missed < kServoFaultCount) return;
    }

    for (int i = 0; i < kAxisCount; ++i) {
        const AxisSettings& s = settings.axis[i];
        const std::optional<float>& position = axes_[i].position;
        if (s.trim_range == 0 || !position) {
            trim_[i] = s.launch_trim;
            continue;
        }
        const int stick = command_->valid[i] ? command_->stick[i] : 0;
        const float launch = trim_offset(s, s.launch_trim);
        const float guess = s.direction * (*position - s.center) - stick_offset(s, stick);
        const float limited =
            std::clamp(guess, launch - kTrimEstimateLimit, launch + kTrimEstimateLimit);
        const long trim = std::lround(limited * protocol::kCommandMax / s.trim_range);
        trim_[i] = static_cast<std::int16_t>(
            std::clamp<long>(trim, protocol::kCommandMin, protocol::kCommandMax));
    }
    trim_source_ = TrimSource::kEstimated;
}

std::optional<std::int16_t> Steering::step_axis(const AxisSettings& s, int index, bool fresh,
                                                TimeUs elapsed) {
    Axis& axis = axes_[index];
    if (!axis.position || trim_source_ == TrimSource::kUnknown) return std::nullopt;

    const bool commanded = command_ && fresh && command_->valid[index];
    if (commanded) {
        if (axis.phase != AxisPhase::kNormal) axis.phase = AxisPhase::kCatchUp;
    } else if (axis.phase == AxisPhase::kWaiting && !command_ && fresh) {
        return std::nullopt;  // 起動直後。途絶とみなす時間までは、指令を待つ
    } else if (axis.phase != AxisPhase::kReturning && axis.phase != AxisPhase::kAtTrim) {
        axis.phase = AxisPhase::kReturning;
        axis.return_remaining = kReturnUs;
    }

    const float target = surface_position(s, commanded ? command_->stick[index] : 0, trim_[index]);
    float& position = *axis.position;
    switch (axis.phase) {
        case AxisPhase::kWaiting:
            return std::nullopt;
        case AxisPhase::kNormal:
            position = target;
            break;
        case AxisPhase::kCatchUp:
            position = move_toward(position, target, catch_up_change(s, elapsed));
            if (position == target) axis.phase = AxisPhase::kNormal;
            break;
        case AxisPhase::kReturning:
            if (elapsed >= axis.return_remaining) {
                position = target;
                axis.phase = AxisPhase::kAtTrim;
            } else {
                // 残りの時間で着くように動かす。途中でトリムが変わっても、そのまま追える。
                position += (target - position) * elapsed / axis.return_remaining;
                axis.return_remaining -= elapsed;
            }
            break;
        case AxisPhase::kAtTrim:
            position = move_toward(position, target, catch_up_change(s, elapsed));
            break;
    }
    // 目標は上下限の中にある。外から始まったときも、切り詰めずに、変化率を制限して中へ戻す。
    axis.sent = true;
    return static_cast<std::int16_t>(std::lround(position));
}

bool Steering::hold(TimeUs now) {
    if (!holding_ && is_fresh(now)) return false;
    holding_ = true;
    // ここから動かした分は残さない。再起動した後は、サーボから位置を読む。
    retained_.seal({});
    return true;
}

void Steering::stop_jog() {
    for (Axis& axis : axes_) axis.hold_target = axis.position;
}

bool Steering::jog(int axis, int target) {
    // 仮。動かせる範囲は、機構の当たる位置が決まったら狭める。
    if (!axes_[axis].hold_target || target < kIcsMin || target > kIcsMax) return false;
    stop_jog();
    axes_[axis].hold_target = static_cast<float>(target);
    return true;
}

Output Steering::step_holding(TimeUs elapsed) {
    Output output;
    const float max_change = static_cast<float>(kJogPerSecond) * elapsed / 1'000'000;
    for (int i = 0; i < kAxisCount; ++i) {
        Axis& axis = axes_[i];
        if (!axis.position || servo_fault(i)) {
            axis.hold_target.reset();  // 返信が戻ったら、そのときの位置で止め直す
            continue;
        }
        if (!axis.hold_target) axis.hold_target = axis.position;
        axis.position = move_toward(*axis.position, *axis.hold_target, max_change);
        axis.sent = true;
        output.position[i] = static_cast<std::int16_t>(std::lround(*axis.position));
    }
    return output;
}

Output Steering::step(TimeUs now) {
    const TimeUs elapsed = std::clamp<TimeUs>(now - last_step_at_, 0, kMaxStepUs);
    last_step_at_ = now;
    if (holding_) return step_holding(elapsed);

    Output output;
    if (inhibited_) return output;

    Settings settings{};
    if (!settings_.open(settings)) {
        output.restart_required = true;
        return output;
    }

    const bool fresh = is_fresh(now);
    estimate_trim_if_needed(settings, fresh, now);
    for (int i = 0; i < kAxisCount; ++i) {
        output.position[i] = step_axis(settings.axis[i], i, fresh, elapsed);
    }
    save_retained();
    return output;
}

}  // namespace tail
