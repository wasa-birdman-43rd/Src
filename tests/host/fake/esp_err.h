// PC上のテスト用の代用品。
#pragma once

#include <cstdlib>

using esp_err_t = int;

#define ESP_ERROR_CHECK(x)          \
    do {                            \
        if ((x) != 0) std::abort(); \
    } while (0)
