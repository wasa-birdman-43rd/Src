// 操舵のCANの送受信（platform/can_bus.hpp）を、代用のドライバにつないで確かめる。バスに出る波形や、
// 割込みの重なりは、ここでは分からない。
#include <cstdio>
#include <string>

#include "check.hpp"
#include "platform/can_bus.hpp"

namespace {

using platform::CanBus;
using protocol::Payload;
using protocol::Power;
using protocol::Stick;
using protocol::TailTrim;
using protocol::Trim;

constexpr core::TimeUs kPeriod = 10'000;
constexpr core::TimeUs kLong = 5'000'000'000;  // 32 bitに入らない時刻（起動から約83分）

// 送受信を始めたCAN
struct Bench {
    CanBus can;
    Bench() {
        board::enter_safe_state();
        can.begin();
    }
};

// 割込みを1回起こす。
bool arrive(std::uint32_t id, Payload payload, std::uint16_t dlc = 8, bool ide = false,
            bool rtr = false) {
    fake::twai_frame = {{id, dlc, ide, rtr}, payload.data(), payload.size()};
    return fake::twai_callbacks.on_rx_done(nullptr, nullptr, fake::twai_context);
}
template <typename Message>
bool arrive(const Message& message) {
    return arrive(Message::kId, protocol::pack(message));
}

Stick stick(std::int16_t value, protocol::Sequence sequence) {
    return {{value, 0}, {true, true}, sequence};
}
template <typename Message>
fake::Sent frame_of(const Message& message) {
    return {Message::kId, 8, false, false, protocol::pack(message)};
}
fake::Sent frame_of(const Power& message) {
    return {message.id, 8, false, false, protocol::pack(message)};
}
bool sent(const std::vector<fake::Sent>& wanted) { return fake::twai_sent == wanted; }

// statusの応答のうち、CANの分
std::string status(const CanBus& can) {
    usb::Reply reply(1);
    can.add_status(reply);
    const std::string line(reply.finish());
    return line.substr(6, line.find('*') - 6);
}
std::string status_text(const char* state, int rejected, int not_sent, int recover_count) {
    char text[96];
    std::snprintf(text, sizeof(text), "can=%s can_rejected=%d can_not_sent=%d can_recover_count=%d",
                  state, rejected, not_sent, recover_count);
    return text;
}

void test_begin() {
    board::enter_safe_state();
    fake::events.clear();
    fake::silenced.clear();
    CanBus can;
    can.begin();
    const fake::Pin& stb = fake::pins[board::pin::kCanStb];
    check(stb.mode == GPIO_MODE_OUTPUT && !stb.level && fake::events.size() == 1,
          "始めたら、STBをLOWにしてバスにつながる");
    const twai_onchip_node_config_t& c = fake::twai;
    check(c.io_cfg.tx == board::pin::kCanTx && c.io_cfg.rx == board::pin::kCanRx &&
              c.io_cfg.quanta_clk_out == GPIO_NUM_NC && c.io_cfg.bus_off_indicator == GPIO_NUM_NC &&
              c.bit_timing.bitrate == 500'000,
          "ピンと速さ");
    check(c.fail_retry_cnt == 0 && c.tx_queue_depth == 1, "送り直さず、ためない");
    check(!c.flags.enable_listen_only && !c.flags.enable_self_test && !c.flags.enable_loopback,
          "受信専用や、試験用の設定にしない");
    check(fake::silenced == "esp_twai", "ドライバのログで、操舵のタスクを待たせない");
    check(status(can) == status_text("active", 0, 0, 0), "始めた直後の状態");
}

void test_begin_failed() {
    bool apart = true, quiet = true, failed = true;
    for (esp_err_t* result :
         {&fake::twai_result, &fake::twai_register_result, &fake::twai_enable_result}) {
        fake::twai_sent.clear();
        *result = -1;
        Bench bench;
        *result = ESP_OK;
        apart &= fake::pins[board::pin::kCanStb].level;
        for (core::TimeUs now = 0; now < 500'000; now += kPeriod) {
            bench.can.recover_if_stuck(now);
            bench.can.send(stick(1, 1));
            bench.can.send(Power{protocol::kTailBatteryId, 1, 1, true, 1});
            quiet &= !bench.can.take<Stick>();
        }
        quiet &= fake::twai_sent.empty();
        failed &= status(bench.can) == status_text("failed", 0, 50, 0);
    }
    check(apart, "どの段階で失敗しても、スタンバイのまま、バスにつながない");
    check(quiet && failed, "その後に呼んでも何も起きず、状態で分かる");
}

void test_receive() {
    Bench bench;
    CanBus& can = bench.can;
    check(!can.take<Stick>() && !can.take<Trim>() && !can.take<TailTrim>(), "届く前は、無い");
    fake::now_us = kLong + 1000;
    (void)arrive(Stick{{1000, -2500}, {true, false}, 258});
    fake::now_us = kLong + 1300;
    (void)arrive(Trim{{0, 400}, 7});
    fake::now_us = kLong + 1600;
    (void)arrive(TailTrim{{5, -6}, true, false, 9});
    fake::now_us = kLong + 9000;  // 取り出すのは、後になる
    const auto s = can.take<Stick>();
    const auto t = can.take<Trim>();
    const auto r = can.take<TailTrim>();
    check(s && s->message.stick[0] == 1000 && s->message.stick[1] == -2500 && s->message.valid[0] &&
              !s->message.valid[1] && s->message.sequence == 258 && t &&
              t->message.trim[1] == 400 && t->message.sequence == 7 && r &&
              r->message.trim[0] == 5 && r->message.trim[1] == -6 && r->message.received &&
              !r->message.launch && r->message.sequence == 9,
          "IDごとに、中身を取り違えずに受ける");
    check(s && s->at == kLong + 1000 && t && t->at == kLong + 1300 && r && r->at == kLong + 1600,
          "時刻は、取り出したときではなく、届いたとき");
    check(!can.take<Stick>() && !can.take<Trim>() && !can.take<TailTrim>(),
          "同じものを、2回は返さない");

    for (protocol::Sequence i = 1; i <= 5; ++i) (void)arrive(stick(100, i));
    const auto latest = can.take<Stick>();
    check(latest && latest->message.sequence == 5 && !can.take<Stick>(),
          "たまっていたら、最新の1つだけを返す");
}

void test_rejected() {
    Bench bench;
    CanBus& can = bench.can;
    const Payload good = protocol::pack(stick(100, 1));
    (void)arrive(stick(300, 9));
    int count = 0;
    bool woken = false;
    for (std::uint16_t dlc = 0; dlc <= 15; ++dlc) {
        if (dlc == 8) continue;
        woken |= arrive(Stick::kId, good, dlc);
        ++count;
    }
    woken |= arrive(Stick::kId, good, 8, true);
    woken |= arrive(Stick::kId, good, 8, false, true);
    count += 2;
    const auto kept = can.take<Stick>();
    check(kept && kept->message.sequence == 9 && !woken &&
              status(can) == status_text("active", count, 0, 0),
          "長さが8でない、拡張ID、リモートのフレームを捨てて数え、前の値は残す");

    Payload version = good, range = good;
    version[7] = 0x20;
    range[1] = 0x7F;  // 10000を超える
    for (const Payload& bad : {version, range}) {
        (void)arrive(Stick::kId, bad);
        check(!can.take<Stick>() && status(can) == status_text("active", ++count, 0, 0),
              "版が違うか、範囲外なら、捨てて数える");
    }

    for (const std::uint32_t id : {0x01Fu, 0x022u, 0x241u, 0x7FFu}) (void)arrive(id, good);
    (void)arrive(0x10020, good, 8, true);
    fake::twai_receive_result = ESP_ERR_INVALID_STATE;
    (void)arrive(Stick::kId, good);
    fake::twai_receive_result = ESP_OK;
    check(!can.take<Stick>() && !can.take<Trim>() && !can.take<TailTrim>() &&
              status(can) == status_text("active", count, 0, 0),
          "ほかのIDと、読み出せなかったものは、数えずに無視する");
}

void test_send() {
    Bench bench;
    CanBus& can = bench.can;
    std::vector<fake::Sent> wanted;
    const auto send = [&](const auto& message) {
        can.send(message);
        wanted.push_back(frame_of(message));
        fake::twai_finish();
    };
    send(Stick{{1000, -2500}, {true, true}, 258});
    send(Trim{{0, 400}, 7});
    send(TailTrim{{5, -6}, true, false, 9});
    send(Power{protocol::kTailBatteryId, 11100, -250, true, 3});
    check(sent(wanted), "それぞれのIDで、8バイトの標準フレームを送る");

    // 1本が終わらない間に、新しい指令が2つできた。
    can.send(stick(1, 1));
    can.send(stick(2, 2));
    can.send(Trim{{0, 3}, 3});
    wanted.push_back(frame_of(stick(1, 1)));
    const bool untouched =
        std::equal(fake::twai_sent.back().data.begin(), fake::twai_sent.back().data.end(),
                   fake::twai_node.current->buffer) &&
        fake::twai_node.current->header.id == Stick::kId;
    check(sent(wanted) && untouched && status(can) == status_text("active", 0, 2, 0),
          "送り終えるまでは、次を渡さず、送っている中身も書き換えない");
    fake::twai_finish();
    check(sent(wanted), "送れなかった古い指令を、後から出さない");
    send(stick(4, 4));
    check(sent(wanted), "終わったら、その時の新しい値を送る");

    fake::twai_transmit_result = ESP_ERR_INVALID_ARG;
    can.send(stick(5, 5));
    fake::twai_transmit_result = ESP_OK;
    check(sent(wanted) && status(can) == status_text("active", 0, 3, 0),
          "ドライバに断られたら、数える");
}

void test_power_yields() {
    Bench bench;
    CanBus& can = bench.can;
    const Power power{protocol::kCockpitBatteryId, 11100, 250, true, 1};
    fake::twai_node.tx_errors = 95;
    fake::twai_node.rx_errors = 127;  // 受信の誤りでは、止めない
    can.send(power);
    fake::twai_finish();
    check(sent({frame_of(power)}), "送信の誤りが95までなら、電圧と電流も送る");
    fake::twai_node.tx_errors = 96;
    can.send(power);
    can.send(stick(1, 1));
    fake::twai_finish();
    check(sent({frame_of(power), frame_of(stick(1, 1))}) &&
              status(can) == status_text("warning", 0, 0, 0),
          "96からは、操舵の指令だけを送る");
    fake::twai_node.tx_errors = 200;
    can.send(power);
    can.send(stick(2, 2));
    fake::twai_finish();
    check(fake::twai_sent.size() == 3 && fake::twai_sent.back() == frame_of(stick(2, 2)) &&
              status(can) == status_text("passive", 0, 0, 0),
          "誤りがさらに増えても、操舵の指令は送り続ける");
    fake::twai_node.tx_errors = 0;
    fake::twai_info_result = ESP_ERR_INVALID_ARG;
    can.send(power);
    fake::twai_info_result = ESP_OK;
    check(fake::twai_sent.size() == 3, "誤りの数が分からなければ、電圧と電流は送らない");
}

void test_bus_off() {
    Bench bench;
    CanBus& can = bench.can;
    core::TimeUs now = kLong;
    protocol::Sequence sequence = 0;
    const auto run = [&](core::TimeUs duration) {
        for (const core::TimeUs end = now + duration; now < end;) {
            now += kPeriod;
            can.recover_if_stuck(now);
            can.send(stick(1, ++sequence));
        }
    };
    const auto run_well = [&](int times) {
        for (int i = 0; i < times; ++i) {
            run(kPeriod);
            fake::twai_finish();
        }
    };
    run_well(50);
    check(fake::twai_sent.size() == 50 && status(can) == status_text("active", 0, 0, 0),
          "正常なら、始め直さずに送り続ける");

    run(kPeriod);  // 送っている途中で、切り離される
    fake::twai_bus_off();
    fake::twai_sent.clear();
    run(90'000);
    check(!fake::twai_node.recovering && status(can) == status_text("bus_off", 0, 9, 0),
          "バスオフになっても、100 msは待つ");
    run(kPeriod);
    check(fake::twai_node.recovering && status(can) == status_text("bus_off", 0, 10, 1),
          "100 ms続いたら、復帰を始める");
    run(290'000);
    const bool before = status(can) == status_text("bus_off", 0, 39, 3);
    run(kPeriod);
    check(before && status(can) == status_text("bus_off", 0, 40, 4) && fake::twai_sent.empty(),
          "バスが空かなければ、100 msごとに繰り返す");

    fake::twai_bus_idle();
    check(fake::twai_sent.empty(), "戻ったときに、古い指令を出さない");
    run_well(20);
    check(fake::twai_sent.size() == 20 &&
              fake::twai_sent.front() == frame_of(stick(1, sequence - 19)) &&
              status(can) == status_text("active", 0, 40, 4),
          "戻ったら、次の周期から新しい指令を送る");
}

void test_stuck() {
    Bench bench;
    CanBus& can = bench.can;
    can.recover_if_stuck(1'000'000);
    can.send(stick(1, 1));  // 終わりの知らせが来ない
    for (int ms = 10; ms <= 90; ms += 10) can.recover_if_stuck(1'000'000 + ms * 1000);
    can.send(stick(2, 2));
    const bool waited = sent({frame_of(stick(1, 1))});
    (void)arrive(stick(7, 7));
    check(waited && can.take<Stick>().has_value(), "送信が詰まっても、受信は続く");
    can.recover_if_stuck(1'100'000);
    // ドライバは、途中だった1本を送り直す。古い指令が出るのは、この1つだけ（firmware_design §5.3）。
    check(sent({frame_of(stick(1, 1)), frame_of(stick(1, 1))}) &&
              status(can) == status_text("active", 0, 1, 1),
          "100 ms終わらなければ、始め直す");
    fake::twai_finish();
    can.recover_if_stuck(1'110'000);
    can.send(stick(3, 3));
    fake::twai_finish();
    check(fake::twai_sent.size() == 3 && fake::twai_sent.back() == frame_of(stick(3, 3)),
          "始め直した後は、新しい指令を送る");

    // 詰まった時間は、送れたら数え直す。
    for (int i = 0; i < 4; ++i) {
        const core::TimeUs base = 2'000'000 + i * 100'000;
        can.recover_if_stuck(base);
        can.send(stick(4, 4));
        can.recover_if_stuck(base + 90'000);
        fake::twai_finish();
    }
    check(status(can) == status_text("active", 0, 1, 1), "続けて100 msでなければ、始め直さない");
}

void test_state() {
    Bench bench;
    const auto state = [&](int tx, int rx) {
        fake::twai_node.tx_errors = tx;
        fake::twai_node.rx_errors = rx;
        const std::string text = status(bench.can);
        return text.substr(4, text.find(' ') - 4);
    };
    check(state(95, 95) == "active" && state(96, 0) == "warning" && state(0, 96) == "warning" &&
              state(127, 127) == "warning" && state(128, 0) == "passive" &&
              state(0, 128) == "passive",
          "状態を、送信と受信の誤りの多い方から決める");
    fake::twai_node.state = TWAI_ERROR_WARNING;
    check(state(0, 0) == "active", "ドライバの状態が戻らなくても、数が減れば正常とする");
    fake::twai_bus_off();
    check(state(0, 0) == "bus_off", "バスオフ");
    fake::twai_info_result = ESP_ERR_INVALID_ARG;
    check(state(0, 0) == "failed", "ドライバに聞けなければ、異常とする");
    fake::twai_info_result = ESP_OK;
}

}  // namespace

int main() {
    test_begin();
    test_begin_failed();
    test_receive();
    test_rejected();
    test_send();
    test_power_yields();
    test_bus_off();
    test_stuck();
    test_state();
    return failures == 0 ? 0 : 1;
}
