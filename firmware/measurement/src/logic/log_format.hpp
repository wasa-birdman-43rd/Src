// microSDに書く記録の形式。読み出しは tools/measurement_log.py。
//
// 512バイトのページを並べる。1ページの中に、種類と長さの違うレコードを詰める。数はすべて
// リトルエンディアン。センサーの値は換算前のまま残し、後から校正し直せるようにする。
// 形式は提案で、変わることがある。変えたら kVersion を増やし、読み出しの道具も直す。
#pragma once

#include <cstddef>
#include <cstdint>
#include <span>

#include "core/types.hpp"

namespace logfmt {

inline constexpr std::uint32_t kMagic = 0x474C4D57;  // "WMLG"
inline constexpr std::uint16_t kVersion = 2;         // 1には、CANの2種類が無い
inline constexpr std::size_t kPageSize = 512;

enum class Type : std::uint8_t {
    kBoot = 1,          // Boot。ファイルごとに1回
    kImu = 2,           // ImuFrame の並び。時刻は読み出した時刻
    kDiffPressure = 3,  // DiffPressure
    kPressure = 4,      // Pressure
    kAltitude = 5,      // Altitude
    kPulses = 6,        // u8 回路の番号（0＝プロペラ、1＝風車）、続けて立上りの時刻u32の並び。
                        // 時刻の単位は 1/Boot::capture_hz 秒。レコードの時刻は最後の立上り
    kPower = 7,         // Power
    kHealth = 8,        // Health。1秒ごと
    kCan = 9,           // CanFrame。dataは届いた長さ（0〜8）だけを書く。時刻は受け終えた時刻
    kCanCount = 10,     // CanCount。1秒ごと
};

struct Boot {
    std::uint32_t capture_hz;
    std::uint32_t reset_reason;  // esp_reset_reason()
    char version[32];
};

// BMI323のFIFOの1組。並びと単位はデータシート5.7.1。
struct ImuFrame {
    std::int16_t acc[3];
    std::int16_t gyr[3];
    std::uint16_t sensor_time;  // 1カウント 39.0625 µs
};

struct DiffPressure {
    std::int16_t pressure;     // scaleで割ると [Pa]
    std::int16_t temperature;  // 200で割ると [℃]
    std::int16_t scale;
};

struct Pressure {
    std::uint32_t pressure;    // 64で割ると [Pa]
    std::int32_t temperature;  // 65536で割ると [℃]
};

struct Altitude {
    std::uint16_t cm;
};

struct Power {
    struct Channel {
        std::int16_t shunt;  // 1カウント 2.5 µV
        std::uint16_t bus;   // 1カウント 1.25 mV
    };
    Channel channel[3];   // 0x41 電池、0x45 +5V_SENS、0x4F VDD
    std::uint16_t valid;  // ビット0〜2。読めなかったものは0
};

struct SensorHealth {
    std::uint32_t samples;
    std::uint16_t errors;
    std::uint16_t restarts;
};

struct Health {
    SensorHealth imu, diff_pressure, pressure;
    std::uint32_t imu_lost;  // FIFOがあふれるなどして抜けた組の数。やり直しの間の分は含まない
    std::uint32_t altitude_samples;
    std::uint32_t pulses_dropped;
    std::uint32_t write_max_us;  // 1回の書込みにかかった時間の最大
    std::uint32_t write_errors;
    std::uint32_t free_heap;
};

struct CanFrame {
    std::uint16_t id;
    std::uint8_t data[8];  // 並びの正本は protocol/can_messages.hpp
};

// 起動してからの数
struct CanCount {
    std::uint32_t received;  // 受けた本数。捨てた分も含む
    std::uint32_t lost;      // 記録の置き場へ渡す前に捨てた本数
};

static_assert(sizeof(Boot) == 40 && sizeof(ImuFrame) == 14 && sizeof(DiffPressure) == 6 &&
              sizeof(Pressure) == 8 && sizeof(Altitude) == 2 && sizeof(Power) == 14 &&
              sizeof(Health) == 48 && sizeof(CanFrame) == 10 && sizeof(CanCount) == 8);

struct PageHeader {
    std::uint32_t magic;
    std::uint16_t version;
    std::uint16_t used;     // dataのうち使った長さ
    std::uint32_t boot_id;  // 起動ごとの乱数
    std::uint32_t segment;  // ファイルの番号。前に消したファイルの残りと見分ける
    std::uint32_t page;     // 起動してからの連番
    std::uint32_t dropped;  // 起動してから、置き場が無くて捨てたレコードの数
    core::TimeUs time_us;   // このページの時刻の基準
};

struct Page {
    PageHeader header;
    std::uint8_t data[kPageSize - sizeof(PageHeader) - sizeof(std::uint32_t)];
    std::uint32_t crc;  // 先頭からここまでのCRC-32
};
static_assert(sizeof(PageHeader) == 32 && sizeof(Page) == kPageSize);

// レコードの頭。種類u8、長さu8、ページの基準からの時刻i32 [µs]。
inline constexpr std::size_t kRecordHeader = 6;
inline constexpr std::size_t kMaxPayload = 255;

// 記録の受け口。センサーの処理は、これだけを知っていればよい。
class Sink {
  public:
    // 例外（R7）：満杯で捨てた数は受け口が数えるので、呼ぶ側は結果を見なくてよい。
    virtual bool put(Type type, core::TimeUs at, std::span<const std::uint8_t> payload) = 0;

    template <typename T>
    bool put(Type type, core::TimeUs at, const T& value) {
        return put(type, at, {reinterpret_cast<const std::uint8_t*>(&value), sizeof(value)});
    }

  protected:
    ~Sink() = default;
};

}  // namespace logfmt
