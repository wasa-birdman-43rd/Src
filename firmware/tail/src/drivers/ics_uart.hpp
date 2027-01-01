// サーボとの通信に使うUART。送信と受信で1本の線を使い、ICS_ENで向きを切り替える。
//
// ENは、最後のビットを送り終えた割込みで、ESP-IDFのドライバが受信側へ戻す。
// 回路の正本はDocsのTail仕様 §8.3〜§8.4、使い方は firmware_design.md §6.5。
#pragma once

#include <cstdint>
#include <span>

#include "board/pins.hpp"
#include "driver/uart.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

#if !CONFIG_UART_ISR_IN_IRAM
#error "sdkconfigが古い。生成済みの sdkconfig.tail を消してからビルドする"
#endif

namespace tail {

class IcsUart {
  public:
    // 割込みを操舵のコアで動かすため、操舵のタスクから呼ぶ。失敗したら、以後はずっと返信なしになる。
    void begin() {
        uart_config_t config = {};
        config.baud_rate = 115200;
        config.data_bits = UART_DATA_8_BITS;
        config.parity = UART_PARITY_EVEN;
        config.stop_bits = UART_STOP_BITS_1;
        config.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
        config.source_clk = UART_SCLK_DEFAULT;
        // ピンは最後につなぐ。先につなぐと、ENが短い間HIGHになる。
        ready_ = uart_driver_install(kPort, 256, 0, 16, &events_, ESP_INTR_FLAG_IRAM) == ESP_OK &&
                 uart_param_config(kPort, &config) == ESP_OK &&
                 uart_set_mode(kPort, UART_MODE_RS485_HALF_DUPLEX) == ESP_OK &&
                 uart_set_rx_full_threshold(kPort, 1) == ESP_OK &&
                 uart_set_pin(kPort, board::pin::kIcsTx, board::pin::kIcsRx, board::pin::kIcsEn,
                              UART_PIN_NO_CHANGE) == ESP_OK;
    }

    // 指令を送り、返信を待つ。時間内に全部届かないか、受信に誤りがあればfalseを返す。
    // 送る前の処理と送信の失敗は、返信が無いことで分かるので、別には調べない。
    [[nodiscard]] bool exchange(std::span<const std::uint8_t> command,
                                std::span<std::uint8_t> reply) {
        if (!ready_) return false;
        uart_flush_input(kPort);  // 前の通信に遅れて届いた返信を捨てる
        xQueueReset(events_);
        uart_write_bytes(kPort, command.data(), command.size());
        const int received = uart_read_bytes(kPort, reply.data(), reply.size(), kReplyTimeout);
        if (received != static_cast<int>(reply.size())) return false;
        for (UBaseType_t left = uxQueueMessagesWaiting(events_); left > 0; --left) {
            uart_event_t event = {};
            // パリティの誤りなど
            if (!xQueueReceive(events_, &event, 0) || event.type != UART_DATA) return false;
        }
        return true;
    }

  private:
    static constexpr uart_port_t kPort = UART_NUM_1;
    // 仮。少なくとも2 ms待つ（1 tick足さないと、1 msで切れることがある）。実機で返信の時間を測る。
    static constexpr TickType_t kReplyTimeout = pdMS_TO_TICKS(2) + 1;

    QueueHandle_t events_ = nullptr;
    bool ready_ = false;
};

}  // namespace tail
