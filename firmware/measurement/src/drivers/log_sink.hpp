// 記録の置き場。複数のタスクから使えるように排他する。
//
// 鍵を持つのは、ページへ写す間だけ。microSDの書込みを待つことはない。
#pragma once

#include "freertos/FreeRTOS.h"
#include "logic/log_buffer.hpp"

namespace measurement {

class LogSink final : public logfmt::Sink {
  public:
    using Sink::put;
    static constexpr std::size_t kPages = 128;  // 64 KB。仮。毎秒6 KBなら約10秒分

    void begin(std::uint32_t boot_id) { buffer_.begin(boot_id); }

    bool put(logfmt::Type type, core::TimeUs at, std::span<const std::uint8_t> payload) override {
        const Guard guard(mux_);
        return buffer_.put(type, at, payload);
    }
    void flush() {
        const Guard guard(mux_);
        buffer_.flush();
    }
    std::span<logfmt::Page> front() {
        const Guard guard(mux_);
        return buffer_.front();
    }
    void pop(std::size_t count) {
        const Guard guard(mux_);
        buffer_.pop(count);
    }
    std::uint32_t dropped() {
        const Guard guard(mux_);
        return buffer_.dropped();
    }

  private:
    class Guard {
      public:
        explicit Guard(portMUX_TYPE& mux) : mux_(mux) { portENTER_CRITICAL(&mux_); }
        ~Guard() { portEXIT_CRITICAL(&mux_); }

      private:
        portMUX_TYPE& mux_;
    };

    portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
    logfmt::PageBuffer<kPages> buffer_;
};

}  // namespace measurement
