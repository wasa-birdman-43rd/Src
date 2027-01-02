#!/usr/bin/env python3
"""PC側のUSB通信を確かめる。行の文字列は、tests/host/test_usb_line.cpp と同じものを使う。"""

import contextlib
import copy
import io
import re
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import board_usb  # noqa: E402


class FakePort:
    """要求を受けると、repliesを作って返す基板の代わり。"""

    def __init__(self, replies):
        self.replies = replies
        self.lines = []

    def write(self, data):
        number = data.decode().split("\n$")[1].split(" ")[0]
        self.lines = [make(number) for make in self.replies]

    def readline(self):
        return self.lines.pop(0) if self.lines else b""


class BoardUsbTest(unittest.TestCase):
    def test_same_format_as_firmware(self):
        self.assertEqual(board_usb.make_line("1 hello"), b"$1 hello*E648\n")
        reply = board_usb.parse_reply(b"$1 ok board=tail uptime_ms=1234 trim=-5*FC7E\r\n", 1)
        self.assertEqual(reply, (True, {"board": "tail", "uptime_ms": "1234", "trim": "-5"}))
        reply = board_usb.parse_reply(b"$36 err code=unknown_command*00EE\r\n", 36)
        self.assertEqual(reply, (False, {"code": "unknown_command"}))

    def test_other_lines(self):
        good = b"$36 err code=unknown_command*00EE"
        for line in (b"", b"\n", b"$\n", b"I (99) tail: settings=ok\n", b"$\xff*0000\n", good[:-1]):
            self.assertIsNone(board_usb.parse_reply(line, 36), line)
        self.assertIsNone(board_usb.parse_reply(good.replace(b"unknown", b"unknowm"), 36))
        self.assertIsNone(board_usb.parse_reply(good, 37))

    def test_after_broken_log(self):
        reply = board_usb.parse_reply(b"E (812) task_wdt: The foll$1 ok board=tail*8846\r\n", 1)
        self.assertEqual(reply, (True, {"board": "tail"}))

    def test_ask(self):
        port = FakePort(
            [
                lambda number: b"I (99) tail: settings=ok\r\n",
                lambda number: board_usb.make_line(f"{number} ok board=tail")[:9],
                lambda number: board_usb.make_line(f"{number} ok board=tail")[9:],
            ]
        )
        self.assertEqual(board_usb.ask(port, "hello"), (True, {"board": "tail"}))

    def test_no_answer(self):
        with self.assertRaises(TimeoutError):
            board_usb.ask(FakePort([]), "hello", timeout=0.05)

    def test_maintenance(self):
        board = FakeBoard()
        typed = iter(["r 7600", "r +5", "e -50", "s", "r 1", "help", "q"])
        shown = []
        self.assertEqual(board_usb.maintain(board, lambda _: next(typed), shown.append), 0)
        commands = [command for command in board.commands if command not in ("status", "maint_keep")]
        self.assertEqual(
            commands,
            [
                "maint_enter",
                "jog axis=rudder to=7600",
                "jog axis=rudder to=7605",
                "jog axis=elevator to=7950",
                "jog_stop",
                "jog axis=rudder to=1",
                "maint_exit",
            ],
        )
        self.assertTrue(any(line.startswith("動かせない: cannot_move") for line in shown))
        self.assertIn("止めた。ラダー 7605、エレベーター 7950", shown)

    def test_maintenance_keeps_alive(self):
        board = FakeBoard()

        def wait(_):
            end = time.monotonic() + 3.0  # 基板は、3 s途絶えると再起動する
            while "maint_keep" not in board.commands and time.monotonic() < end:
                time.sleep(0.01)
            return "q"

        board_usb.maintain(board, wait, lambda _: None)
        self.assertEqual(board.commands, ["maint_enter", "maint_keep", "maint_exit"])

    def test_maintenance_ended_by_board(self):
        board = FakeBoard()
        typed = iter(["s", "q"])
        shown = []

        def restarted(_):
            board.restarted = True
            return next(typed)

        board_usb.maintain(board, restarted, shown.append)
        self.assertTrue(any(line.startswith("止められない: not_in_maintenance") for line in shown))

    def test_maintenance_refused(self):
        board = FakeBoard(refuse=True)
        with self.assertRaises(board_usb.Refused):
            board_usb.maintain(board, lambda _: self.fail("聞かない"), lambda _: None)
        self.assertEqual(board.commands, ["maint_enter"])

    def test_maintenance_closed_input(self):
        board = FakeBoard()

        def closed(_):
            raise EOFError

        with self.assertRaises(EOFError):
            board_usb.maintain(board, closed, lambda _: None)
        self.assertEqual(board.commands[-1], "maint_exit")


    def test_maintenance_power(self):
        board = FakeBoard()
        typed = iter(["p", "p", "q"])
        shown = []

        def read(_):
            board.power = "err code=unknown_command" if "power" in board.commands else POWER
            return next(typed)

        self.assertEqual(board_usb.maintain(board, read, shown.append), 0)
        self.assertEqual(shown[1], POWER_LINE)
        # powerの無い版でも、整備モードは続く
        self.assertEqual(shown[2], "読めない: unknown_command（このファームウェアには無い）")
        self.assertEqual(board.commands[-1], "maint_exit")

    def test_watch_power(self):
        board = FakeBoard()
        shown = []

        def show(line):
            shown.append(line)
            if len(shown) == 2:
                raise KeyboardInterrupt

        self.assertEqual(board_usb.watch_power(board, show), 0)
        self.assertTrue(shown[0].endswith(f" {POWER_LINE}") and shown[1].endswith(f" {POWER_LINE}"))


POWER = (
    "ok batt_mv=12310 batt_ma=210 rudder_mv=none rudder_ma=none"
    " elevator_mv=12290 elevator_ma=-4 not_read=3"
)
POWER_LINE = "電池 12.31 V 210 mA | ラダー 読めない | エレベーター 12.29 V -4 mA"


class FakeBoard:
    """整備モードの要求に答えるTailの代わり。"""

    def __init__(self, refuse=False):
        self.refuse = refuse
        self.restarted = False
        self.target = {"rudder": 7500, "elevator": 8000}
        self.commands = []
        self.line = b""
        self.power = POWER

    def write(self, data):
        number, command = data.decode().split("$")[1].split("*")[0].split(" ", 1)
        self.commands.append(command)
        self.line = board_usb.make_line(f"{number} {self.answer(command)}")

    def answer(self, command):
        result = "ok"
        if command == "maint_enter" and self.refuse:
            result = "err code=steering_active"
        elif command == "status":
            result = "ok " + " ".join(f"{axis}_target={at}" for axis, at in self.target.items())
        elif command == "power":
            result = self.power
        elif self.restarted:
            result = "err code=not_in_maintenance"
        elif command.endswith("to=1"):
            result = "err code=cannot_move"
        elif command.startswith("jog "):
            axis, target = re.findall(r"=(\w+)", command)
            self.target[axis] = target
        return result

    def readline(self):
        line, self.line = self.line, b""
        return line


class FakeSettings(FakeBoard):
    """設定の読み書きに答える基板の代わり。再起動で、保存した設定に戻る。"""

    name = "tail"
    items = {"center": "7500", "lower": "6300", "upper": "8700"}

    def __init__(self):
        super().__init__()
        self.saved = {group: dict(self.items) for group in board_usb.GROUPS[self.name]}
        self.draft = copy.deepcopy(self.saved)
        self.maintenance = False
        self.broken_flash = False
        self.restart_after = 0  # 再起動するまでに、statusへ答える回数

    def answer(self, command):
        name, _, arguments = command.partition(" ")
        given = dict(pair.split("=") for pair in arguments.split())
        if name == "hello":
            return f"ok board={self.name} mac=f0f5bd000001 version=0123abc settings_version=1"
        if name == "get":
            return "ok " + " ".join(f"{k}={v}" for k, v in self.draft[given["axis"]].items())
        if name == "status":
            reply = f"ok maintenance={int(self.maintenance)} settings=ok"
            self.restart_after -= 1
            if self.restart_after == 0:
                self.maintenance = False
                self.draft = copy.deepcopy(self.saved)
            return reply
        if name == "maint_enter":
            self.maintenance = True
        elif name == "set":
            self.draft[given["axis"]][given["item"]] = given["to"]
        elif name == "commit":
            if self.draft["rudder"]["center"] == "9999":
                return "err code=invalid_rudder save_ms=0"
            if not self.broken_flash:
                self.saved = copy.deepcopy(self.draft)
            return "ok save_ms=12"
        elif name == "cal_capture":
            return self.capture(**given)
        elif name == "maint_exit":
            self.restart_after = 2  # 実機と同じく、答えてから少し後に再起動する
        return "ok"


class WriteSettingsTest(unittest.TestCase):
    def setUp(self):
        self.board = FakeSettings()
        self.before = copy.deepcopy(self.board.saved)
        values = board_usb.request(self.board, "hello")
        values |= board_usb.read_settings(self.board, "tail")
        self.text = "# 控え\n" + "".join(f"{key}={value}\n" for key, value in values.items())
        self.shown = []
        self.board.commands.clear()

    def write(self, text, answer="y"):
        return board_usb.write_settings(self.board, text, lambda _: answer, self.shown.append)

    def test_write(self):
        self.assertEqual(self.write(self.text.replace("rudder.center=7500", "rudder.center=7550")), 0)
        self.assertEqual(self.board.saved["rudder"]["center"], "7550")
        self.assertEqual(self.board.saved["elevator"], self.before["elevator"])
        self.assertIn("  rudder.center: 7500 → 7550", self.shown)
        self.assertEqual(len([line for line in self.shown if line.startswith("  ")]), 1)

    def test_not_written(self):
        for text, answer in (
            (self.text.replace("f0f5bd000001", "f0f5bd000002"), "y"),
            (self.text.replace("settings_version=1", "settings_version=2"), "y"),
            (self.text.replace("board=tail", "board=cockpit"), "y"),
            (self.text.replace("elevator.upper=8700\n", ""), "y"),
            ("", "y"),
            (self.text, "n"),
        ):
            self.shown.clear()
            self.assertEqual(self.write(text, answer), 1)
            self.assertTrue(self.shown)  # 書き込まなかった理由
        self.assertNotIn("maint_enter", self.board.commands)

    def test_wrong_file(self):
        for command, name in (("write", "存在しない.txt"), ("write", None), ("get", __file__)):
            arguments = ["board_usb.py", "COM5", command] + ([name] if name else [])
            with mock.patch("sys.argv", arguments), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as stopped:
                    board_usb.main()
            self.assertEqual(stopped.exception.code, 2)

    def test_number(self):
        for written in ("07550", "+7550", "７５５０"):
            self.assertEqual(self.write(self.text.replace("center=7500", f"center={written}")), 0)
            self.assertEqual(self.board.saved["rudder"]["center"], "7550")
        self.board.commands.clear()
        for written in ("", "75.5", "−7550", "7550度"):
            self.assertEqual(self.write(self.text.replace("center=7500", f"center={written}")), 1)
            self.assertEqual(self.shown[-1], f"整数でない: rudder.center={written}")
        self.assertNotIn("maint_enter", self.board.commands)

    def test_refused(self):
        with self.assertRaises(board_usb.Refused) as caught:
            self.write(self.text.replace("rudder.center=7500", "rudder.center=9999"))
        self.assertIn("invalid_rudder", str(caught.exception))
        self.assertEqual(self.board.commands[-1], "maint_exit")
        self.assertEqual(self.board.saved, self.before)

    def test_different_after_restart(self):
        self.board.broken_flash = True
        text = self.text.replace("rudder.center=7500", "rudder.center=7550")
        self.assertEqual(self.write(text), 1)
        self.assertIn("違う", self.shown[-1])


class FakeCockpit(FakeSettings):
    """校正に答えるCockpitの代わり。refusalsの分だけ断る。"""

    name = "cockpit"
    items = {"minus": "0", "center": "0", "plus": "0"}

    def __init__(self):
        super().__init__()
        self.refusals = []

    def capture(self, axis, point):
        if self.refusals:
            return f"err code={self.refusals.pop()}"
        self.draft[axis][point] = {"minus": "5000", "center": "27000", "plus": "50000"}[point]
        return "ok"


class CalibrateTest(unittest.TestCase):
    def calibrate(self, answers):
        """answersは、y/nの質問への答え。Enterを待つ所では、何も打たない。"""
        self.board = FakeCockpit() if not hasattr(self, "board") else self.board
        answers, self.asked, self.shown = iter(answers), [], []

        def read(prompt):
            self.asked.append(prompt)
            return next(answers) if "(y/n)" in prompt else ""

        return board_usb.calibrate(self.board, read, self.shown.append)

    def test_both(self):
        self.assertEqual(self.calibrate("yyy"), 0)
        wanted = {"minus": "5000", "center": "27000", "plus": "50000"}
        self.assertEqual(self.board.saved["rudder"], wanted)
        self.assertEqual(self.board.saved["elevator"], wanted)
        actions = [prompt for prompt in self.asked if "Enter" in prompt]
        for prompt, word in zip(actions, ("左", "離", "右", "前", "離", "手前"), strict=True):
            self.assertIn(word, prompt)
        captured = [command for command in self.board.commands if "cal_capture" in command]
        for command, point in zip(captured, ("minus", "center", "plus") * 2, strict=True):
            self.assertIn(f"point={point}", command)
        self.assertIn("  rudder.minus: 0 → 5000", self.shown)

    def test_one_axis(self):
        self.assertEqual(self.calibrate("nyy"), 0)
        self.assertEqual(self.board.saved["rudder"], FakeCockpit.items)
        self.assertEqual(self.board.saved["elevator"]["plus"], "50000")

    def test_retry(self):
        self.board = FakeCockpit()
        self.board.refusals = ["not_on_battery", "unstable"]
        self.assertEqual(self.calibrate("yny"), 0)
        self.assertEqual(self.board.saved["rudder"]["minus"], "5000")
        self.assertEqual(len([line for line in self.shown if "取り込めない" in line]), 2)

    def test_ended_by_board(self):
        self.board = FakeCockpit()
        self.board.refusals = ["not_in_maintenance"]
        with self.assertRaises(board_usb.Refused):
            self.calibrate("y")

    def test_not_saved(self):
        self.assertEqual(self.calibrate("yyn"), 1)
        self.assertNotIn("commit", self.board.commands)
        self.assertEqual(self.board.commands[-1], "maint_exit")


if __name__ == "__main__":
    unittest.main()
