// Cockpit操舵基板のファームウェア。
//
// 現在は起動と、保存した設定の確認だけを行う。操舵、CAN、外部ウォッチドッグの更新は未実装。
#include "board/pins.hpp"
#include "board/safe_state.hpp"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "logic/settings.hpp"
#include "platform/settings_nvs.hpp"
#include "protocol/can_messages.hpp"

namespace {
constexpr char kTag[] = "cockpit";
}

extern "C" void app_main() {
    board::enter_safe_state();

    ESP_LOGI(kTag, "version=%s reset_reason=%d", esp_app_get_description()->version,
             static_cast<int>(esp_reset_reason()));

    platform::SettingsNvs storage;
    const auto stored = settings::load<cockpit::Settings>(
        storage, platform::this_board(settings::Board::kCockpit, cockpit::kSettingsVersion));
    ESP_LOGI(kTag, "settings=%s", !stored ? "none" : (stored->only_copy ? "only_copy" : "ok"));

    bool on = false;
    board::drive(board::pin::kLedStat, on);
    while (true) {
        on = !on;
        ESP_ERROR_CHECK(gpio_set_level(static_cast<gpio_num_t>(board::pin::kLedStat), on));
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
