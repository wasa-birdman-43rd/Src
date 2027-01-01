// Tail操舵基板のファームウェア。
//
// 操舵の判断は動いているが、CANとサーボの通信が未実装なので、舵は動かない。
#include <optional>

#include "board/safe_state.hpp"
#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "logic/settings.hpp"
#include "logic/steering.hpp"
#include "platform/settings_nvs.hpp"
#include "platform/tasks.hpp"

namespace {

constexpr char kTag[] = "tail";

// 外部WDTの条件にするタスク。
enum Monitored { kSteeringTask, kMonitoredCount };
board::Beats<kMonitoredCount> beats;

std::optional<settings::Loaded<tail::Settings>> stored;  // 起動時に読み、タスクを始めた後は変えない
RTC_NOINIT_ATTR core::Sealed<tail::RetainedState> retained;  // 再起動で消えないRAM

void steering_task(void*) {
    static tail::Steering steering(retained);
    steering.begin(stored ? std::optional(stored->value) : std::nullopt,
                   platform::restarted_by_fault(), esp_timer_get_time());
    platform::run_periodic(10, &beats[kSteeringTask], [](core::TimeUs now) {
        const tail::Output output = steering.step(now);
        // 残したRAMの値を次の起動で使えるように、パニックとして再起動する（2027-01-01決定）。
        if (output.restart_required) esp_system_abort("settings corrupted");
        // 仮。サーボの通信が未実装なので、output.position はまだ送らない。
    });
}

platform::Task steering_control, monitor_control;

}  // namespace

// 操舵に必要なものを先に始める。順序の正本は、Docsの firmware_design.md §8。
extern "C" void app_main() {
    board::enter_safe_state();

    platform::SettingsNvs storage;
    stored = settings::load<tail::Settings>(
        storage, platform::this_board(settings::Board::kTail, tail::kSettingsVersion));

    const bool watchdog_ok = platform::start_task_watchdog();
    steering_control.start("steering", steering_task, nullptr, 20);
    monitor_control.start("monitor", platform::monitor_task<kMonitoredCount>, &beats,
                          platform::kMonitorPriority);

    // ここから先は、遅れても操舵を妨げない。
    ESP_LOGI(kTag, "version=%s reset_reason=%d watchdog=%s", esp_app_get_description()->version,
             static_cast<int>(esp_reset_reason()), watchdog_ok ? "ok" : "failed");
    ESP_LOGI(kTag, "settings=%s",
             !stored                          ? "none"
             : !tail::is_valid(stored->value) ? "invalid"
             : stored->only_copy              ? "only_copy"
                                              : "ok");

    bool on = false;
    board::drive(board::pin::kLedStat, on);
    while (true) {
        on = !on;
        gpio_set_level(static_cast<gpio_num_t>(board::pin::kLedStat), on);
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
