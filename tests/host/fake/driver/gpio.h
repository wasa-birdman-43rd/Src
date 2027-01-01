// PC上のテスト用の代用品。GPIO操作を順番どおりに記録する。
#pragma once

#include <cstdint>
#include <vector>

#include "esp_err.h"

using gpio_num_t = int;

enum gpio_mode_t { GPIO_MODE_DISABLE = 0, GPIO_MODE_INPUT = 1, GPIO_MODE_OUTPUT = 2 };

struct gpio_config_t {
    std::uint64_t pin_bit_mask;
    gpio_mode_t mode;
    int pull_up_en;
    int pull_down_en;
    int intr_type;
};

namespace fake {

struct Pin {
    bool level = false;  // 出力レジスタの値
    bool input = false;  // 外から見たレベル（入力のとき）
    bool configured = false;
    gpio_mode_t mode = GPIO_MODE_DISABLE;
    bool pulled = false;
};

struct Event {
    int gpio;
    bool drives;  // 出力を有効にした操作か
    bool level;   // その時点の出力レベル
};

inline Pin pins[49];
inline std::vector<Event> events;

}  // namespace fake

inline esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level) {
    fake::pins[gpio].level = level != 0;
    return 0;
}

inline int gpio_get_level(gpio_num_t gpio) {
    return fake::pins[gpio].mode == GPIO_MODE_INPUT && fake::pins[gpio].input;
}

inline esp_err_t gpio_config(const gpio_config_t* config) {
    for (int gpio = 0; gpio < 49; ++gpio) {
        if (((config->pin_bit_mask >> gpio) & 1) == 0) continue;
        fake::Pin& pin = fake::pins[gpio];
        pin.configured = true;
        pin.mode = config->mode;
        pin.pulled = config->pull_up_en != 0 || config->pull_down_en != 0;
        fake::events.push_back({gpio, config->mode == GPIO_MODE_OUTPUT, pin.level});
    }
    return 0;
}
