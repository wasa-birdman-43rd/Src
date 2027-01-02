#!/usr/bin/env python3
"""共通ヘッダと、ハードウェアに依存しない処理をPC上で検査する。C++20以降に対応したg++（またはCXXで指定したコンパイラ）が必要。

使い方: python3 tests/host/run.py
"""

import os
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
COMMON = HERE.parents[1] / "firmware" / "common"
CXX = os.environ.get("CXX", "g++")
FLAGS = ["-std=gnu++20", "-Wall", "-Wextra", "-Werror"]
# 範囲外の読み書きと未定義動作を、試験の失敗にする。Windowsのg++には無い。
SANITIZE = [] if os.name == "nt" else ["-fsanitize=address,undefined", "-fno-sanitize-recover=all"]

# ハードウェアに依存しない処理の試験。(説明, 試験, 使う基板の処理)
LOGIC_TESTS = [
    ("Tailの操舵の判断", "test_tail_steering.cpp", ["tail"]),
    ("サーボとの通信", "test_ics.cpp", ["tail"]),
    ("整備モード", "test_maintenance.cpp", ["tail"]),
    ("Tailの設定の読み書き", "test_settings_edit.cpp", ["tail"]),
    ("Cockpitの操舵の判断", "test_cockpit_steering.cpp", ["cockpit"]),
    ("操縦桿を読むADC", "test_ads7038.cpp", ["cockpit"]),
    ("Cockpitのトリム", "test_cockpit_trim.cpp", ["cockpit"]),
    ("Cockpitの整備モードと校正", "test_calibration.cpp", ["cockpit"]),
    ("CANのメッセージ", "test_can_messages.cpp", []),
    ("CockpitとTailの結合", "test_link.cpp", ["cockpit", "tail"]),
    ("設定の保存", "test_settings_store.cpp", ["cockpit"]),
    ("USBの要求と応答", "test_usb_line.cpp", []),
    ("電圧と電流の監視", "test_power.cpp", []),
    ("計測基板のセンサーと記録", "test_measurement.cpp", ["measurement"]),
]

# (説明, 基板, 置換前, 置換後, 出るはずのエラー)
BROKEN_PINS = [
    ("CAN_STBとSD_D3の重複", "COCKPIT", "X(kSdD3, 8)", "X(kSdD3, 7)", "同じGPIO"),
    ("WDIとICS_TXの重複", "TAIL", "X(kIcsTx, 9)", "X(kIcsTx, 15)", "同じGPIO"),
    ("PSRAMのGPIO36", "COCKPIT", "X(kTrimUp, 11)", "X(kTrimUp, 36)", "フラッシュ・PSRAM・ストラップ"),
    ("高度計とLoRaの重複", "MEASUREMENT", "X(kLoraRx, 6)", "X(kLoraRx, 44)", "同じGPIO"),
    ("ストラップのGPIO45", "TAIL", "X(kIcsRx, 38)", "X(kIcsRx, 45)", "フラッシュ・PSRAM・ストラップ"),
]


def compile_cpp(source, common, defines, output=None):
    target = ["-o", str(output)] if output else ["-fsyntax-only"]
    command = [CXX, *FLAGS, f"-I{HERE / 'fake'}", f"-I{common}", *defines, str(source), *target]
    return subprocess.run(command, capture_output=True, text=True, encoding="utf-8")


def run_logic_test(work, name, boards):
    """コンパイルして動かし、(成否, 表示する文) を返す。"""
    sources = [HERE / name]
    for board in boards:
        sources += sorted((COMMON.parent / board / "src" / "logic").glob("*.cpp"))
    program = work / Path(name).stem
    command = [CXX, *FLAGS, *SANITIZE, "-O1", f"-I{COMMON}"]
    if boards:
        command.append(f"-I{COMMON.parent / boards[0] / 'src'}")
    command += [*map(str, sources), "-o", str(program)]
    for step in (command, [str(program)]):
        result = subprocess.run(step, capture_output=True, text=True, encoding="utf-8")
        if result.returncode != 0:
            return False, f"{result.stdout}{result.stderr}FAIL {name}\n"
    return True, result.stdout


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
        listener = HERE / "test_can_listener.cpp"
        measurement = f"-I{COMMON.parent / 'measurement' / 'src'}"

        for what, test, board, *options in (
            ("COCKPIT", source, "COCKPIT"),
            ("TAIL", source, "TAIL"),
            ("MEASUREMENT", source, "MEASUREMENT"),
            ("計測基板のCANの受信", listener, "MEASUREMENT", measurement),
        ):
            print(f"== {what}", flush=True)
            program = work / f"{test.stem}_{board.lower()}"
            result = compile_cpp(test, COMMON, [f"-DBOARD_{board}", *options], program)
            report(result.returncode == 0, "コンパイル", result.stderr)
            if result.returncode == 0:
                failed |= subprocess.run([str(program)]).returncode != 0

        with ThreadPoolExecutor() as pool:
            jobs = [pool.submit(run_logic_test, work, *test[1:]) for test in LOGIC_TESTS]
            for (what, *_), job in zip(LOGIC_TESTS, jobs):
                ok, text = job.result()
                print(f"== {what}\n{text}", end="", flush=True)
                failed |= not ok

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
            report(result.returncode != 0 and "どれか1つ" in result.stderr, what, result.stderr)

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
