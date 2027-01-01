// 外部ウォッチドッグ（TPS3823）への信号。見張るタスクが全部進んだときだけ、WDIを反転する。
//
// 動作の正本は、DocsのCockpit仕様 §12.3 とTail仕様 §6。
#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>

#include "board/safe_state.hpp"

namespace board {

// 見張るタスクが、1周の仕事を終えるたびに1増やす数。
template <std::size_t N>
using Beats = std::array<std::atomic<std::uint32_t>, N>;

template <std::size_t N>
class ExternalWatchdog {
  public:
    // 50 msごとに呼ぶ。前に呼んだときから、全部の数が進んでいれば反転する。
    // 初めて全部が進むまでは、Hi-Zのままにして外部ウォッチドッグを働かせない。
    void update(const Beats<N>& beats) {
        bool all_moved = true;
        for (std::size_t i = 0; i < N; ++i) {
            const std::uint32_t count = beats[i].load(std::memory_order_relaxed);
            all_moved &= count != last_[i];
            last_[i] = count;
        }
        if (all_moved) toggle();
    }

  private:
    void toggle() {
        constexpr auto kPin = static_cast<gpio_num_t>(pin::kWdi);
        if (started_) {
            level_ = !level_;
            gpio_set_level(kPin, level_);
            return;
        }
        // 最初に必ずエッジを作るため、今のレベルを読んで、その反対を出す。
        gpio_config_t config = {};
        config.pin_bit_mask = std::uint64_t{1} << kPin;
        config.mode = GPIO_MODE_INPUT;
        ESP_ERROR_CHECK(gpio_config(&config));
        level_ = gpio_get_level(kPin) == 0;
        drive(kPin, level_);
        started_ = true;
    }

    std::array<std::uint32_t, N> last_ = {};
    bool started_ = false;
    bool level_ = false;
};

}  // namespace board
