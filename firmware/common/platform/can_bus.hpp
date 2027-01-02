// 操舵のCAN（TWAI）。受けたものはIDごとに最新の1つだけを持ち、送るものはためない。
//
// 割込みを操舵のコアで動かすため、begin() は操舵のコアのタスクから呼ぶ。add_status() のほかは、
// 同じタスクから呼ぶ。設計と、ドライバの性質の正本は、Docsの firmware_design.md §5.3。
#pragma once

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <iterator>
#include <optional>

#include "board/safe_state.hpp"
#include "core/types.hpp"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "protocol/can_messages.hpp"
#include "protocol/usb_line.hpp"

namespace platform {

inline constexpr core::TimeUs kCanRecoverUs = 100'000;  // 仮。送れない状態が続いたら始め直すまで
inline constexpr int kCanErrorWarning = 96;  // 誤りの数がこれ以上なら異常（CANの規格の値）

template <typename Message>
struct Received {
    Message message;
    core::TimeUs at;
};

class CanBus {
  public:
    // 失敗したら、以後はずっと送受信しない。
    void begin() {
        for (Box& box : boxes_) {
            box.queue = xQueueCreateStatic(1, sizeof(Raw), box.storage, &box.control);
        }
        // 操舵のタスクを、ログの出力で待たせない。失敗は戻り値で分かる。
        esp_log_level_set("esp_twai", ESP_LOG_NONE);

        twai_onchip_node_config_t config = {};
        config.io_cfg.tx = static_cast<gpio_num_t>(board::pin::kCanTx);
        config.io_cfg.rx = static_cast<gpio_num_t>(board::pin::kCanRx);
        config.io_cfg.quanta_clk_out = GPIO_NUM_NC;
        config.io_cfg.bus_off_indicator = GPIO_NUM_NC;
        config.bit_timing.bitrate = protocol::kBitrate;
        config.fail_retry_cnt = 0;  // 送り直さない。次の周期に、新しい値を送る
        config.tx_queue_depth = 1;
        // 例外（R9）：受信の知らせは、ドライバが関数ポインタでしか受け付けない。
        twai_event_callbacks_t callbacks = {};
        callbacks.on_rx_done = on_receive;
        ready_ = twai_new_node_onchip(&config, &node_) == ESP_OK &&
                 twai_node_register_event_callbacks(node_, &callbacks, this) == ESP_OK &&
                 twai_node_enable(node_) == ESP_OK;
        if (ready_) board::drive(board::pin::kCanStb, false);  // ここからバスにつながる
    }

    // 前に呼んだ後に届いた、最新の1つを返す。
    template <typename Message>
    [[nodiscard]] std::optional<Received<Message>> take() {
        static_assert(index_of(Message::kId) < std::size(kIds));
        Raw raw{};
        if (!xQueueReceive(boxes_[index_of(Message::kId)].queue, &raw, 0)) return std::nullopt;
        const std::optional<Message> message = protocol::unpack<Message>(raw.payload);
        if (!message) {
            ++rejected_;
            return std::nullopt;
        }
        return Received<Message>{*message, raw.at};
    }

    // 前のフレームを送り終えていなければ、送らない。結果は数えるだけで、次の周期に新しい値を送る。
    template <typename Message>
    void send(const Message& message) {
        transmit(Message::kId, protocol::pack(message));
    }
    // 送信の誤りが増えている間は、送らない。送るほどバスオフに近づき、操舵の受信まで止まるため。
    void send(const protocol::Power& message) {
        twai_node_status_t status = {};
        if (!ready_ || twai_node_get_info(node_, &status, nullptr) != ESP_OK) return;
        if (status.tx_error_count < kCanErrorWarning) {
            transmit(message.id, protocol::pack(message));
        }
    }

    // 周期ごとに、send() の前に呼ぶ。バスオフか、送信が終わらない状態が続いたら、始め直す。
    void recover_if_stuck(core::TimeUs now) {
        if (!ready_ || idle()) {
            idle_at_ = now;
            return;
        }
        if (now - idle_at_ < kCanRecoverUs) return;
        idle_at_ = now;
        ++recover_count_;
        if (twai_node_recover(node_) == ESP_OK) return;  // バスオフだった。バスが空けば戻る
        // 結果は見ない。戻らなければ、次の回でもう一度行う。
        (void)twai_node_disable(node_);
        (void)twai_node_enable(node_);
    }

    // USBの status の応答に足す。どのタスクから呼んでもよい。
    void add_status(usb::Reply& reply) const {
        reply.add("can", state());
        reply.add("can_rejected", rejected_);  // 形、版、範囲のどれかが合わず、捨てた数
        reply.add("can_not_sent", not_sent_);
        reply.add("can_recover_count", recover_count_);
    }

  private:
    const char* state() const {
        twai_node_status_t status = {};
        if (!ready_ || twai_node_get_info(node_, &status, nullptr) != ESP_OK) return "failed";
        if (status.state == TWAI_ERROR_BUS_OFF) return "bus_off";
        // ドライバの状態は、誤りが減ってもwarningのまま戻らないことがあるので、数から決める。
        const auto errors = std::max(status.tx_error_count, status.rx_error_count);
        if (errors < kCanErrorWarning) return "active";
        return errors < 128 ? "warning" : "passive";
    }

    // 受けるID。自分が送るIDは届かないので、両方の基板で同じ表を使う。
    static constexpr std::uint32_t kIds[] = {protocol::Stick::kId, protocol::Trim::kId,
                                             protocol::TailTrim::kId};
    static constexpr std::size_t index_of(std::uint32_t id) {
        std::size_t i = 0;
        while (i < std::size(kIds) && kIds[i] != id) ++i;
        return i;
    }

    struct Raw {
        protocol::Payload payload;
        core::TimeUs at;
    };
    struct Box {
        QueueHandle_t queue;
        StaticQueue_t control;
        std::uint8_t storage[sizeof(Raw)];
    };

    void transmit(std::uint32_t id, const protocol::Payload& payload) {
        if (!idle()) {
            ++not_sent_;
            return;
        }
        // ドライバは置き場所を覚えるので、送り終えるまで書き換えない。
        payload_ = payload;
        frame_ = {};
        frame_.header.id = id;
        frame_.buffer = payload_.data();
        frame_.buffer_len = payload_.size();
        if (twai_node_transmit(node_, &frame_, 0) != ESP_OK) ++not_sent_;
    }

    bool idle() const { return ready_ && twai_node_transmit_wait_all_done(node_, 0) == ESP_OK; }

    // 割込みの中で動く。
    static bool on_receive(twai_node_handle_t node, const twai_rx_done_event_data_t*,
                           void* context) {
        Raw raw{};
        twai_frame_t frame = {};
        frame.buffer = raw.payload.data();
        frame.buffer_len = raw.payload.size();
        if (twai_node_receive_from_isr(node, &frame) != ESP_OK) return false;
        raw.at = esp_timer_get_time();

        auto& self = *static_cast<CanBus*>(context);
        const std::size_t index = index_of(frame.header.id);
        if (index == std::size(kIds)) return false;
        if (frame.header.ide || frame.header.rtr || frame.header.dlc != raw.payload.size()) {
            ++self.rejected_;
            return false;
        }
        BaseType_t woken = pdFALSE;
        xQueueOverwriteFromISR(self.boxes_[index].queue, &raw, &woken);
        return woken == pdTRUE;
    }

    std::atomic<bool> ready_ = false;
    twai_node_handle_t node_ = nullptr;
    Box boxes_[std::size(kIds)] = {};
    twai_frame_t frame_ = {};
    protocol::Payload payload_ = {};
    core::TimeUs idle_at_ = 0;
    std::atomic<std::uint32_t> rejected_ = 0;
    std::atomic<std::uint32_t> not_sent_ = 0;
    std::atomic<std::uint32_t> recover_count_ = 0;
};

}  // namespace platform
