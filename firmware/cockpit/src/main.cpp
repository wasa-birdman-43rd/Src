// Cockpit操舵基板のファームウェア。
//
// 操舵の判断は動いているが、ADCとCANが未実装なので、指令は0のままで、どこへも送らない。
#include <optional>

#include "board/safe_state.hpp"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "logic/settings.hpp"
#include "logic/steering.hpp"
#include "platform/settings_nvs.hpp"
#include "platform/tasks.hpp"

namespace {

constexpr char kTag[] = "cockpit";

// 外部WDTの条件にするタスク。ADC・入力、CAN送信、トリム入力も、作るときに加える。
enum Monitored { kSteeringTask, kMonitoredCount };
board::Beats<kMonitoredCount> beats;

// 起動時に読み、タスクを始めた後は変えない。
std::optional<settings::Loaded<cockpit::Settings>> stored;

void steering_task(void*) {
    static cockpit::Steering steering;
    steering.begin(stored ? stored->value : cockpit::Settings{}, platform::restarted_by_fault(),
                   esp_timer_get_time());
    platform::run_periodic(10, &beats[kSteeringTask], [](core::TimeUs now) {
        // 仮。ADCが未実装なので、入力は始まらず、両軸とも0・無効のままになる。
        // 設定が壊れたときの読み直しは、ADC・入力タスクと一緒に作る。
        steering.step(cockpit::InputState{}, now);
    });
}

platform::Task steering_control, monitor_control;

}  // namespace

// 操舵に必要なものを先に始める。順序の正本は、Docsの firmware_design.md §8。
extern "C" void app_main() {
    board::enter_safe_state();

    platform::SettingsNvs storage;
    stored = settings::load<cockpit::Settings>(
        storage, platform::this_board(settings::Board::kCockpit, cockpit::kSettingsVersion));

    const bool watchdog_ok = platform::start_task_watchdog();
    steering_control.start("steering", steering_task, nullptr, 20);
    monitor_control.start("monitor", platform::monitor_task<kMonitoredCount>, &beats,
                          platform::kMonitorPriority);

    // ここから先は、遅れても操舵を妨げない。
    ESP_LOGI(kTag, "version=%s reset_reason=%d watchdog=%s", esp_app_get_description()->version,
             static_cast<int>(esp_reset_reason()), watchdog_ok ? "ok" : "failed");
    ESP_LOGI(kTag, "settings=%s rudder=%d elevator=%d",
             !stored ? "none" : (stored->only_copy ? "only_copy" : "ok"),
             stored && is_valid(stored->value.axis[core::kRudder]),
             stored && is_valid(stored->value.axis[core::kElevator]));

    bool on = false;
    board::drive(board::pin::kLedStat, on);
    while (true) {
        on = !on;
        gpio_set_level(static_cast<gpio_num_t>(board::pin::kLedStat), on);
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
