// PC上のテスト用の代用品。受け取った設定を覚え、試験から渡したフレームを割込みの関数へ届ける。
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>

#include "driver/gpio.h"

#define ESP_OK 0
#define GPIO_NUM_NC (-1)

struct twai_frame_t {
    struct {
        std::uint32_t id;
        std::uint16_t dlc;
        bool ide, rtr;
    } header;
    std::uint8_t* buffer;
    std::size_t buffer_len;
};
struct twai_onchip_node_config_t {
    struct {
        gpio_num_t tx, rx, quanta_clk_out, bus_off_indicator;
    } io_cfg;
    struct {
        std::uint32_t bitrate;
    } bit_timing;
    std::uint32_t tx_queue_depth;
    struct {
        bool enable_listen_only;
    } flags;
};
struct twai_rx_done_event_data_t {};
using twai_node_handle_t = int*;
struct twai_event_callbacks_t {
    bool (*on_rx_done)(twai_node_handle_t, const twai_rx_done_event_data_t*, void*);
};

namespace fake {
inline twai_onchip_node_config_t twai;
inline twai_event_callbacks_t twai_callbacks;
inline void* twai_context = nullptr;
inline twai_frame_t twai_frame;  // 届いたフレーム
inline esp_err_t twai_result = ESP_OK;
}  // namespace fake

inline esp_err_t twai_new_node_onchip(const twai_onchip_node_config_t* config,
                                      twai_node_handle_t*) {
    fake::twai = *config;
    return fake::twai_result;
}
inline esp_err_t twai_node_register_event_callbacks(twai_node_handle_t,
                                                    const twai_event_callbacks_t* callbacks,
                                                    void* context) {
    fake::twai_callbacks = *callbacks;
    fake::twai_context = context;
    return ESP_OK;
}
inline esp_err_t twai_node_enable(twai_node_handle_t) { return ESP_OK; }
inline esp_err_t twai_node_receive_from_isr(twai_node_handle_t, twai_frame_t* frame) {
    frame->header = fake::twai_frame.header;
    std::memcpy(frame->buffer, fake::twai_frame.buffer, frame->buffer_len);
    return ESP_OK;
}
