// USBから届いた要求に答える。コマンドの正本は、Docsの maintenance_tool.md §11.2。
//
// ログと同じ標準入出力を使う。PCが受け取らないときは、ESP-IDFが最大約50 ms待ってから捨てる。
#pragma once

#include <unistd.h>

#include <cstdio>

#include "esp_app_desc.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "protocol/can_messages.hpp"
#include "protocol/usb_line.hpp"
#include "settings/store.hpp"

namespace platform {

class UsbService {
  public:
    explicit UsbService(const settings::Owner& owner) : owner_(owner) {}

    // 操舵より優先度の低いタスクから、短い間隔で呼ぶ。届いていなければすぐ戻る。
    // add_statusは、statusの応答に基板ごとの値を足す。handleは、ほかのコマンドを行い、
    // 応答に結果を書く。
    template <typename AddStatus, typename Handle>
    void poll(AddStatus add_status, Handle handle) {
        char c = 0;
        // 送られ続けても、1行の長さごとに戻る。
        for (std::size_t i = 0; i < usb::kMaxLine && read(STDIN_FILENO, &c, 1) == 1; ++i) {
            const auto line = reader_.push(c);
            const auto request = line ? usb::parse_request(*line) : std::nullopt;
            if (request) answer(*request, add_status, handle);
            if (line && line->starts_with('$') && !request) ++rejected_;
        }
    }

    template <typename AddStatus>
    void poll(AddStatus add_status) {
        poll(add_status, [](const usb::Request&, usb::Reply& reply) {
            reply.set_result("err code=unknown_command");
        });
    }

  private:
    template <typename AddStatus, typename Handle>
    void answer(const usb::Request& request, AddStatus add_status, Handle handle) {
        usb::Reply reply(request.number);
        if (request.command == "hello") {
            add_hello(reply);
        } else if (request.command == "status") {
            reply.add("uptime_ms", esp_timer_get_time() / 1000);
            reply.add("reset_reason", esp_reset_reason());
            reply.add("main_stack_free", uxTaskGetStackHighWaterMark(nullptr));
            reply.add("usb_rejected", rejected_);
            add_status(reply);
        } else {
            handle(request, reply);
        }
        const std::string_view line = reply.finish();
        // 結果は見ない。届かなければ、PCが要求をやり直す。
        write(STDOUT_FILENO, line.data(), line.size());
        fsync(STDOUT_FILENO);  // 長さが64の倍数だと、これが無ければPCに届かないことがある
    }

    void add_hello(usb::Reply& reply) const {
        const auto& m = owner_.mac;
        char mac[13] = {};
        std::snprintf(mac, sizeof(mac), "%02x%02x%02x%02x%02x%02x", m[0], m[1], m[2], m[3], m[4],
                      m[5]);
        reply.add("board", board_name(owner_.board));
        reply.add("mac", mac);
        reply.add("version", esp_app_get_description()->version);
        reply.add("usb_version", usb::kVersion);
        reply.add("settings_version", owner_.version);
        reply.add("protocol_version", protocol::kVersion);
    }

    static const char* board_name(settings::Board board) {
        switch (board) {
            case settings::Board::kCockpit:
                return "cockpit";
            case settings::Board::kTail:
                return "tail";
            case settings::Board::kMeasurement:
                return "measurement";
        }
        return "unknown";
    }

    settings::Owner owner_;
    usb::LineReader reader_;
    std::uint32_t rejected_ = 0;  // 形式かCRCが合わず、捨てた要求の数
};

}  // namespace platform
