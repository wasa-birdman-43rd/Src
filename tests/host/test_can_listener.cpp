// 計測基板のCANの受信が、バスに何も出さないことと、届いたフレームを全部残すことを、代用の
// ドライバで確かめる。
#include <vector>

#include "check.hpp"
#include "drivers/can_listener.hpp"

namespace {

using measurement::CanListener;

struct Record {
    logfmt::Type type;
    core::TimeUs at;
    std::vector<std::uint8_t> payload;
    bool operator==(const Record&) const = default;
};

class Log final : public logfmt::Sink {
  public:
    std::vector<Record> records;
    bool put(logfmt::Type type, core::TimeUs at, std::span<const std::uint8_t> payload) override {
        records.push_back({type, at, {payload.begin(), payload.end()}});
        return true;
    }
};

// 割込みを1回起こす。中身は 1、2、3…
void arrive(std::uint32_t id, std::uint16_t dlc, bool ide = false, bool rtr = false) {
    std::uint8_t data[8] = {1, 2, 3, 4, 5, 6, 7, 8};
    fake::twai_frame = {{id, dlc, ide, rtr}, data, sizeof(data)};
    fake::twai_callbacks.on_rx_done(nullptr, nullptr, fake::twai_context);
}

void test_silent() {
    board::enter_safe_state();
    fake::events.clear();
    CanListener can;
    const bool started = can.begin();
    bool tx_high = false;  // STBをLOWにする前から、送信ピンがHIGHのまま
    bool listening = false;
    bool silent = true;
    for (const fake::Event& event : fake::events) {
        if (event.gpio == board::pin::kCanTx) {
            tx_high = event.drives && event.level;
            silent &= tx_high;
        }
        if (event.gpio == board::pin::kCanStb && !event.level) {
            listening = true;
            silent &= tx_high;
        }
    }
    check(started && listening && silent, "送信ピンをHIGHにしてから、バスにつながる");
    check(fake::twai.io_cfg.tx == GPIO_NUM_NC && fake::twai.flags.enable_listen_only,
          "ドライバには送信ピンを渡さず、受信専用にする");

    board::enter_safe_state();
    fake::twai_result = -1;
    CanListener broken;
    Log log;
    check(!broken.begin() && fake::pins[board::pin::kCanStb].level, "始められなければ、つながない");
    broken.poll(log);
    check(log.records.empty() && !broken.fresh(0), "その後に呼んでも、何も起きない");
    fake::twai_result = ESP_OK;
}

void test_receive() {
    static CanListener can;
    check(can.begin(), "始める");
    Log log;
    fake::now_us = 1000;
    arrive(0x020, 8);
    fake::now_us = 1500;
    arrive(0x7FF, 0);
    arrive(0x24A, 3);
    arrive(0x24A, 15);  // 8より大きい長さは、8バイトを表す
    arrive(0x10020, 8, true);
    arrive(0x020, 8, false, true);
    check(!can.fresh(1500), "取り出すまでは、届いていない扱い");
    can.poll(log);
    const Record wanted[] = {
        {logfmt::Type::kCan, 1000, {0x20, 0, 1, 2, 3, 4, 5, 6, 7, 8}},
        {logfmt::Type::kCan, 1500, {0xFF, 7}},
        {logfmt::Type::kCan, 1500, {0x4A, 2, 1, 2, 3}},
        {logfmt::Type::kCan, 1500, {0x4A, 2, 1, 2, 3, 4, 5, 6, 7, 8}},
    };
    check(std::equal(log.records.begin(), log.records.end(), std::begin(wanted), std::end(wanted)),
          "ID、長さ、中身、割込みの時刻を、そのまま残す");
    check(can.fresh(1500 + CanListener::kStaleUs - 1) && !can.fresh(1500 + CanListener::kStaleUs),
          "0.5秒届かなければ、途絶とする");

    log.records.clear();
    for (std::size_t i = 0; i < CanListener::kDepth + 5; ++i) arrive(0x020, 8);
    can.poll(log);
    check(log.records.size() == CanListener::kDepth && can.count().lost == 5 &&
              can.count().received == 4 + CanListener::kDepth + 5,
          "いっぱいなら新しいものを捨て、数える");

    const fake::Pin& tx = fake::pins[board::pin::kCanTx];
    check(tx.level && tx.mode == GPIO_MODE_OUTPUT, "受けた後も、送信ピンはHIGHのまま");
}

}  // namespace

int main() {
    test_silent();
    test_receive();
    return failures == 0 ? 0 : 1;
}
