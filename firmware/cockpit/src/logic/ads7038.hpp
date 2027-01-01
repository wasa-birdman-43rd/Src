// 操縦桿を読む外付けADC（TI ADS7038-Q1）の初期化と、1 msごとの読み取り。
//
// ESP-IDFに依存しない。busは、1フレームを送って受ける部品（実機では drivers/adc_spi.hpp）。
// 動作の正本は、DocsのCockpit仕様 §8.6〜§8.8。表と節の番号は、データシートSBAS981Aのもの。
#pragma once

#include <array>
#include <cstdint>
#include <iterator>
#include <optional>

#include "input_monitor.hpp"

namespace cockpit {

// SPIで送受信する1フレーム。CRCを使う間は、最後の1バイトがCRCになる。
using AdcFrame = std::array<std::uint8_t, 4>;

// CRC-8（多項式0x07、初期値0）。
inline std::uint8_t adc_crc(const AdcFrame& frame, int size) {
    unsigned crc = 0;
    for (int i = 0; i < size; ++i) {
        crc ^= frame[i];
        for (int bit = 0; bit < 8; ++bit) crc = (crc << 1) ^ ((crc & 0x80) ? 0x107 : 0);
    }
    return static_cast<std::uint8_t>(crc);
}

class Ads7038 {
  public:
    // 初期化を始める。電源を入れたときと、異常が続いたときに呼ぶ。
    void begin(TimeUs now) {
        stage_ = Stage::kReset;
        began_at_ = now;
        next_at_ = now + kResetUs;
        ++begin_count_;
    }

    bool initializing() const { return stage_ < Stage::kRunning; }
    TimeUs began_at() const { return began_at_; }
    std::uint32_t begin_count() const { return begin_count_; }
    std::uint32_t bad_frame_count() const { return bad_frame_count_; }

    // 1 msごとに呼ぶ。busの transfer(フレーム, バイト数) は、返ってきたフレームを返す。
    // 初期化の間と、SPIが止まった後は、device_faultを立てて返す。
    template <typename Bus>
    [[nodiscard]] AdcCycle step(Bus& bus, TimeUs now) {
        if (stage_ == Stage::kRunning) return read_cycle(bus);
        if (initializing() && now >= next_at_) initialize(bus, now);
        AdcCycle none{};
        none.device_fault = true;
        return none;
    }

  private:
    enum class Stage { kReset, kResetAgain, kConfigure, kRunning, kStopped };

    static constexpr TimeUs kResetUs = 6'000;  // 電源投入とリセットの後は、5 ms以上待つ（§7.7）

    // コマンド（表8-9）
    static constexpr std::uint8_t kWrite = 0x08;
    static constexpr std::uint8_t kRead = 0x10;

    // レジスタ（§8.5）
    static constexpr std::uint8_t kSystemStatus = 0x00;
    static constexpr std::uint8_t kGeneralConfig = 0x01;
    static constexpr std::uint8_t kChannelSelect = 0x11;

    // SYSTEM_STATUSのビット
    static constexpr std::uint8_t kInputCrcError = 0x02;
    static constexpr std::uint8_t kBrownOut = 0x01;

    // GENERAL_CFGのビット
    static constexpr std::uint8_t kCrcEnable = 0x40;
    static constexpr std::uint8_t kAllAnalog = 0x04;
    static constexpr std::uint8_t kCalibrate = 0x02;
    static constexpr std::uint8_t kReset = 0x01;

    // 1 msに1つずつ読み戻して、正しいことを確かめるレジスタ。maskは、比べるビット。
    struct Register {
        std::uint8_t address;
        std::uint8_t value;
        std::uint8_t mask;
    };
    static constexpr Register kRegisters[] = {
        {kSystemStatus, 0x80, 0x85},                      // 電圧低下と、内部の設定の誤りが無い
        {kGeneralConfig, kCrcEnable | kAllAnalog, 0x76},  // オフセット校正も終わっている
        {0x02, 0x10, 0xB3},                               // DATA_CFG：結果にチャネル番号を付ける
        {0x03, 0x02, 0x07},                               // OSR_CFG：4回の平均
        {0x04, 0x00, 0xFF},                               // OPMODE_CFG：手動、高速の発振器
        {0x05, 0x00, 0xFF},                               // PIN_CFG：全部アナログ入力
        {0x10, 0x00, 0x13},                               // SEQUENCE_CFG：手動
        {kChannelSelect, 6, 0x0F},                        // 読み戻すときに選んでいるチャネル
    };

    // 結果が届く順のチャネル（AdcResultの順。Cockpit仕様 §8.7の表）
    static constexpr std::uint8_t kChannels[kAdcResultCount] = {6, 0, 4, 1, 7, 2, 5, 3};

    static AdcFrame command(std::uint8_t operation, std::uint8_t address, std::uint8_t value) {
        AdcFrame frame = {operation, address, value, 0};
        frame[3] = adc_crc(frame, 3);
        return frame;
    }
    static AdcFrame write(std::uint8_t address, std::uint8_t value) {
        return command(kWrite, address, value);
    }
    static AdcFrame select(std::uint8_t channel) { return write(kChannelSelect, channel); }

    // ADCだけ、またはESP32だけが再起動した後は、CRCが有効か分からない。32ビット（CRC付き）と
    // 24ビットの両方でリセットし、CRCが無効の状態にそろえてから設定する。
    // 正しく設定できたかは、読み取りを始めた後の読み戻しで分かる。
    template <typename Bus>
    void initialize(Bus& bus, TimeUs now) {
        next_at_ = now + kResetUs;
        if (stage_ == Stage::kReset) {
            const bool sent = bus.transfer(write(kGeneralConfig, kReset), 4).has_value();
            stage_ = sent ? Stage::kResetAgain : Stage::kStopped;
        } else if (stage_ == Stage::kResetAgain) {
            const bool sent = bus.transfer(write(kGeneralConfig, kReset), 3).has_value();
            stage_ = sent ? Stage::kConfigure : Stage::kStopped;
        } else {
            stage_ = configure(bus) ? Stage::kRunning : Stage::kStopped;
        }
    }

    template <typename Bus>
    [[nodiscard]] static bool configure(Bus& bus) {
        bool sent = bus.transfer(write(kGeneralConfig, kCrcEnable | kAllAnalog), 3).has_value();
        for (const Register& r : kRegisters) {
            if (r.address == kSystemStatus) continue;
            sent = sent && bus.transfer(write(r.address, r.value), 4);
        }
        sent = sent && bus.transfer(write(kSystemStatus, kBrownOut), 4);  // 1を書くと消える
        return sent && bus.transfer(write(kGeneralConfig, kCrcEnable | kAllAnalog | kCalibrate), 4);
    }

    // 8個の結果と、レジスタ1個の読み戻し。書いたチャネルの結果は、2フレーム後に届く。
    template <typename Bus>
    [[nodiscard]] AdcCycle read_cycle(Bus& bus) {
        // 前の周期に異常があれば、理由が分かるSYSTEM_STATUSを先に読む。
        const Register& checked = kRegisters[disturbed_ ? 0 : next_register_];
        next_register_ = (next_register_ + 1) % static_cast<int>(std::size(kRegisters));
        const AdcFrame commands[] = {
            select(4),
            select(1),
            select(7),
            select(2),
            select(5),
            select(3),
            // ADCが受けた指令のCRCが合わなかった後は、印を消すまで、チャネルを選べない。
            input_crc_error_ ? write(kSystemStatus, kInputCrcError) : AdcFrame{},
            select(6),
            command(kRead, checked.address, 0),  // この応答の中身は決まっていないので、使わない
            select(0),
        };

        AdcCycle cycle{};
        AdcFrame last{};
        for (int i = 0; i < static_cast<int>(std::size(commands)); ++i) {
            const std::optional<AdcFrame> reply = bus.transfer(commands[i], 4);
            if (!reply) {
                // SPIが止まった。待ち続けて操舵のタスクを止めないように、初期化し直すまで使わない。
                stage_ = Stage::kStopped;
                cycle.device_fault = true;
                return cycle;
            }
            last = *reply;
            if (i < kAdcResultCount) read_result(cycle, i, last);
        }
        check_register(cycle, checked, last);
        disturbed_ = cycle.bad_frames != 0;
        return cycle;
    }

    // 変換結果（表8-6）：結果16ビット、チャネル番号4ビット、0が4ビット、CRC
    void read_result(AdcCycle& cycle, int index, const AdcFrame& reply) {
        if (reply[3] == adc_crc(reply, 3) && reply[2] == kChannels[index] << 4) {
            cycle.code[index] = static_cast<std::uint16_t>(reply[0] << 8 | reply[1]);
        } else {
            mark_bad(cycle, index);
        }
    }

    // レジスタの値（図8-13）：値8ビット、CRC
    void check_register(AdcCycle& cycle, const Register& checked, const AdcFrame& reply) {
        if (reply[1] != adc_crc(reply, 1)) {
            mark_bad(cycle, kAdcResultCount);
            return;
        }
        cycle.device_fault = (reply[0] & checked.mask) != checked.value;
        if (checked.address == kSystemStatus) input_crc_error_ = (reply[0] & kInputCrcError) != 0;
    }

    void mark_bad(AdcCycle& cycle, int frame) {
        cycle.bad_frames |= static_cast<std::uint16_t>(1 << frame);
        ++bad_frame_count_;
    }

    Stage stage_ = Stage::kStopped;
    TimeUs began_at_ = 0;
    TimeUs next_at_ = 0;
    int next_register_ = 0;
    bool disturbed_ = false;
    bool input_crc_error_ = false;
    std::uint32_t begin_count_ = 0;
    std::uint32_t bad_frame_count_ = 0;
};

}  // namespace cockpit
