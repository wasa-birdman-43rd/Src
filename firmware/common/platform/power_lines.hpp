// INA226につながるI2Cの線。基板の5.1 kΩでHIGHになる。
#pragma once

#include "board/safe_state.hpp"
#include "esp_rom_sys.h"

namespace platform {

class PowerLines {
  public:
    void begin() {
        for (const int pin : {board::pin::kI2cScl, board::pin::kI2cSda}) {
            board::set_level(pin, true);
            board::configure(pin, GPIO_MODE_INPUT_OUTPUT_OD);
        }
    }

    void set_scl(bool level) { board::set_level(board::pin::kI2cScl, level); }
    void set_sda(bool level) { board::set_level(board::pin::kI2cSda, level); }
    bool scl() const { return board::is_high(board::pin::kI2cScl); }
    bool sda() const { return board::is_high(board::pin::kI2cSda); }
    void wait() const { esp_rom_delay_us(5); }  // 約100 kHz
};

}  // namespace platform
