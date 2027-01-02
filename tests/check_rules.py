#!/usr/bin/env python3
"""コーディング規則（AGENTS.md）のうち、機械で分かるものを検査する。

使い方:
    pip install clang-tidy==20.1.0
    python3 tests/check_rules.py

調べるのは、ハードウェアに依存しない処理だけ（各基板の logic と、共通の core、power、protocol、settings）。
ESP-IDFを使う部分はPC上でコンパイルできないので、レビューで見る。g++、nm、clang-tidyが必要。
"""

import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIRMWARE = ROOT / "firmware"
CXX = os.environ.get("CXX", "g++")
WARNINGS = ["-Wall", "-Wextra", "-Wshadow", "-Wswitch-enum", "-Wdouble-promotion", "-Wold-style-cast"]
# 実機と同じく、例外と実行時の型情報を使わない。
LANGUAGE = ["-std=gnu++20", "-fno-exceptions", "-fno-rtti"]
HEAP = re.compile(r"\bU (_Zn[wa]\w+|malloc|calloc|realloc)\b")  # メモリを確保する関数の呼出し

# 検査が働いていることを、違反を書いたコードで確かめる。(規則, コード, 出るはずの言葉)
VIOLATIONS = [
    ("R1 再帰", "int f(int n) { return n > 0 ? f(n - 1) : 0; }", "misc-no-recursion"),
    ("R1 goto", "int f(int n) { again: if (--n > 0) goto again; return n; }", "avoid-goto"),
    ("R1 例外", "void f() { throw 1; }", "exception"),
    ("R3 new", "int* f() { return new int(1); }", "メモリを確保"),
    ("R3 vector", "#include <vector>\nint f(int n) { return std::vector<int>(n).back(); }", "メモリを確保"),
    ("R4 長い関数", "void g(int);\nvoid f() {\n" + "    g(1);\n" * 61 + "}", "readability-function-size"),
    ("R6 隠れた名前", "int f(int n) { { int n = 1; return n; } }", "shadow"),
    ("R6 初期化", "int g(); int f() { int n; n = g(); return n; }", "init-variables"),
    ("R7 戻り値", '#include "core/sealed.hpp"\nvoid f(core::Sealed<int>& s, int& v) { s.open(v); }', "unused-result"),
    ("R8 マクロ", "#define TWICE(x) ((x) * 2)\nint f(int n) { return TWICE(n); }", "macro-usage"),
    ("R11 double", "float f(float x) { return x * 0.1; }", "double-promotion"),
    ("状態の書き忘れ", "enum class E { kA, kB }; int f(E e) { switch (e) { case E::kA: return 1; default: return 0; } }", "switch-enum"),
]

# テンプレートは、使う型を決めないと、検査の一部（再帰、メモリの確保、戻り値など）が働かない。
TEMPLATES = """
struct AnyLines {
    void begin(); void wait(); void set_scl(bool); void set_sda(bool); bool scl() const; bool sda() const;
};
template class power::Monitor<AnyLines>;
"""


def check(source, board, work):
    """違反の説明を返す。無ければ空の文字列。"""
    target = work / f"{board}_{source.stem}.o"
    include = [f"-I{FIRMWARE / 'common'}", f"-I{FIRMWARE / board / 'src'}"]
    commands = [
        [CXX, *LANGUAGE, *WARNINGS, "-Werror", "-Os", *include, "-c", str(source), "-o", str(target)],
        ["clang-tidy", "--quiet", f"--config-file={ROOT / '.clang-tidy'}", str(source), "--", *LANGUAGE, *include],
    ]
    found = ""
    for command in commands:
        result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8")
        if result.returncode != 0:
            found += result.stdout + result.stderr
    if target.exists():
        symbols = subprocess.run(["nm", str(target)], capture_output=True, text=True, check=True).stdout
        if calls := sorted(set(HEAP.findall(symbols))):
            found += f"{source}: メモリを確保している（{', '.join(calls)}）\n"
    return found


def headers_of(board, work):
    """使う側のcppが無いヘッダも調べるため、全部を読み込むcppを作る。"""
    roots = {FIRMWARE / "common": ["core", "power", "protocol", "settings"], FIRMWARE / board / "src": ["logic"]}
    paths = [path.relative_to(root).as_posix() for root, folders in roots.items()
             for folder in folders for path in sorted((root / folder).glob("*.hpp"))]
    source = work / f"headers_{board}.cpp"
    source.write_text("".join(f'#include "{path}"\n' for path in paths) + TEMPLATES, encoding="utf-8")
    return source


def main():
    failed = False
    with tempfile.TemporaryDirectory() as directory, ThreadPoolExecutor() as pool:
        work = Path(directory)
        sources = []
        for board in ("cockpit", "tail", "measurement"):
            for path in sorted((FIRMWARE / board / "src" / "logic").glob("*.cpp")):
                sources.append((path.relative_to(ROOT).as_posix(), path, board))
            sources.append((f"firmware/{board} と common のヘッダ", headers_of(board, work), board))

        print("== 規則の検査", flush=True)
        for name, job in [(name, pool.submit(check, path, board, work)) for name, path, board in sources]:
            found = job.result()
            print(f"{'FAIL' if found else 'ok  '} {name}\n{found}", end="", flush=True)
            failed |= bool(found)

        print("== 違反を見つけられるか", flush=True)
        jobs = []
        for index, (rule, code, word) in enumerate(VIOLATIONS):
            path = work / f"violation{index}.cpp"
            path.write_text(code + "\n", encoding="utf-8")
            jobs.append((rule, word, pool.submit(check, path, "cockpit", work)))
        for rule, word, job in jobs:
            ok = word in job.result()
            print(f"{'ok  ' if ok else 'FAIL'} {rule}", flush=True)
            failed |= not ok
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
