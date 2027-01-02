// GPIOを自分で動かすI2C。基板の中のINA226を読むような、遅くてよい通信に使う。
//
// ESP-IDFのドライバは、割込みが鳴り止まないと割込みWDTで全体を再起動させ、操舵も止める。
// これは割込みもメモリの確保も使わず、線がどこで固着しても、決まった回数だけ待って戻る。
#pragma once

#include <cstdint>
#include <optional>

namespace power {

// Linesは2本の線。set_sclとset_sdaは、trueで線を放す（プルアップでHIGHになる）。
// sclとsdaは線の実際のレベル、waitはクロックの半周期の待ち。
template <typename Lines>
class SoftI2c {
  public:
    explicit SoftI2c(Lines& lines) : lines_(lines) {}

    // 16ビットのレジスタを読む。応答が無いか、線が固着していれば、nulloptを返す。
    [[nodiscard]] std::optional<std::uint16_t> read(std::uint8_t address, std::uint8_t reg) {
        open();
        send(address << 1);
        send(reg);
        start();
        send(address << 1 | 1);
        const int high = receive(true);
        const int low = receive(false);
        if (!close()) return std::nullopt;
        return static_cast<std::uint16_t>(high << 8 | low);
    }

    [[nodiscard]] bool write(std::uint8_t address, std::uint8_t reg, std::uint16_t value) {
        open();
        send(address << 1);
        send(reg);
        send(value >> 8);
        send(value & 0xFF);
        return close();
    }

  private:
    void open() {
        // 読み出しの途中で止まった相手は、SDAをLOWにし続ける。放すまでクロックを送る。
        for (int i = 0; i < 9 && !lines_.sda(); ++i) {
            set_scl(false);
            set_scl(true);
        }
        ok_ = lines_.sda() && lines_.scl();
        start();
    }

    // 線を放して終わり、ここまでの通信が全部できたかを返す。
    [[nodiscard]] bool close() {
        set_sda(false);
        set_scl(true);
        set_sda(true);
        return ok_;
    }

    void start() {
        if (!ok_) return;
        set_sda(true);
        set_scl(true);
        set_sda(false);
        lines_.set_scl(false);
    }

    // 1ビットを送り、その間のSDAのレベルを返す。受けるときは、trueを送って線を放しておく。
    bool clock(bool level) {
        set_sda(level);
        set_scl(true);
        ok_ = ok_ && lines_.scl();
        const bool seen = lines_.sda();
        lines_.set_scl(false);
        return seen;
    }

    void send(int byte) {
        for (int bit = 7; ok_ && bit >= 0; --bit) clock((byte >> bit & 1) != 0);
        if (ok_ && clock(true)) ok_ = false;  // 相手がいれば、LOWにして応える
    }

    int receive(bool more) {
        int byte = 0;
        for (int i = 0; ok_ && i < 8; ++i) byte = byte << 1 | (clock(true) ? 1 : 0);
        if (ok_) clock(!more);  // 続きを読むならLOW、最後ならHIGHを返す
        return byte;
    }

    void set_scl(bool level) {
        lines_.set_scl(level);
        lines_.wait();
    }

    void set_sda(bool level) {
        lines_.set_sda(level);
        lines_.wait();
    }

    Lines& lines_;
    bool ok_ = false;  // ここまで、応答があり、線も固着していないか
};

}  // namespace power
