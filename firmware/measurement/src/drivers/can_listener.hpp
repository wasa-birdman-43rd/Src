// 操舵CANを聞き、届いたフレームを全部、中身を解釈せずに記録する。送信はしない。
//
// ESP32-S3は、受信専用の設定でも、誤りを見つけるとバスへ信号を出すことがある。操舵の邪魔をしない
// ように、送信ピンをドライバに渡さず、HIGHに固定する。決定は、Docsの decisions/records/ の
// 2027-01-02_can-logging.md。
#pragma once

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <optional>

#include "board/safe_state.hpp"
#include "core/types.hpp"
#include "esp_timer.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "logic/log_format.hpp"
#include "protocol/can_messages.hpp"

namespace measurement {

class CanListener {
  public:
    static constexpr core::TimeUs kStaleUs = 500'000;  // 仮。これだけ届かなければ、途絶とする
    static constexpr std::size_t kDepth = 128;         // 仮。今の毎秒約190本なら、約0.7秒分

    // 受信の割込みは、呼んだコアで動く。失敗したら、以後は何も受けない。
    [[nodiscard]] bool begin() {
        queue_ = xQueueCreateStatic(kDepth, sizeof(Item), storage_, &control_);
        board::drive(board::pin::kCanTx, true);

        twai_onchip_node_config_t config = {};
        config.flags.enable_listen_only = true;
        config.io_cfg.tx = GPIO_NUM_NC;
        config.io_cfg.rx = static_cast<gpio_num_t>(board::pin::kCanRx);
        config.io_cfg.quanta_clk_out = GPIO_NUM_NC;
        config.io_cfg.bus_off_indicator = GPIO_NUM_NC;
        config.bit_timing.bitrate = protocol::kBitrate;
        config.tx_queue_depth = 1;  // 送らない。0にすると、ドライバの状態を読んだときに再起動する
        // 例外（R9）：受信の知らせは、ドライバが関数ポインタでしか受け付けない。
        twai_event_callbacks_t callbacks = {};
        callbacks.on_rx_done = on_receive;
        twai_node_handle_t node = nullptr;
        if (twai_new_node_onchip(&config, &node) != ESP_OK ||
            twai_node_register_event_callbacks(node, &callbacks, this) != ESP_OK ||
            twai_node_enable(node) != ESP_OK) {
            return false;
        }
        board::drive(board::pin::kCanStb, false);  // ここから、バスの信号が届く
        return true;
    }

    // 届いた分を記録に渡す。begin() と同じタスクから、周期ごとに呼ぶ。
    void poll(logfmt::Sink& log) {
        Item item = {};
        for (std::size_t i = 0; i < kDepth && xQueueReceive(queue_, &item, 0) == pdTRUE; ++i) {
            heard_at_ = item.at;
            log.put(logfmt::Type::kCan, item.at,
                    {reinterpret_cast<const std::uint8_t*>(&item.frame),
                     offsetof(logfmt::CanFrame, data) + item.size});
        }
    }
    bool fresh(core::TimeUs now) const { return heard_at_ && now - *heard_at_ < kStaleUs; }

    // どのタスクから呼んでもよい。
    logfmt::CanCount count() const { return {received_, lost_}; }

  private:
    struct Item {
        core::TimeUs at;
        logfmt::CanFrame frame;
        std::uint8_t size;  // dataのうち使った長さ
    };

    // 割込みの中で動く。
    static bool on_receive(twai_node_handle_t node, const twai_rx_done_event_data_t*,
                           void* context) {
        Item item = {};
        twai_frame_t frame = {};
        frame.buffer = item.frame.data;
        frame.buffer_len = sizeof(item.frame.data);
        if (twai_node_receive_from_isr(node, &frame) != ESP_OK) return false;
        if (frame.header.ide || frame.header.rtr) return false;  // 操舵のCANでは使わない
        item.at = esp_timer_get_time();
        item.frame.id = static_cast<std::uint16_t>(frame.header.id);
        item.size =
            static_cast<std::uint8_t>(std::min<std::size_t>(frame.header.dlc, frame.buffer_len));

        auto& self = *static_cast<CanListener*>(context);
        ++self.received_;
        BaseType_t woken = pdFALSE;
        if (xQueueSendFromISR(self.queue_, &item, &woken) != pdTRUE) ++self.lost_;
        return woken == pdTRUE;
    }

    QueueHandle_t queue_ = nullptr;
    StaticQueue_t control_ = {};
    std::uint8_t storage_[kDepth * sizeof(Item)] = {};
    std::optional<core::TimeUs> heard_at_;
    std::atomic<std::uint32_t> received_ = 0;  // 割込みで受けた本数
    std::atomic<std::uint32_t> lost_ = 0;      // そのうち、待ち箱がいっぱいで捨てた本数
};

}  // namespace measurement
