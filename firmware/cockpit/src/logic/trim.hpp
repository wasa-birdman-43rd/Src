// エレベーターのトリム。ボタン2個から値を決め、再起動の後はTailの値から続ける。
//
// ESP-IDFとFreeRTOSに依存しない。トリム入力タスク（5 ms）だけから呼ぶ。
// 動作の正本は、DocsのCockpit仕様 §8.12 と §13。
#pragma once

#include <cstdint>
#include <optional>

#include "core/sealed.hpp"
#include "settings.hpp"

namespace cockpit {

// 仮。Cockpit仕様 §8.12は未凍結。
inline constexpr int kDebounceSamples = 3;            // 同じ値がこの回数続いたら採用する（15 ms）
inline constexpr TimeUs kLongPressUs = 500'000;       // 長押しとみなすまで
inline constexpr TimeUs kStuckUs = 3'000'000;         // 固着とみなすまで
inline constexpr TimeUs kStuckReleaseUs = 1'000'000;  // 固着を解除するまで離しておく時間

class TrimButton {
  public:
    void begin(TimeUs now) { changed_at_ = now; }

    // 押した瞬間だけtrueを返す。
    bool update(bool raw_pressed, TimeUs now);

    // 一度離すまで、この押下を無視する。
    void ignore_until_released() { enabled_ = enabled_ && !pressed_; }

    bool active() const { return pressed_ && enabled_; }
    bool stuck() const { return stuck_; }
    TimeUs held_for(TimeUs now) const { return now - changed_at_; }

  private:
    // 起動時に押されていたら、一度離すまで使わない。
    bool pressed_ = true;
    bool enabled_ = false;
    bool stuck_ = false;
    int different_samples_ = 0;
    TimeUs changed_at_ = 0;
};

class Trim {
  public:
    void begin(const TrimSettings& settings, TimeUs now);

    // Tailが持っているトリムを受けた。起動してから最初の1回だけ採用する。
    // usableは、Tailが「トリム有効」か「発進時のトリム」を示しているときだけtrueにする。
    bool on_readback(int trim, bool usable);

    // 送るトリムを返す。Tailの値を採用するまではnulloptで、0x021を送らない。
    std::optional<std::int16_t> step(bool up_pressed, bool down_pressed, TimeUs now);

    bool up_stuck() const { return up_.stuck(); }
    bool down_stuck() const { return down_.stuck(); }

  private:
    core::Sealed<TrimSettings> settings_{};
    TrimButton up_;
    TrimButton down_;
    bool adopted_ = false;
    float value_ = 0;  // 丸める前の値
    TimeUs last_step_at_ = 0;
};

}  // namespace cockpit
