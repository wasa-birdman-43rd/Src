// 記録をmicroSDに書くタスク。
//
// /sd/WASA/ に、決まった大きさのファイルを先に確保してから書く。書いている間はFATを変えないので、
// 途中で電源が切れても、書けたページは読める。空きが無くなったら、番号の小さいファイルを消す。
// 1ページも書けない、起動を繰り返す、フォルダを読めない、のどれかなら、前の記録を消さない。
// 失敗したら電源を切って入れ直し、何度でもやり直す。計測は止めない。
#pragma once

#include <cstdint>

#include "drivers/log_sink.hpp"

namespace measurement {

enum class SdState { kStarting, kNoCard, kRecording, kError };

struct SdStatus {
    SdState state;
    std::uint32_t segment;
    std::uint32_t pages;         // 起動してから書けたページの数
    std::uint32_t write_max_us;  // 1回の書込みにかかった時間の最大
    std::uint32_t errors;
    core::TimeUs written_at;  // 最後に書けた時刻。kRecordingでも、古ければ書込みが止まっている
};

// sinkは、消えない場所に置く。bootは、ファイルごとに書く。
void sd_log_start(LogSink& sink, const logfmt::Boot& boot);
SdStatus sd_log_status();

}  // namespace measurement
