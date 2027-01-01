// USBで届いた要求を操舵のタスクへ渡し、答えを待つ箱。
#pragma once

#include <atomic>
#include <cstdint>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace platform {

// Requestは、要求の番号（std::uint8_t sequence）を含み、4バイトに収まる型。
template <typename Request>
class RequestBox {
  public:
    // USBの側から呼ぶ。操舵のタスクが答えるまで待ち、応答の先頭の文を返す。
    [[nodiscard]] const char* ask(Request request) {
        request.sequence = ++sequence_;
        request_ = request;
        for (int i = 0; i < 10; ++i) {
            vTaskDelay(pdMS_TO_TICKS(10));
            if (answered_ == sequence_) return answer_;
        }
        return "err code=no_answer";
    }

    // 操舵のタスクから、周期ごとに呼ぶ。新しい要求があれば、handleの返す文で答える。
    template <typename Handle>
    void serve(Handle handle) {
        const Request request = request_;
        if (request.sequence == answered_) return;
        answer_ = handle(request);
        answered_ = request.sequence;
    }

  private:
    static_assert(std::atomic<Request>::is_always_lock_free);

    std::uint8_t sequence_ = 0;
    std::atomic<Request> request_{};
    std::atomic<const char*> answer_ = nullptr;
    std::atomic<std::uint8_t> answered_ = 0;
};

}  // namespace platform
