// 操舵に必要なタスクを一定の周期で動かし、内蔵WDTと外部WDTの両方で見張る。
//
// 止まったタスクがあれば、内蔵のタスクWDTがパニックさせて再起動する。外部WDTは、それが
// 働かないときの予備（2026-12-30決定）。動作の正本は、Docsの firmware_design.md §4 と §8。
#pragma once

#include <atomic>
#include <cstdint>

#include "board/external_watchdog.hpp"
#include "core/types.hpp"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#if CONFIG_FREERTOS_HZ != 1000 || CONFIG_ESP_TASK_WDT_INIT || !CONFIG_ESP_INT_WDT
#error "sdkconfigが古い。生成済みの sdkconfig.cockpit／sdkconfig.tail を消してからビルドする"
#endif

namespace platform {

inline constexpr std::uint32_t kTaskWatchdogMs = 200;         // 仮
inline constexpr std::uint32_t kFlashWriteWatchdogMs = 3000;  // 仮
inline constexpr int kSteeringCore = 1;
inline constexpr int kMonitorPriority = 23;
inline constexpr std::uint32_t kMonitorPeriodMs = 50;
inline constexpr std::uint32_t kStackBytes = 4096;  // 仮。実機で使用量を測って決める

// パニックか内蔵WDT（タスクWDT、割込みWDT）による再起動か。飛行中の再起動とみなす。
inline bool restarted_by_fault() {
    const esp_reset_reason_t reason = esp_reset_reason();
    return reason == ESP_RST_PANIC || reason == ESP_RST_TASK_WDT || reason == ESP_RST_INT_WDT;
}

// 操舵のコアで動き、内蔵WDTで見張るタスク。メモリは静的に置く。
// 周期に入る前の準備も見張るので、kTaskWatchdogMsより長い待ちは、workの中で少しずつ進める。
class Task {
  public:
    void start(const char* name, TaskFunction_t function, int priority) {
        handle_ = xTaskCreateStaticPinnedToCore(function, name, kStackBytes, nullptr, priority,
                                                stack_, &control_, kSteeringCore);
        watched_ = esp_task_wdt_add(handle_) == ESP_OK;
    }

    // このタスクの中で呼び、周期ごとにworkを呼ぶループにする。戻らない。
    // 1周の仕事を終えたときだけ、内蔵WDTへ報告し、count() を進める。
    template <typename Work>
    [[noreturn]] void run_periodic(std::uint32_t period_ms, Work work) {
        TickType_t woke_at = xTaskGetTickCount();
        while (true) {
            work(core::TimeUs{esp_timer_get_time()});
            if (watched_) esp_task_wdt_reset();  // 見張りに入れば失敗しない
            count_.fetch_add(1, std::memory_order_relaxed);
            // 遅れたときは、遅れた回数だけ続けて動かすことはせず、今から数え直す。
            if (!xTaskDelayUntil(&woke_at, pdMS_TO_TICKS(period_ms))) woke_at = xTaskGetTickCount();
        }
    }

    // 1周の仕事を終えた回数
    std::uint32_t count() const { return count_.load(std::memory_order_relaxed); }

    // これまでで最も少なかった、スタックの空き [バイト]
    std::uint32_t stack_free() const { return uxTaskGetStackHighWaterMark(handle_); }

    // 内蔵WDTが見張っているか。falseなら、止まっても内蔵WDTでは再起動しない。
    bool watched() const { return watched_; }

  private:
    TaskHandle_t handle_ = nullptr;
    std::atomic<bool> watched_ = false;
    std::atomic<std::uint32_t> count_ = 0;
    StaticTask_t control_ = {};
    StackType_t stack_[kStackBytes] = {};
};

// 異常監視タスクのループ。tasksは、外部WDTの条件にするタスク。
template <typename... Tasks>
[[noreturn]] void run_monitor(Task& self, const Tasks&... tasks) {
    board::ExternalWatchdog<sizeof...(tasks)> external;
    self.run_periodic(kMonitorPeriodMs, [&](core::TimeUs) { external.update({tasks.count()...}); });
}

// 内蔵のタスクWDTを始める。見張るのは Task で始めたタスクだけで、アイドルタスクは含めない。
[[nodiscard]] inline bool start_task_watchdog() {
    const esp_task_wdt_config_t config = {
        .timeout_ms = kTaskWatchdogMs, .idle_core_mask = 0, .trigger_panic = true};
    return esp_task_wdt_init(&config) == ESP_OK;
}

// フラッシュへ書く前に呼び、内蔵のタスクWDTの時間を延ばす。消している間は、両方のコアのタスクが
// 止まるため。元へは戻さないので、この後に必ず再起動する所でだけ使う。
inline void extend_task_watchdog() {
    const esp_task_wdt_config_t config = {
        .timeout_ms = kFlashWriteWatchdogMs, .idle_core_mask = 0, .trigger_panic = true};
    // 結果は見ない。見張りを始められていなければ、延ばす必要も無い。
    (void)esp_task_wdt_reconfigure(&config);
}

}  // namespace platform
