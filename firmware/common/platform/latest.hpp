// タスクの間で渡す最新値の箱。書くタスクは1つだけにする。
//
// 写す間だけ（数µs）、読む側と書く側が待ち合う。古い値はためない。
#pragma once

#include "freertos/FreeRTOS.h"

namespace platform {

template <typename T>
class Latest {
  public:
    void write(const T& value) {
        portENTER_CRITICAL(&lock_);
        value_ = value;
        ++version_;
        portEXIT_CRITICAL(&lock_);
    }

    T read() {
        portENTER_CRITICAL(&lock_);
        const T copy = value_;
        portEXIT_CRITICAL(&lock_);
        return copy;
    }

    // 書いた回数
    unsigned version() {
        portENTER_CRITICAL(&lock_);
        const unsigned copy = version_;
        portEXIT_CRITICAL(&lock_);
        return copy;
    }

  private:
    portMUX_TYPE lock_ = portMUX_INITIALIZER_UNLOCKED;
    T value_{};
    unsigned version_ = 0;
};

}  // namespace platform
