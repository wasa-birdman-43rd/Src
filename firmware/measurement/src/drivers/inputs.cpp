#include "drivers/inputs.hpp"

#include <atomic>

#include "board/pins.hpp"
#include "driver/gpio.h"
#include "driver/mcpwm_cap.h"
#include "driver/uart.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

namespace measurement {

// ---- I2C ----

namespace {

// センサーがSDAをLowにしたまま止まっていたら、放すまでクロックを送り、ストップ条件で終える。
// ESP-IDFのi2c_master_bus_resetは、ESP32-S3ではクロックを送り終える前に回路を初期化してしまう。
void release_bus(gpio_num_t sda, gpio_num_t scl) {
    constexpr std::uint32_t kHalfUs = 5;
    for (const gpio_num_t pin : {sda, scl}) {
        gpio_reset_pin(pin);
        gpio_set_level(pin, 1);
        gpio_set_direction(pin, GPIO_MODE_INPUT_OUTPUT_OD);
        gpio_set_pull_mode(pin, GPIO_FLOATING);
    }
    esp_rom_delay_us(kHalfUs);
    if (gpio_get_level(sda)) return;
    for (int i = 0; i < 9 && !gpio_get_level(sda); ++i) {
        gpio_set_level(scl, 0);
        esp_rom_delay_us(kHalfUs);
        gpio_set_level(scl, 1);
        esp_rom_delay_us(kHalfUs);
    }
    gpio_set_level(scl, 0);
    gpio_set_level(sda, 0);
    esp_rom_delay_us(kHalfUs);
    gpio_set_level(scl, 1);
    esp_rom_delay_us(kHalfUs);
    gpio_set_level(sda, 1);
    esp_rom_delay_us(kHalfUs);
}

}  // namespace

bool I2cMaster::begin(int port, int sda, int scl, std::span<const std::uint8_t> addresses) {
    if (addresses.size() > devices_.size()) return false;
    // センサーが無いと、失敗のたびに出力されて、ほかのログが読めなくなる。
    esp_log_level_set("i2c.master", ESP_LOG_NONE);
    port_ = port;
    sda_ = sda;
    scl_ = scl;
    for (const std::uint8_t address : addresses) devices_[device_count_++].address = address;
    return open();
}

bool I2cMaster::open() {
    const auto sda = static_cast<gpio_num_t>(sda_);
    const auto scl = static_cast<gpio_num_t>(scl_);
    release_bus(sda, scl);

    i2c_master_bus_config_t config = {};
    config.i2c_port = port_;
    config.sda_io_num = sda;
    config.scl_io_num = scl;
    config.clk_source = I2C_CLK_SRC_DEFAULT;
    config.glitch_ignore_cnt = 7;
    if (i2c_new_master_bus(&config, &bus_) != ESP_OK) {
        bus_ = nullptr;
        return false;
    }
    for (std::size_t i = 0; i < device_count_; ++i) {
        i2c_device_config_t device = {};
        device.dev_addr_length = I2C_ADDR_BIT_LEN_7;
        device.device_address = devices_[i].address;
        device.scl_speed_hz = 400'000;
        if (i2c_master_bus_add_device(bus_, &device, &devices_[i].handle) != ESP_OK) {
            devices_[i].handle = nullptr;
            close();
            return false;
        }
    }
    return true;
}

void I2cMaster::close() {
    if (!bus_) return;
    for (Device& device : devices_) {
        if (device.handle) i2c_master_bus_rm_device(device.handle);
        device.handle = nullptr;
    }
    i2c_del_master_bus(bus_);
    bus_ = nullptr;
}

void I2cMaster::recover() {
    if (bus_ && gpio_get_level(static_cast<gpio_num_t>(sda_))) {
        i2c_master_bus_reset(bus_);  // 線は空いている。ESP32の回路だけを初期化する
        return;
    }
    // 例外（R3）：ESP-IDFでは、線を自分で動かすには、I2Cのドライバを作り直すしかない。操舵の無い基板で、
    // 使う量は毎回同じ。失敗したら、次の失敗の後でもう一度やり直す（transfer）。
    close();
    static_cast<void>(open());
}

bool I2cMaster::transfer(std::uint8_t address, std::span<const std::uint8_t> tx,
                         std::span<std::uint8_t> rx) {
    for (std::size_t i = 0; i < device_count_; ++i) {
        if (devices_[i].address != address) continue;
        const i2c_master_dev_handle_t handle = devices_[i].handle;
        esp_err_t result = ESP_ERR_INVALID_STATE;
        if (!handle) {
            // 復旧に失敗した。下で、もう一度やり直す。
        } else if (rx.empty()) {
            result = i2c_master_transmit(handle, tx.data(), tx.size(), kTimeoutMs);
        } else if (tx.empty()) {
            result = i2c_master_receive(handle, rx.data(), rx.size(), kTimeoutMs);
        } else {
            result = i2c_master_transmit_receive(handle, tx.data(), tx.size(), rx.data(), rx.size(),
                                                 kTimeoutMs);
        }
        if (result == ESP_OK) {
            failures_ = 0;
            return true;
        }
        if (++failures_ >= kMaxFailures) {
            recover();
            failures_ = 0;
        }
        return false;
    }
    return false;
}

// ---- 高度計 ----

bool altimeter_begin() {
    uart_config_t config = {};
    config.baud_rate = 9600;
    config.data_bits = UART_DATA_8_BITS;
    config.parity = UART_PARITY_DISABLE;
    config.stop_bits = UART_STOP_BITS_1;
    config.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
    config.source_clk = UART_SCLK_DEFAULT;
    return uart_driver_install(UART_NUM_0, 256, 0, 0, nullptr, 0) == ESP_OK &&
           uart_param_config(UART_NUM_0, &config) == ESP_OK &&
           uart_set_pin(UART_NUM_0, UART_PIN_NO_CHANGE, board::pin::kUart0Rx, UART_PIN_NO_CHANGE,
                        UART_PIN_NO_CHANGE) == ESP_OK &&
           uart_set_line_inverse(UART_NUM_0, UART_SIGNAL_RXD_INV) == ESP_OK &&
           uart_flush_input(UART_NUM_0) == ESP_OK;
}

std::optional<char> altimeter_read() {
    char c = 0;
    return uart_read_bytes(UART_NUM_0, &c, 1, 0) == 1 ? std::optional(c) : std::nullopt;
}

// ---- 回転数 ----

namespace {

constexpr int kQueueLength = 256;  // 仮。2回路とも3 kHzなら、約40 ms分
StaticQueue_t queue_control;
std::uint8_t queue_storage[kQueueLength * sizeof(PulseEdge)];
QueueHandle_t queue;
std::atomic<std::uint32_t> dropped{0};
mcpwm_cap_timer_handle_t timer;

bool IRAM_ATTR on_capture(mcpwm_cap_channel_handle_t, const mcpwm_capture_event_data_t* event,
                          void* channel) {
    const PulseEdge edge = {
        .at = esp_timer_get_time(),
        .ticks = event->cap_value,
        .channel = static_cast<std::uint8_t>(reinterpret_cast<std::uintptr_t>(channel))};
    BaseType_t woken = pdFALSE;
    if (xQueueSendFromISR(queue, &edge, &woken) != pdTRUE) {
        dropped.fetch_add(1, std::memory_order_relaxed);
    }
    return woken == pdTRUE;
}

}  // namespace

bool pulses_begin() {
    queue = xQueueCreateStatic(kQueueLength, sizeof(PulseEdge), queue_storage, &queue_control);

    mcpwm_capture_timer_config_t timer_config = {};
    timer_config.group_id = 0;
    timer_config.clk_src = MCPWM_CAPTURE_CLK_SRC_DEFAULT;
    if (mcpwm_new_capture_timer(&timer_config, &timer) != ESP_OK) return false;

    constexpr int kPins[kPulseChannels] = {board::pin::kRpmProp, board::pin::kRpmWind};
    for (std::uintptr_t i = 0; i < kPulseChannels; ++i) {
        mcpwm_capture_channel_config_t config = {};
        config.gpio_num = kPins[i];
        config.prescale = 1;
        config.flags.pos_edge = true;
        mcpwm_cap_channel_handle_t channel;
        const mcpwm_capture_event_callbacks_t callbacks = {.on_cap = on_capture};
        if (mcpwm_new_capture_channel(timer, &config, &channel) != ESP_OK ||
            mcpwm_capture_channel_register_event_callbacks(channel, &callbacks,
                                                           reinterpret_cast<void*>(i)) != ESP_OK ||
            mcpwm_capture_channel_enable(channel) != ESP_OK) {
            return false;
        }
    }
    return mcpwm_capture_timer_enable(timer) == ESP_OK &&
           mcpwm_capture_timer_start(timer) == ESP_OK;
}

std::uint32_t pulses_hz() {
    std::uint32_t hz = 0;
    if (timer) mcpwm_capture_timer_get_resolution(timer, &hz);
    return hz;
}

std::optional<PulseEdge> pulses_read() {
    PulseEdge edge;
    return xQueueReceive(queue, &edge, 0) == pdTRUE ? std::optional(edge) : std::nullopt;
}

std::uint32_t pulses_dropped() { return dropped.load(std::memory_order_relaxed); }

}  // namespace measurement
