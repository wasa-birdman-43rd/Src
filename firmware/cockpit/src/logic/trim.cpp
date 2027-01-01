#include "trim.hpp"

#include <algorithm>
#include <cmath>

namespace cockpit {
namespace {
constexpr TimeUs kMaxTrimStepUs = 20'000;  // 仮。周期が遅れても、1回に進める時間の上限
}

bool TrimButton::update(bool raw_pressed, TimeUs now) {
    bool just_pressed = false;
    different_samples_ = raw_pressed == pressed_ ? 0 : different_samples_ + 1;
    if (different_samples_ >= kDebounceSamples) {
        different_samples_ = 0;
        pressed_ = raw_pressed;
        changed_at_ = now;
        changed_ = 0;
        just_pressed = pressed_ && enabled_;
    }
    if (pressed_ && held_for(now) >= kStuckUs) {
        stuck_ = true;
        enabled_ = false;
    }
    if (!pressed_ && (!stuck_ || held_for(now) >= kStuckReleaseUs)) {
        stuck_ = false;
        enabled_ = true;
    }
    return just_pressed;
}

float TrimButton::limit(float change) {
    change = std::min(change, kMaxChangePerPress - changed_);
    changed_ += change;
    return change;
}

void Trim::begin(const TrimSettings& settings, TimeUs now) {
    *this = Trim();
    settings_.seal(is_valid(settings) ? settings : kDefaultTrim);
    up_.begin(now);
    down_.begin(now);
    last_step_at_ = now;
}

void Trim::on_readback(const protocol::TailTrim& held) {
    const std::int16_t trim = held.trim[kElevator];
    if (adopted_ || !(held.received || held.launch) || !core::is_normalized(trim)) return;
    adopted_ = true;
    value_ = trim;
    // 値が決まる前から押していたボタンは、押し直すまで使わない。
    up_.ignore_until_released();
    down_.ignore_until_released();
}

std::optional<std::int16_t> Trim::step(bool up_pressed, bool down_pressed, TimeUs now) {
    const TimeUs elapsed = std::clamp<TimeUs>(now - last_step_at_, 0, kMaxTrimStepUs);
    last_step_at_ = now;
    const bool up_edge = up_.update(up_pressed, now);
    const bool down_edge = down_.update(down_pressed, now);
    if (!adopted_) return std::nullopt;

    // 壊れていたら、初期値で続ける。トリムの量のためだけに、操舵を止めて読み直さない。
    TrimSettings settings{};
    if (!settings_.open(settings)) settings = kDefaultTrim;
    if (up_.active() != down_.active()) {  // 同時に押されている間は変えない
        const bool up = up_.active();
        TrimButton& button = up ? up_ : down_;
        float change = 0;
        if (up ? up_edge : down_edge) {
            change = settings.step;
        } else if (button.held_for(now) >= kLongPressUs) {
            change = static_cast<float>(settings.per_second) * elapsed / 1'000'000;
        }
        change = button.limit(change);
        value_ =
            std::clamp(value_ + (up ? change : -change), static_cast<float>(protocol::kCommandMin),
                       static_cast<float>(protocol::kCommandMax));
    }
    return static_cast<std::int16_t>(std::lround(value_));
}

}  // namespace cockpit
