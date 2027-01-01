// GPIO割当。Cockpit・Tail共通のヘッダで、基板ごとに切り替える。
//
// 正本はDocsの仕様書。変更するときはDocsと同時に直す。
//   Cockpit: specifications/cockpit_control_board_spec.md §4（確定）
//   Tail:    specifications/tail_control_board_spec.md §4
//            （Hard feature/Tail 3488f5b のU201のネットと照合、2026-12-22）
//
// 表に1行足すと定数（board::pin::kXxx）ができ、重複と使用禁止ピンの検査対象にも入る。
#pragma once

// clang-format off
#define BOARD_PINS_COMMON(X)                                                    \
    X(kBoot, 0)       /* SW201 */                                               \
    X(kCanTx, 4)      /* TCAN3413 TXD */                                        \
    X(kCanRx, 5)      /* TCAN3413 RXD */                                        \
    X(kCanStb, 7)     /* HIGH=スタンバイ、LOW=通常 */                           \
    X(kWdi, 15)       /* TPS3823 WDI。起動・書込み中はHi-Z */                   \
    X(kI2cScl, 16)    /* INA226 */                                              \
    X(kI2cSda, 17)    /* INA226 */                                              \
    X(kUsbDm, 19)                                                               \
    X(kUsbDp, 20)                                                               \
    X(kPowerMuxSt, 21) /* TPS2116 ST */                                         \
    X(kLedError, 41)  /* 赤、HIGHで点灯 */                                      \
    X(kLedStat, 42)   /* 緑、HIGHで点灯 */                                      \
    X(kUart0Tx, 43)   /* 外部コネクタなし */                                    \
    X(kUart0Rx, 44)   /* 外部コネクタなし */

#if defined(BOARD_COCKPIT) && !defined(BOARD_TAIL)
#define BOARD_PINS_SPECIFIC(X)                                                  \
    X(kLedTailOk, 6)  /* 緑、HIGHで点灯。Tailとの通信を示す */                  \
    X(kSdD3, 8)       /* SDMMC 1ビットでは入力・プルなし */                     \
    X(kSdClk, 9)                                                                \
    X(kSdCmd, 10)                                                               \
    X(kTrimUp, 11)    /* 押下でLOW */                                           \
    X(kTrimDown, 12)  /* 押下でLOW */                                           \
    X(kSdD0, 13)                                                                \
    X(kSdPowerEn, 14) /* HIGHで給電 */                                          \
    X(kAdcMiso, 38)                                                             \
    X(kAdcSclk, 39)                                                             \
    X(kAdcMosi, 40)                                                             \
    X(kAdcCsN, 47)                                                              \
    X(kSdCdN, 48)     /* カード挿入でLOW */
#elif defined(BOARD_TAIL) && !defined(BOARD_COCKPIT)
#define BOARD_PINS_SPECIFIC(X)                                                  \
    X(kIcsTx, 9)                                                                \
    X(kIcsEn, 11)     /* HIGH=送信、LOW=受信。待機時はLOW */                    \
    X(kIcsRx, 38)
#else
#error "BOARD_COCKPIT か BOARD_TAIL のどちらか1つを定義してください（platformio.ini）"
#endif
// clang-format on

namespace board {

namespace pin {
#define X(name, gpio) inline constexpr int name = gpio;
BOARD_PINS_COMMON(X)
BOARD_PINS_SPECIFIC(X)
#undef X
}  // namespace pin

namespace detail {

#define X(name, gpio) gpio,
inline constexpr int kAssignedPins[] = {BOARD_PINS_COMMON(X) BOARD_PINS_SPECIFIC(X)};
#undef X

// ESP32-S3-WROOM-1-N16R8で外部回路に使えるGPIOか。
constexpr bool is_usable(int gpio) {
    if (gpio < 0 || gpio > 48) return false;
    if (gpio >= 22 && gpio <= 37) return false;  // 22〜25は存在しない、26〜37はフラッシュ・PSRAM
    if (gpio == 3 || gpio == 45 || gpio == 46) return false;  // ストラップ
    return true;
}

constexpr bool all_usable() {
    for (int gpio : kAssignedPins) {
        if (!is_usable(gpio)) return false;
    }
    return true;
}

constexpr bool no_duplicates() {
    constexpr int n = sizeof(kAssignedPins) / sizeof(kAssignedPins[0]);
    for (int i = 0; i < n; ++i) {
        for (int j = i + 1; j < n; ++j) {
            if (kAssignedPins[i] == kAssignedPins[j]) return false;
        }
    }
    return true;
}

static_assert(all_usable(), "フラッシュ・PSRAM・ストラップのGPIOが割り当てられています");
static_assert(no_duplicates(), "同じGPIOが2つの機能に割り当てられています");

}  // namespace detail
}  // namespace board

#undef BOARD_PINS_COMMON
#undef BOARD_PINS_SPECIFIC
