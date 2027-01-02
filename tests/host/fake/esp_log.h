// PC上のテスト用の代用品。
#pragma once

#include <string>

enum esp_log_level_t { ESP_LOG_NONE };

namespace fake {
inline std::string silenced;  // ログを止めた部品の名前
}
inline void esp_log_level_set(const char* tag, esp_log_level_t) { fake::silenced = tag; }
