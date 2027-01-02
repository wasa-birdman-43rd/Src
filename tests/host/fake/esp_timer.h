// PC上のテスト用の代用品。時刻は、試験が進める。
#pragma once

#include <cstdint>

namespace fake {
inline std::int64_t now_us = 0;
}
inline std::int64_t esp_timer_get_time() { return fake::now_us; }
