// 試験の結果を数えて表示する。RAM上の値を壊す道具も置く。
#pragma once

#include <cstddef>
#include <cstdio>
#include <cstring>

inline int failures = 0;

inline void check(bool ok, const char* what) {
    std::printf("%s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok) ++failures;
}

// objectの中にある値を探して、1ビット変える。bitは、値の先頭から数える。
template <typename Object, typename Value>
bool corrupt(Object& object, const Value& value, int bit = 0) {
    auto* bytes = reinterpret_cast<unsigned char*>(&object);
    for (std::size_t i = 0; i + sizeof(value) <= sizeof(object); ++i) {
        if (std::memcmp(bytes + i, &value, sizeof(value)) != 0) continue;
        bytes[i + bit / 8] ^= static_cast<unsigned char>(1 << (bit % 8));
        return true;
    }
    return false;
}
