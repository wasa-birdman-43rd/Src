// 記録をページに詰めて、書込みを待つ間ためておく。満杯なら新しいものを捨てて数える。
//
// 鍵は持たない。呼ぶ側が排他する。front() で受け取ったページは、pop() するまで変わらないので、
// 書込みの間は鍵を離してよい。
#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstring>

#include "core/sealed.hpp"
#include "logic/log_format.hpp"

namespace logfmt {

template <std::size_t N>
class PageBuffer final : public Sink {
  public:
    using Sink::put;

    void begin(std::uint32_t boot_id) { boot_id_ = boot_id; }

    bool put(Type type, core::TimeUs at, std::span<const std::uint8_t> payload) override {
        if (payload.size() > kMaxPayload) return drop();
        if (open_ && used() + kRecordHeader + payload.size() > sizeof(Page::data)) close();
        if (!open_ && !open(at)) return drop();

        Page& page = pages_[write_];
        const auto delta = static_cast<std::int32_t>(at - page.header.time_us);
        std::uint8_t* out = page.data + page.header.used;
        out[0] = static_cast<std::uint8_t>(type);
        out[1] = static_cast<std::uint8_t>(payload.size());
        std::memcpy(out + 2, &delta, sizeof(delta));
        if (!payload.empty()) std::memcpy(out + kRecordHeader, payload.data(), payload.size());
        page.header.used += static_cast<std::uint16_t>(kRecordHeader + payload.size());
        return true;
    }

    // 詰めている途中のページも、書ける状態にする。
    void flush() {
        if (open_) close();
    }

    std::size_t ready() const { return ready_; }
    std::uint32_t dropped() const { return dropped_; }

    // 書けるページのうち、続いて並んでいる分
    std::span<Page> front() { return {&pages_[read_], std::min(ready_, N - read_)}; }

    void pop(std::size_t count) {
        read_ = (read_ + count) % N;
        ready_ -= count;
    }

  private:
    std::uint16_t used() const { return pages_[write_].header.used; }

    bool drop() {
        ++dropped_;
        return false;
    }

    bool open(core::TimeUs at) {
        if (ready_ == N) return false;
        pages_[write_] = {};
        pages_[write_].header = {.magic = kMagic,
                                 .version = kVersion,
                                 .used = 0,
                                 .boot_id = boot_id_,
                                 .segment = 0,
                                 .page = next_page_++,
                                 .dropped = dropped_,
                                 .time_us = at};
        open_ = true;
        return true;
    }

    void close() {
        open_ = false;
        write_ = (write_ + 1) % N;
        ++ready_;
    }

    std::array<Page, N> pages_;
    std::uint32_t boot_id_ = 0;
    std::uint32_t next_page_ = 0;
    std::uint32_t dropped_ = 0;
    std::size_t write_ = 0;
    std::size_t read_ = 0;
    std::size_t ready_ = 0;
    bool open_ = false;
};

// 書く直前に、ファイルの番号とCRCを入れる。
inline void seal(Page& page, std::uint32_t segment) {
    page.header.segment = segment;
    page.crc = core::crc32(&page, offsetof(Page, crc));
}

}  // namespace logfmt
