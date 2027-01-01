#include "steering.hpp"

#include <algorithm>
#include <cmath>
#include <iterator>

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
            axes_[i].position_known = true;
        }
        if (trim_ok) trim_[i] = state.trim[i];
    }
    position_retained_ = position_ok;
    if (trim_ok) trim_source_ = TrimSource::kRetained;
}

void Steering::save_retained() {
    RetainedState state{};
    // 読んだだけで、まだ送っていない位置は残さない。次の起動までに、手や風で動くことがある。
    const auto sent = [this](const Axis& axis) {
        return axis.position_known && (axis.phase != AxisPhase::kWaiting || position_retained_);
    };
    state.position_valid = sent(axes_[kRudder]) && sent(axes_[kElevator]);
    // 推定したトリムは残さない。もう一度再起動したら、推定し直す。
    state.trim_valid =
        trim_source_ == TrimSource::kReceived || trim_source_ == TrimSource::kRetained;
    for (int i = 0; i < kAxisCount; ++i) {
        state.position[i] = static_cast<std::int16_t>(std::lround(axes_[i].position));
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
    const bool starting = axis.phase == AxisPhase::kWaiting && !position_retained_;
    if (!starting && !recovered) return;
    axis.position = static_cast<float>(*position);
    axis.position_known = true;
    // 速さを制限する段階へ移す。トリムへ戻す途中なら、戻す時間を数え直さない。
    if (axis.phase == AxisPhase::kNormal) axis.phase = AxisPhase::kCatchUp;
    if (axis.phase == AxisPhase::kReturning) axis.phase = AxisPhase::kAtTrim;
}

bool Steering::on_stick(const StickCommand& command, TimeUs received_at) {
    for (std::int16_t stick : command.stick) {
        if (!is_normalized(stick)) return false;
    }
    // 番号が戻るのは、Cockpitの再起動で起きるので受け入れる。同じ番号だけを捨てる。
    if (command_received_ && command.sequence == command_.sequence) return false;
    command_ = command;
    command_received_ = true;
    last_command_at_ = received_at;
    return true;
}

bool Steering::on_trim(const TrimCommand& command) {
    for (std::int16_t trim : command.trim) {
        if (!is_normalized(trim)) return false;
    }
    if (trim_source_ != TrimSource::kReceived) {
        // 推定した値や残した値から切り替わるときは、舵を急に動かさない。
        // 指令が無ければ、次の周期に、新しいトリムへ戻し直す。
        for (Axis& axis : axes_) {
            if (axis.phase != AxisPhase::kWaiting) axis.phase = AxisPhase::kCatchUp;
        }
    }
    std::copy(std::begin(command.trim), std::end(command.trim), trim_);
    trim_source_ = TrimSource::kReceived;
    return true;
}

void Steering::estimate_trim_if_needed(const Settings& settings, bool fresh, TimeUs now) {
    if (trim_source_ != TrimSource::kUnknown) return;
    if (!command_received_ || !fresh) {
        waiting_trim_since_.reset();
        return;
    }
    if (!waiting_trim_since_) waiting_trim_since_ = now;
    if (now - *waiting_trim_since_ < kTrimWaitUs) return;
    // 返信の無いサーボは待たない。もう片方の舵まで動かせなくなる（2027-01-01決定）。
    for (const Axis& axis : axes_) {
        if (!axis.position_known && axis.missed < kServoFaultCount) return;
    }

    for (int i = 0; i < kAxisCount; ++i) {
        const AxisSettings& s = settings.axis[i];
        if (s.trim_range == 0 || !axes_[i].position_known) {
            trim_[i] = s.launch_trim;
            continue;
        }
        const int stick = command_.valid[i] ? command_.stick[i] : 0;
        const float launch = trim_offset(s, s.launch_trim);
        const float guess = s.direction * (axes_[i].position - s.center) - stick_offset(s, stick);
        const float limited =
            std::clamp(guess, launch - kTrimEstimateLimit, launch + kTrimEstimateLimit);
        const long trim = std::lround(limited * protocol::kCommandMax / s.trim_range);
        trim_[i] = static_cast<std::int16_t>(
            std::clamp<long>(trim, protocol::kCommandMin, protocol::kCommandMax));
    }
    trim_source_ = TrimSource::kEstimated;
}

void Steering::step_axis(const AxisSettings& s, int index, bool fresh, TimeUs elapsed) {
    Axis& axis = axes_[index];
    if (!axis.position_known || trim_source_ == TrimSource::kUnknown) return;

    const bool commanded = command_received_ && fresh && command_.valid[index];
    if (commanded) {
        if (axis.phase != AxisPhase::kNormal) axis.phase = AxisPhase::kCatchUp;
    } else if (axis.phase == AxisPhase::kWaiting && !command_received_ && fresh) {
        return;  // 起動直後。途絶とみなす時間までは、指令を待つ
    } else if (axis.phase != AxisPhase::kReturning && axis.phase != AxisPhase::kAtTrim) {
        axis.phase = AxisPhase::kReturning;
        axis.return_remaining = kReturnUs;
    }

    const float target = surface_position(s, commanded ? command_.stick[index] : 0, trim_[index]);
    switch (axis.phase) {
        case AxisPhase::kWaiting:
        case AxisPhase::kHolding:
            return;
        case AxisPhase::kNormal:
            axis.position = target;
            break;
        case AxisPhase::kCatchUp:
            axis.position = move_toward(axis.position, target, catch_up_change(s, elapsed));
            if (axis.position == target) axis.phase = AxisPhase::kNormal;
            break;
        case AxisPhase::kReturning:
            if (elapsed >= axis.return_remaining) {
                axis.position = target;
                axis.phase = AxisPhase::kAtTrim;
            } else {
                // 残りの時間で着くように動かす。途中でトリムが変わっても、そのまま追える。
                axis.position += (target - axis.position) * elapsed / axis.return_remaining;
                axis.return_remaining -= elapsed;
            }
            break;
        case AxisPhase::kAtTrim:
            axis.position = move_toward(axis.position, target, catch_up_change(s, elapsed));
            break;
    }
}

bool Steering::hold(TimeUs now) {
    if (!holding_ && is_fresh(now)) return false;
    holding_ = true;
    // ここから動かした分は残さない。再起動した後は、サーボから位置を読む。
    retained_.seal({});
    return true;
}

void Steering::stop_jog() {
    for (int i = 0; i < kAxisCount; ++i) hold_target_[i] = axes_[i].position;
}

bool Steering::jog(int axis, int target) {
    // 仮。動かせる範囲は、機構の当たる位置が決まったら狭める。
    if (axes_[axis].phase != AxisPhase::kHolding || target < kIcsMin || target > kIcsMax) {
        return false;
    }
    stop_jog();
    hold_target_[axis] = static_cast<float>(target);
    return true;
}

Output Steering::step_holding(TimeUs elapsed) {
    Output output;
    const float max_change = static_cast<float>(kJogPerSecond) * elapsed / 1'000'000;
    for (int i = 0; i < kAxisCount; ++i) {
        Axis& axis = axes_[i];
        if (!axis.position_known) continue;
        if (axis.phase != AxisPhase::kHolding) {
            axis.phase = AxisPhase::kHolding;
            hold_target_[i] = axis.position;
        }
        axis.position = move_toward(axis.position, hold_target_[i], max_change);
        output.position[i] = static_cast<std::int16_t>(std::lround(axis.position));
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
        step_axis(settings.axis[i], i, fresh, elapsed);
        if (axes_[i].phase == AxisPhase::kWaiting) continue;
        // 起動時に読んだ位置は上下限の外にあり得るので、送る前にもう一度収める。
        const AxisSettings& s = settings.axis[i];
        axes_[i].position =
            std::clamp(axes_[i].position, static_cast<float>(s.lower), static_cast<float>(s.upper));
        output.position[i] = static_cast<std::int16_t>(std::lround(axes_[i].position));
    }
    save_retained();
    return output;
}

}  // namespace tail
