// USBの要求と応答の1行の試験。PC側（tools/board_usb.py）の試験と、同じ文字列を使う。
#include <string>

#include "check.hpp"
#include "protocol/usb_line.hpp"

namespace {

// 行を1文字ずつ渡し、受け付けた要求を "番号:コマンド" の形で返す。
std::string receive(usb::LineReader& reader, const std::string& text) {
    std::string accepted;
    for (const char c : text) {
        const auto line = reader.push(c);
        if (!line) continue;
        if (const auto request = usb::parse_request(*line)) {
            accepted += std::to_string(request->number) + ":" + std::string(request->command) + ";";
        }
    }
    return accepted;
}

// 正しいCRCを付ける。
std::string with_crc(const std::string& body) {
    char crc[6];
    std::snprintf(crc, sizeof(crc), "*%04X", usb::crc16(body));
    return "$" + body + crc + "\n";
}

void test_request() {
    usb::LineReader reader;
    check(usb::crc16("123456789") == 0x29B1, "CRCの計算が、公開されている検査値と合う");
    check(receive(reader, "$1 hello*E648\n") == "1:hello;", "要求を受け付ける");
    check(receive(reader, "$1 hello*e648\n") == "1:hello;", "CRCは小文字でもよい");
    check(receive(reader, "I (99) tail: settings=ok\n\n$2 status*1BB8\n") == "2:status;",
          "ログと空の行を読み飛ばす");
    check(receive(reader, with_crc("4294967295 get x=-1")) == "4294967295:get;",
          "番号は32ビットまで");
}

void test_arguments() {
    const usb::Request request{1, "jog", "axis=rudder to=-7550 too=1 bad=1x empty= big=2147483648"};
    check(request.text("axis") == "rudder" && request.text("bad") == "1x", "引数を読む");
    check(request.number_of("to") == -7550 && request.number_of("too") == 1, "整数の引数を読む");
    bool absent = true;
    for (const char* key : {"ax", "axis=rudder", "empty", "none", ""}) {
        absent &= request.text(key).empty();
    }
    for (const char* key : {"axis", "bad", "empty", "big", "none"}) {
        absent &= !request.number_of(key);
    }
    check(absent, "無い引数と、整数でない引数を見分ける");
    check(usb::Request{1, "hello", ""}.text("axis").empty(), "引数が無くてもよい");

    check(usb::axis_of({1, "jog", "axis=rudder"}) == core::kRudder &&
              usb::axis_of({1, "jog", "axis=elevator"}) == core::kElevator &&
              !usb::axis_of({1, "jog", "axis=yaw"}) && !usb::axis_of({1, "jog", ""}),
          "軸の名前を番号にする");

    usb::LineReader reader;
    std::string body;
    for (const char c : with_crc("7 jog axis=rudder  to=5 ")) {
        const auto line = reader.push(c);
        const auto parsed = line ? usb::parse_request(*line) : std::nullopt;
        if (parsed) body = std::string(parsed->command) + "|" + std::string(parsed->arguments);
    }
    check(body == "jog|axis=rudder  to=5 ", "コマンドと引数を分ける");
}

void test_rejected() {
    usb::LineReader reader;
    const std::string good = "$1 hello*E648";
    bool rejected = true;
    for (std::size_t i = 0; i < good.size(); ++i) {
        for (int bit = 0; bit < 7; ++bit) {
            std::string bad = good;
            bad[i] = static_cast<char>(bad[i] ^ (1 << bit));
            // 大文字と小文字の違いだけなら、CRCは同じ値になる。
            if (i > good.size() - 5 && bit == 5 && good[i] >= 'A') continue;
            rejected &= receive(reader, bad + "\n").empty();
        }
        rejected &= receive(reader, good.substr(0, i) + "\n").empty();
        rejected &= receive(reader, good.substr(i + 1) + "\n").empty();
    }
    check(rejected, "1ビットの誤りと、途中で切れた行を捨てる");

    bool malformed = true;
    for (const char* body :
         {"", "1", "hello", "-1 hello", "4294967296 hello", " 1 hello", "1xhello"}) {
        malformed &= receive(reader, with_crc(body)).empty();
    }
    check(malformed, "番号かコマンドが無い行を捨てる");
}

void test_length() {
    usb::LineReader reader;
    const std::string longest = with_crc("1 " + std::string(usb::kMaxLine - 8, 'a'));
    const std::string too_long = with_crc("1 " + std::string(usb::kMaxLine - 7, 'a'));
    check(longest.size() == usb::kMaxLine + 1 && !receive(reader, longest).empty(),
          "上限の長さの行を受け付ける");
    check(receive(reader, too_long).empty(), "上限を1文字でも超えた行を捨てる");
    check(receive(reader, std::string(100'000, '$') + "\n$1 hello*E648\n") == "1:hello;",
          "長すぎる行の後も、次の要求を受け付ける");
}

void test_reply() {
    usb::Reply reply(1);
    reply.add("board", "tail");
    reply.add("uptime_ms", 1234);
    reply.add("trim", -5);
    check(reply.finish() == "$1 ok board=tail uptime_ms=1234 trim=-5*FC7E\n", "応答を組み立てる");

    usb::Reply failed(36);
    failed.add("value", 1);
    failed.set_result("err code=unknown_command");
    check(failed.finish() == "$36 err code=unknown_command*00EE\n", "失敗の応答を組み立てる");

    const std::string value(usb::kMaxLine - 13, 'a');  // "$1 ok"、" k="、CRCの13文字を引く
    usb::Reply longest(1);
    longest.add("k", value);
    check(longest.finish().size() == usb::kMaxLine + 1, "上限の長さの応答を送れる");
    usb::Reply too_long(1);
    too_long.add("k", value + "a");
    check(usb::Reply(too_long).finish() == "$1 err code=too_long*22C8\n",
          "上限を1文字でも超えた応答は、失敗にする");
    too_long.add("x", 1);
    check(too_long.finish() == "$1 err code=too_long*22C8\n",
          "入り切らない項目の後に短い項目を足しても、失敗のままにする");
}

}  // namespace

int main() {
    test_request();
    test_arguments();
    test_rejected();
    test_length();
    test_reply();
    return failures != 0;
}
