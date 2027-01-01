// アプリの最初期に、GPIOを安全側へ戻す。app_main() の先頭で1回呼ぶ。
//
// ソフトリセット（パニック、esp_restartなど）ではGPIOの出力状態が保持されるため、
// 前回の状態に頼らず毎回設定する（Cockpit仕様 §12.1、§12.6の13）。
#pragma once

#include <cstdint>

#include "board/pins.hpp"
#include "driver/gpio.h"
#include "esp_err.h"

namespace board {

// 出力レベルを先に決めてから出力を有効にする（切替時に逆のレベルを出さない）。
inline void drive(int gpio, bool level) {
    ESP_ERROR_CHECK(gpio_set_level(static_cast<gpio_num_t>(gpio), level));
    gpio_config_t config = {};
    config.pin_bit_mask = std::uint64_t{1} << gpio;
    config.mode = GPIO_MODE_OUTPUT;
    ESP_ERROR_CHECK(gpio_config(&config));
}

// 入出力もプルも無効にする。gpio_reset_pin() は内部プルアップを有効にするので使わない。
inline void release(int gpio) {
    gpio_config_t config = {};
    config.pin_bit_mask = std::uint64_t{1} << gpio;
    config.mode = GPIO_MODE_DISABLE;
    ESP_ERROR_CHECK(gpio_config(&config));
}

// プルを使わない入力にする。
inline void listen(int gpio) {
    gpio_config_t config = {};
    config.pin_bit_mask = std::uint64_t{1} << gpio;
    config.mode = GPIO_MODE_INPUT;
    ESP_ERROR_CHECK(gpio_config(&config));
}

inline void enter_safe_state() {
    drive(pin::kCanStb, true);  // CANトランシーバをスタンバイにする
    release(pin::kWdi);         // Hi-Zの間、TPS3823のウォッチドッグは止まる

#if defined(BOARD_COCKPIT) || defined(BOARD_MEASUREMENT)
    // SD電源を切る前に信号線を離し、カードへの逆給電を防ぐ。
    release(pin::kSdClk);
    release(pin::kSdCmd);
    release(pin::kSdD0);
#if defined(BOARD_COCKPIT)
    release(pin::kSdD3);
#endif
    drive(pin::kSdPowerEn, false);
#elif defined(BOARD_TAIL)
    drive(pin::kIcsEn, false);  // ICSバスを駆動しない
#endif
}

}  // namespace board
