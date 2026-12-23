#!/usr/bin/env python3
"""共通ヘッダをPC上で検査する。C++20以降に対応したg++（またはCXXで指定したコンパイラ）が必要。

使い方: python3 tests/host/run.py
"""

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
COMMON = HERE.parents[1] / "firmware" / "common"
CXX = os.environ.get("CXX", "g++")
FLAGS = ["-std=gnu++20", "-Wall", "-Wextra", "-Werror"]

# (説明, 基板, 置換前, 置換後, 出るはずのエラー)
BROKEN_PINS = [
    ("CAN_STBとSD_CLKの重複", "COCKPIT", "X(kSdClk, 9)", "X(kSdClk, 7)", "同じGPIO"),
    ("WDIとICS_TXの重複", "TAIL", "X(kIcsTx, 9)", "X(kIcsTx, 15)", "同じGPIO"),
    ("PSRAMのGPIO36", "COCKPIT", "X(kTrimUp, 11)", "X(kTrimUp, 36)", "フラッシュ・PSRAM・ストラップ"),
    ("ストラップのGPIO45", "TAIL", "X(kIcsRx, 38)", "X(kIcsRx, 45)", "フラッシュ・PSRAM・ストラップ"),
]


def compile_cpp(source, common, defines, output=None):
    target = ["-o", str(output)] if output else ["-fsyntax-only"]
    command = [CXX, *FLAGS, f"-I{HERE / 'fake'}", f"-I{common}", *defines, str(source), *target]
    return subprocess.run(command, capture_output=True, text=True, encoding="utf-8")


def main():
    failed = False

    def report(ok, what, detail=""):
        nonlocal failed
        print(f"{'ok  ' if ok else 'FAIL'} {what}", flush=True)
        if not ok:
            failed = True
            print(detail)

    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        source = HERE / "test_safe_state.cpp"

        for board in ("COCKPIT", "TAIL"):
            print(f"== {board}", flush=True)
            program = work / board.lower()
            result = compile_cpp(source, COMMON, [f"-DBOARD_{board}"], program)
            report(result.returncode == 0, "コンパイル", result.stderr)
            if result.returncode == 0:
                failed |= subprocess.run([str(program)]).returncode != 0

        print("== 誤ったGPIO割当でビルドが止まるか", flush=True)
        for index, (what, board, old, new, message) in enumerate(BROKEN_PINS):
            common = work / f"broken{index}"
            shutil.copytree(COMMON, common)
            pins = common / "board" / "pins.hpp"
            text = pins.read_text(encoding="utf-8")
            if text.count(old) != 1:
                report(False, what, f"pins.hppに {old} が見つからない。このテストを直す。")
                continue
            pins.write_text(text.replace(old, new), encoding="utf-8")
            result = compile_cpp(source, common, [f"-DBOARD_{board}"])
            report(result.returncode != 0 and message in result.stderr, what, result.stderr)

        for what, defines in (
            ("基板の指定なし", []),
            ("両基板を同時に指定", ["-DBOARD_COCKPIT", "-DBOARD_TAIL"]),
        ):
            result = compile_cpp(source, COMMON, defines)
            report(result.returncode != 0 and "どちらか1つ" in result.stderr, what, result.stderr)

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
