// USBの要求と応答の1行。形式の正本は、Docsの maintenance_tool.md §11。
//
// ログと同じUSBを通るので、先頭の $ とCRCで見分ける。ESP-IDFに依存しない。
//   要求: $<番号> <コマンド>*<CRC16>
//   応答: $<番号> ok キー=値 ...*<CRC16>   失敗なら $<番号> err code=<種類>*<CRC16>
#pragma once

#include <algorithm>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <optional>
#include <string_view>

#include "core/types.hpp"

namespace usb {

inline constexpr int kVersion = 1;             // 形式かコマンドの意味を変えたら増やす
inline constexpr std::size_t kMaxLine = 1024;  // 1行の長さ。改行を除く

// CRC-16/CCITT-FALSE（多項式0x1021、初期値0xFFFF）。$ と * の間に対して計算する。
inline std::uint16_t crc16(std::string_view text) {
    std::uint16_t crc = 0xFFFF;
    for (const char c : text) {
        crc ^= static_cast<std::uint16_t>(static_cast<unsigned char>(c) << 8);
        for (int bit = 0; bit < 8; ++bit) {
            crc = static_cast<std::uint16_t>((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0));
        }
    }
    return crc;
}

// 1文字ずつ受けて、1行にまとめる。
class LineReader {
  public:
    // 改行が来たら、それまでの1行を返す。次に呼ぶまで使える。長すぎる行は空にして返す。
    [[nodiscard]] std::optional<std::string_view> push(char c) {
        if (c != '\n') {
            if (size_ <= kMaxLine) buffer_[size_++] = c;
            return std::nullopt;
        }
        const std::string_view line(buffer_, size_ <= kMaxLine ? size_ : 0);
        size_ = 0;
        return line;
    }

  private:
    char buffer_[kMaxLine + 1] = {};
    std::size_t size_ = 0;
};

struct Request {
    std::uint32_t number;        // 応答に同じ番号を付ける
    std::string_view command;    // 元の行を指す
    std::string_view arguments;  // 「キー=値」を空白でつないだもの。元の行を指す

    // キーの値。無ければ空を返す。
    std::string_view text(std::string_view key) const {
        std::string_view rest = arguments;
        while (!rest.empty()) {
            const std::string_view pair = rest.substr(0, rest.find(' '));
            if (pair.size() > key.size() && pair.starts_with(key) && pair[key.size()] == '=') {
                return pair.substr(key.size() + 1);
            }
            rest.remove_prefix(std::min(pair.size() + 1, rest.size()));
        }
        return {};
    }

    // 整数でなければ、nulloptを返す。
    [[nodiscard]] std::optional<int> number_of(std::string_view key) const {
        const std::string_view value = text(key);
        int result = 0;
        const auto read = std::from_chars(value.data(), value.data() + value.size(), result);
        if (read.ec != std::errc{} || read.ptr != value.data() + value.size()) return std::nullopt;
        return result;
    }
};

// 引数の axis=rudder か axis=elevator を、軸の番号にする。ほかなら、nulloptを返す。
[[nodiscard]] inline std::optional<int> axis_of(const Request& request) {
    const std::string_view axis = request.text("axis");
    if (axis == "rudder") return core::kRudder;
    if (axis == "elevator") return core::kElevator;
    return std::nullopt;
}

// 要求でない行（ログなど）と、CRCが合わない行には、nulloptを返す。
[[nodiscard]] inline std::optional<Request> parse_request(std::string_view line) {
    if (line.size() < 6 || line.front() != '$' || line[line.size() - 5] != '*') return std::nullopt;
    const std::string_view body = line.substr(1, line.size() - 6);

    unsigned crc = 0;
    const char* end = line.data() + line.size();
    const auto crc_read = std::from_chars(end - 4, end, crc, 16);
    if (crc_read.ptr != end || crc != crc16(body)) return std::nullopt;

    Request request{};
    const char* body_end = body.data() + body.size();
    const auto number_read = std::from_chars(body.data(), body_end, request.number);
    if (number_read.ec != std::errc{} || number_read.ptr == body_end || *number_read.ptr != ' ') {
        return std::nullopt;
    }
    const std::string_view rest(number_read.ptr + 1, body_end);
    request.command = rest.substr(0, rest.find(' '));
    request.arguments = rest.substr(std::min(request.command.size() + 1, rest.size()));
    return request;
}

// 応答の1行を組み立てる。
class Reply {
  public:
    explicit Reply(std::uint32_t number) : number_(number) { set_result("ok"); }

    // 先頭の文を "ok" か "err code=種類" にする。それまでに足した値は消える。
    void set_result(const char* result) {
        size_ = 0;
        too_long_ = false;
        ok_ = std::string_view(result) == "ok";
        append("$%lu %s", static_cast<unsigned long>(number_), result);
    }

    bool ok() const { return ok_; }

    void add(const char* key, long long value) { append(" %s=%lld", key, value); }
    // 値に、空白と $ と * を含めない。
    void add(const char* key, std::string_view value) {
        append(" %s=%.*s", key, static_cast<int>(value.size()), value.data());
    }

    // CRCと改行を付ける。1行に入り切らなかったときは、途中までを送らず、失敗の応答にする。
    std::string_view finish() {
        if (too_long_) set_result("err code=too_long");
        const unsigned crc = crc16({line_ + 1, size_ - 1});
        size_ += static_cast<std::size_t>(std::snprintf(line_ + size_, 7, "*%04X\n", crc));
        return {line_, size_};
    }

  private:
    static constexpr std::size_t kMaxBody = kMaxLine - 5;  // CRCの分を残す

    template <typename... Args>
    void append(const char* format, Args... args) {
        const std::size_t room = kMaxBody + 1 - size_;
        const int length = std::snprintf(line_ + size_, room, format, args...);
        if (length < 0 || static_cast<std::size_t>(length) >= room) {
            too_long_ = true;
        } else {
            size_ += static_cast<std::size_t>(length);
        }
    }

    std::uint32_t number_;
    char line_[kMaxLine + 2] = {};  // 改行と終端の分を足す
    std::size_t size_ = 0;
    bool too_long_ = false;
    bool ok_ = true;
};

}  // namespace usb
