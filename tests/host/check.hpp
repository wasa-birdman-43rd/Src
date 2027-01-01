// 試験の結果を数えて表示する。
#pragma once

#include <cstdio>

inline int failures = 0;

inline void check(bool ok, const char* what) {
    std::printf("%s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok) ++failures;
}
