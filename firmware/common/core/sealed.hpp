// CRC付きの値。破損を、使う前に見つけるために使う。
#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <type_traits>

namespace core {

// CRC-32（多項式0xEDB88320、初期値と最終XORは0xFFFFFFFF）。
inline std::uint32_t crc32(const void* data, std::size_t size) {
    const auto* bytes = static_cast<const unsigned char*>(data);
    std::uint32_t crc = 0xFFFFFFFF;
    for (std::size_t i = 0; i < size; ++i) {
        crc ^= bytes[i];
        for (int bit = 0; bit < 8; ++bit) crc = (crc >> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
    }
    return crc ^ 0xFFFFFFFF;
}

// 再起動で消えないRAMにも置けるように、コンストラクタを持たせない。
// 全体が0のとき、open() は必ず失敗する（kMagicが合わない）。
template <typename T>
struct Sealed {
    // 詰め物のバイトがあると、同じ値でもCRCが変わり得る。
    static_assert(std::has_unique_object_representations_v<T>, "詰め物の無い型にする");
    static constexpr std::uint32_t kMagic = 0x57415341;

    std::uint32_t magic;
    std::uint32_t crc;
    T value;

    void seal(const T& new_value) {
        magic = 0;  // 書いている途中で止まったら、無効なまま残る
        std::atomic_signal_fence(std::memory_order_seq_cst);
        value = new_value;
        crc = crc32(&value, sizeof(value));
        std::atomic_signal_fence(std::memory_order_seq_cst);
        magic = kMagic;
    }

    // 先に写してから検査する。検査した値と使う値を同じにするため。
    [[nodiscard]] bool open(T& out) const {
        std::memcpy(&out, &value, sizeof(out));
        return magic == kMagic && crc == crc32(&out, sizeof(out));
    }
};

}  // namespace core
