// INA226のピンの動きの模型。レジスタと通信の形は、TIのデータシート（SBOS547C）§6.5.5 と §7.1 による。
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <utility>
#include <vector>

class Ina226 {
  public:
    explicit Ina226(std::uint8_t address) : address_(address) {}

    std::array<std::uint16_t, 8> reg = {0x4127};  // 電源を入れた直後の設定
    bool alive = true;                            // falseなら、線を放したまま何もしない
    bool idle() const { return state_ == State::kIdle; }
    bool pulls_sda() const { return alive && pulls_; }

    void start() {
        state_ = State::kAddress;
        bit_ = -1;  // STARTの直後の立下りは、ビットの終わりに数えない
        pulls_ = false;
    }
    void stop() {
        state_ = State::kIdle;
        pulls_ = false;
    }
    void rise(bool sda) {
        if (bit_ < 8) shift_ = static_cast<std::uint16_t>(shift_ << 1 | (sda ? 1 : 0));
        if (bit_ == 8) master_acked_ = !sda;
    }
    void fall() {
        if (state_ == State::kIdle) return;
        ++bit_;
        if (bit_ == 8) end_of_byte();
        if (bit_ == 9) end_of_ack();
        if (state_ == State::kRead && bit_ < 8) {
            pulls_ = (reg[pointer_] >> (15 - bytes_ % 2 * 8 - bit_) & 1) == 0;
        }
    }

  private:
    enum class State { kIdle, kAddress, kPointer, kWrite, kRead };

    void end_of_byte() {
        pulls_ = state_ != State::kRead;  // 受けたら応える。送ったときは、相手の応答を待つ
        if (state_ == State::kAddress && (shift_ >> 1 & 0x7F) != address_) stop();
        if (state_ == State::kPointer) pointer_ = shift_ & 7;
        const bool writable = pointer_ < 1 || pointer_ > 4;  // 測った値は、読むだけ
        if (state_ == State::kWrite && ++bytes_ == 2 && writable) reg[pointer_] = shift_;
    }
    void end_of_ack() {
        pulls_ = false;
        bit_ = 0;
        if (state_ == State::kAddress) {
            state_ = (shift_ & 1) != 0 ? State::kRead : State::kPointer;
            bytes_ = 0;
        } else if (state_ == State::kPointer) {
            state_ = State::kWrite;
        } else if (state_ == State::kRead) {
            ++bytes_;
            if (!master_acked_) stop();
        }
    }

    std::uint8_t address_;
    State state_ = State::kIdle;
    int bit_ = 0;  // バイトの中の何ビット目か。8は応答
    int bytes_ = 0;
    std::uint16_t shift_ = 0;
    std::uint8_t pointer_ = 0;
    bool pulls_ = false, master_acked_ = false;
};

// プルアップされた2本の線。誰かがLOWにすれば、LOWになる。Monitorの線として使う。
class Wires {
  public:
    std::vector<Ina226> chips;
    bool scl_shorted = false, sda_shorted = false;  // GNDとの短絡
    bool master_gone = false;                       // ESP32が再起動し、線を放した
    int waits = 0;
    int heal_in = 0;    // この回数だけ待つと、SCLの短絡が直る。0なら直らない
    int edges = 0;      // SCLの変化の数
    int event_at = -1;  // SCLがこの回数変わったら、eventを起こす
    std::function<void()> event;
    bool begun = false;

    void begin() { begun = true; }
    // 線の立上りには時間がかかるので、待つ前に読むとLOWに見える。
    bool scl() const { return scl_level() && !rising_[0]; }
    bool sda() const { return sda_level() && !rising_[1]; }
    void wait() {
        ++waits;
        if (heal_in > 0 && --heal_in == 0) change([&] { scl_shorted = false; });
        rising_ = {};
    }
    void set_scl(bool level) {
        change([&] { scl_out_ = level; });
    }
    void set_sda(bool level) {
        change([&] { sda_out_ = level; });
    }

    // 線の状態を変え、変わった線を、つながっているICに見せる。
    void change(const std::function<void()>& work) {
        const bool scl_before = scl_level(), sda_before = sda_level();
        work();
        const bool scl_now = scl_level(), sda_now = sda_level();
        for (Ina226& chip : chips) {
            if (!chip.alive) continue;
            if (scl_before && scl_now && sda_before != sda_now) {
                sda_now ? chip.stop() : chip.start();
            }
            if (!scl_before && scl_now) chip.rise(sda_now && !rising_[1]);
            if (scl_before && !scl_now) chip.fall();
        }
        rising_[0] |= !scl_before && scl_level();
        rising_[1] |= !sda_before && sda_level();
        if (scl_before != scl_now && ++edges == event_at) event();
    }

  private:
    bool scl_level() const { return (scl_out_ || master_gone) && !scl_shorted; }
    bool sda_level() const {
        bool level = (sda_out_ || master_gone) && !sda_shorted;
        for (const Ina226& chip : chips) level &= !chip.pulls_sda();
        return level;
    }

    bool scl_out_ = true, sda_out_ = true;  // ESP32の出力。trueなら放している
    std::array<bool, 2> rising_ = {};
};
