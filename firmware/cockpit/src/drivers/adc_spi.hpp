// 外付けADC（ADS7038）につなぐSPI。ADCだけで使う。
//
// 割込みとDMAを使わず、1フレームごとに終わりを待つ。回路と値の正本はDocsのCockpit仕様 §8.3と§8.7。
#pragma once

#include <algorithm>
#include <optional>

#include "board/pins.hpp"
#include "driver/spi_master.h"
#include "esp_rom_sys.h"
#include "logic/ads7038.hpp"

namespace cockpit {

class AdcSpi {
  public:
    // ADC・入力のタスクから呼ぶ。失敗したら、以後はずっと通信できない。
    void begin() {
        spi_bus_config_t bus = {};
        bus.mosi_io_num = board::pin::kAdcMosi;
        bus.miso_io_num = board::pin::kAdcMiso;
        bus.sclk_io_num = board::pin::kAdcSclk;
        bus.quadwp_io_num = -1;
        bus.quadhd_io_num = -1;
        spi_device_interface_config_t device = {};
        device.mode = 0;
        device.clock_speed_hz = 8'000'000;
        device.spics_io_num = board::pin::kAdcCsN;
        device.queue_size = 1;
        // 例外（R2）：バスの占有は、portMAX_DELAYしか選べない。ほかに使う部品が無いので、待たない。
        ready_ = spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_DISABLED) == ESP_OK &&
                 spi_bus_add_device(SPI2_HOST, &device, &device_) == ESP_OK &&
                 spi_device_acquire_bus(device_, portMAX_DELAY) == ESP_OK;
    }

    // 1フレームを送り、受けたフレームを返す。終わらなければ、nulloptを返す。
    [[nodiscard]] std::optional<AdcFrame> transfer(const AdcFrame& frame, int bytes) {
        if (!ready_) return std::nullopt;
        // 前の転送が終わっていなければ、次を始められない。
        if (busy_ && spi_device_polling_end(device_, 0) != ESP_OK) return std::nullopt;
        busy_ = false;

        esp_rom_delay_us(kGapUs);
        transaction_ = {};
        transaction_.flags = SPI_TRANS_USE_TXDATA | SPI_TRANS_USE_RXDATA;
        transaction_.length = static_cast<std::size_t>(bytes) * 8;
        std::copy(frame.begin(), frame.end(), transaction_.tx_data);
        // 受信できなかったときに、前の正しい値が残らないようにする。
        std::fill(std::begin(transaction_.rx_data), std::end(transaction_.rx_data), 0xFF);
        // 例外（R2）：始める側は、portMAX_DELAYしか選べない。ほかに使う部品が無いので、待たない。
        if (spi_device_polling_start(device_, &transaction_, portMAX_DELAY) != ESP_OK)
            return std::nullopt;
        busy_ = true;
        if (spi_device_polling_end(device_, kTimeoutTicks) != ESP_OK) return std::nullopt;
        busy_ = false;

        AdcFrame reply{};
        std::copy(std::begin(transaction_.rx_data), std::end(transaction_.rx_data), reply.begin());
        return reply;
    }

  private:
    static constexpr int kGapUs = 5;  // 4回の平均が終わるまで（最大4.24 µs）待つ
    static constexpr TickType_t kTimeoutTicks = 1;

    spi_device_handle_t device_ = nullptr;
    spi_transaction_t transaction_ = {};  // 終わるまで、ドライバが使う
    bool ready_ = false;
    bool busy_ = false;
};

}  // namespace cockpit
