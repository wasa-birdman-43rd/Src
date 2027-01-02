// PC上のテスト用の代用品。CANのドライバの動きのうち、使っている所をまねる。
//
// 元にしたのは、ESP-IDF v5.5.3の components/esp_driver_twai/esp_twai_onchip.c。バスの側の出来事は、
// 試験が fake:: の関数で起こす。
#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "driver/gpio.h"

#define ESP_OK 0
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_TIMEOUT 0x107
#define GPIO_NUM_NC (-1)

enum twai_error_state_t {
    TWAI_ERROR_ACTIVE,
    TWAI_ERROR_WARNING,
    TWAI_ERROR_PASSIVE,
    TWAI_ERROR_BUS_OFF,
};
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
    std::int8_t fail_retry_cnt;
    std::uint32_t tx_queue_depth;
    struct {
        bool enable_self_test, enable_loopback, enable_listen_only, no_receive_rtr;
    } flags;
};
struct twai_node_status_t {
    twai_error_state_t state;
    std::uint16_t tx_error_count, rx_error_count;
    std::uint32_t tx_queue_remaining;
};
struct twai_node_record_t {};
struct twai_rx_done_event_data_t {};
using twai_node_handle_t = struct twai_node_base*;
struct twai_event_callbacks_t {
    bool (*on_rx_done)(twai_node_handle_t, const twai_rx_done_event_data_t*, void*);
};

namespace fake {

// バスへ送り始めたフレーム
struct Sent {
    std::uint32_t id;
    std::uint16_t dlc;
    bool ide, rtr;
    std::array<std::uint8_t, 8> data;
    bool operator==(const Sent&) const = default;
};

inline twai_onchip_node_config_t twai;
inline twai_event_callbacks_t twai_callbacks;
inline void* twai_context = nullptr;
inline twai_frame_t twai_frame;  // 届いたフレーム
inline std::vector<Sent> twai_sent;

// それぞれの関数が返す結果。ESP_OKでなければ、何もせずに返す。
inline esp_err_t twai_result = ESP_OK;  // twai_new_node_onchip()
inline esp_err_t twai_register_result = ESP_OK, twai_enable_result = ESP_OK;
inline esp_err_t twai_receive_result = ESP_OK, twai_info_result = ESP_OK;
inline esp_err_t twai_transmit_result = ESP_OK;

// ドライバの中身。止まっている間も、stateはBUS_OFFになる。
struct Twai {
    twai_error_state_t state = TWAI_ERROR_BUS_OFF;
    int tx_errors = 0, rx_errors = 0;
    bool busy = false;  // 1本を送っている途中
    bool recovering = false;
    const twai_frame_t* current = nullptr;
    std::vector<const twai_frame_t*> waiting;  // 中身ではなく、置き場所を覚える
};
inline Twai twai_node;

inline void twai_start() {
    const twai_frame_t& frame = *twai_node.current;
    Sent sent{frame.header.id, frame.header.dlc, frame.header.ide, frame.header.rtr, {}};
    if (sent.dlc == 0) sent.dlc = static_cast<std::uint16_t>(frame.buffer_len);
    std::copy_n(frame.buffer, frame.buffer_len, sent.data.begin());
    twai_sent.push_back(sent);
}
inline void twai_start_next() {
    twai_node.busy = !twai_node.waiting.empty();
    if (!twai_node.busy) return;
    twai_node.current = twai_node.waiting.front();
    twai_node.waiting.erase(twai_node.waiting.begin());
    twai_start();
}

// 送っていた1本が終わる。再送しない設定なので、失敗しても終わりは同じ。
inline void twai_finish() {
    if (twai_node.busy && twai_node.state != TWAI_ERROR_BUS_OFF) twai_start_next();
}
// 送信の誤りが重なり、バスから切り離される。
inline void twai_bus_off() { twai_node.state = TWAI_ERROR_BUS_OFF; }
// バスの空きが続く。復帰を始めていれば、戻る。
inline void twai_bus_idle() {
    if (!twai_node.recovering) return;
    twai_node.recovering = false;
    twai_node.state = TWAI_ERROR_ACTIVE;
    twai_node.tx_errors = twai_node.rx_errors = 0;
    twai_start_next();
}

}  // namespace fake

inline esp_err_t twai_new_node_onchip(const twai_onchip_node_config_t* config,
                                      twai_node_handle_t* node) {
    if (fake::twai_result != ESP_OK) return fake::twai_result;
    fake::twai = *config;
    fake::twai_node = {};
    fake::twai_sent.clear();
    *node = reinterpret_cast<twai_node_handle_t>(&fake::twai_node);
    return ESP_OK;
}

inline esp_err_t twai_node_register_event_callbacks(twai_node_handle_t,
                                                    const twai_event_callbacks_t* callbacks,
                                                    void* context) {
    if (fake::twai_register_result != ESP_OK) return fake::twai_register_result;
    if (fake::twai_node.state != TWAI_ERROR_BUS_OFF) return ESP_ERR_INVALID_STATE;
    fake::twai_callbacks = *callbacks;
    fake::twai_context = context;
    return ESP_OK;
}

// 送っている途中で止めていたら、同じフレームを初めから送り直す。
inline esp_err_t twai_node_enable(twai_node_handle_t) {
    if (fake::twai_enable_result != ESP_OK) return fake::twai_enable_result;
    if (fake::twai_node.state != TWAI_ERROR_BUS_OFF) return ESP_ERR_INVALID_STATE;
    fake::twai_node.state = TWAI_ERROR_ACTIVE;
    fake::twai_node.tx_errors = fake::twai_node.rx_errors = 0;
    if (fake::twai_node.busy) fake::twai_start();
    return ESP_OK;
}

inline esp_err_t twai_node_disable(twai_node_handle_t) {
    if (fake::twai_node.state == TWAI_ERROR_BUS_OFF) return ESP_ERR_INVALID_STATE;
    fake::twai_node.state = TWAI_ERROR_BUS_OFF;
    return ESP_OK;
}

inline esp_err_t twai_node_recover(twai_node_handle_t) {
    if (fake::twai_node.state != TWAI_ERROR_BUS_OFF) return ESP_ERR_INVALID_STATE;
    fake::twai_node.recovering = true;
    return ESP_OK;
}

inline esp_err_t twai_node_get_info(twai_node_handle_t, twai_node_status_t* status,
                                    twai_node_record_t*) {
    if (fake::twai_info_result != ESP_OK) return fake::twai_info_result;
    const fake::Twai& node = fake::twai_node;
    *status = {node.state, static_cast<std::uint16_t>(node.tx_errors),
               static_cast<std::uint16_t>(node.rx_errors),
               static_cast<std::uint32_t>(fake::twai.tx_queue_depth - node.waiting.size())};
    return ESP_OK;
}

inline esp_err_t twai_node_transmit(twai_node_handle_t, const twai_frame_t* frame, int) {
    if (fake::twai_transmit_result != ESP_OK) return fake::twai_transmit_result;
    if (frame->buffer_len > 8) return ESP_ERR_INVALID_ARG;
    if (frame->header.dlc && frame->header.dlc != frame->buffer_len) return ESP_ERR_INVALID_ARG;
    fake::Twai& node = fake::twai_node;
    if (node.state == TWAI_ERROR_BUS_OFF) return ESP_ERR_INVALID_STATE;
    if (node.waiting.size() == fake::twai.tx_queue_depth) return ESP_ERR_TIMEOUT;
    node.waiting.push_back(frame);
    if (!node.busy) fake::twai_start_next();
    return ESP_OK;
}

// 試験では、待つ時間は0だけを使う。
inline esp_err_t twai_node_transmit_wait_all_done(twai_node_handle_t, int timeout_ms) {
    if (timeout_ms != 0) std::abort();
    if (fake::twai_node.state == TWAI_ERROR_BUS_OFF) return ESP_ERR_INVALID_STATE;
    return fake::twai_node.busy ? ESP_ERR_TIMEOUT : ESP_OK;
}

// 9以上の長さも、中身は8バイトまで。リモートフレームには中身が無い。
inline esp_err_t twai_node_receive_from_isr(twai_node_handle_t, twai_frame_t* frame) {
    if (fake::twai_receive_result != ESP_OK) return fake::twai_receive_result;
    frame->header = fake::twai_frame.header;
    if (frame->header.rtr) return ESP_OK;
    const std::size_t size = std::min<std::size_t>(frame->header.dlc, 8);
    std::memcpy(frame->buffer, fake::twai_frame.buffer, std::min(size, frame->buffer_len));
    return ESP_OK;
}
