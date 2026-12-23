// Cockpit操舵基板のファームウェア。
//
// 現在は起動確認だけを行う。操舵、CAN、外部ウォッチドッグの更新は未実装。
#include "board/pins.hpp"
#include "board/safe_state.hpp"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "protocol/can_messages.hpp"

namespace {
constexpr char kTag[] = "cockpit";
}

extern "C" void app_main() {
    board::enter_safe_state();

    ESP_LOGI(kTag, "version=%s reset_reason=%d", esp_app_get_description()->version,
             static_cast<int>(esp_reset_reason()));

    bool on = false;
    board::drive(board::pin::kLedStat, on);
    while (true) {
        on = !on;
        ESP_ERROR_CHECK(gpio_set_level(static_cast<gpio_num_t>(board::pin::kLedStat), on));
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
