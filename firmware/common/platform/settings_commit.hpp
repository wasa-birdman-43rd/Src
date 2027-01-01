// 整備モードの中で、USBで変えた設定を保存する。使うのは、整備モードを抜けて再起動した後。
#pragma once

#include "esp_timer.h"
#include "platform/settings_nvs.hpp"
#include "platform/tasks.hpp"
#include "protocol/usb_line.hpp"
#include "settings/store.hpp"

namespace platform {

template <typename Settings>
void commit_settings(const settings::Owner& owner, const Settings& draft, usb::Reply& reply) {
    const core::TimeUs started_at = esp_timer_get_time();
    extend_task_watchdog();
    SettingsNvs storage;
    // 例外（R3）：NVSがメモリを確保する。整備モードの中だけで、この後は必ず再起動する。
    reply.set_result(settings::save(storage, owner, draft) ? "ok" : "err code=save_failed");
    // 操舵のタスクが止まる時間は、これより短い。実機で測るために返す。
    reply.add("save_ms", (esp_timer_get_time() - started_at) / 1000);
}

}  // namespace platform
