#!/usr/bin/env python3
"""PC側のUSB通信を確かめる。行の文字列は、tests/host/test_usb_line.cpp と同じものを使う。"""

import re
import sys
import time
import unittest
from pathlib import Path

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
        self.assertIn("動かせない: cannot_move", shown)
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
        self.assertIn("止められない: not_in_maintenance", shown)

    def test_maintenance_refused(self):
        board = FakeBoard(refuse=True)
        self.assertEqual(board_usb.maintain(board, lambda _: self.fail("聞かない"), lambda _: None), 1)
        self.assertEqual(board.commands, ["maint_enter"])

    def test_maintenance_closed_input(self):
        board = FakeBoard()

        def closed(_):
            raise EOFError

        self.assertEqual(board_usb.maintain(board, closed, lambda _: None), 0)
        self.assertEqual(board.commands[-1], "maint_exit")


class FakeBoard:
    """整備モードの要求に答えるTailの代わり。"""

    def __init__(self, refuse=False):
        self.refuse = refuse
        self.restarted = False
        self.target = {"rudder": 7500, "elevator": 8000}
        self.commands = []
        self.line = b""

    def write(self, data):
        number, command = data.decode().split("$")[1].split("*")[0].split(" ", 1)
        self.commands.append(command)
        result = "ok"
        if command == "maint_enter" and self.refuse:
            result = "err code=steering_active"
        elif command == "status":
            result = "ok " + " ".join(f"{axis}_target={at}" for axis, at in self.target.items())
        elif self.restarted:
            result = "err code=not_in_maintenance"
        elif command.endswith("to=1"):
            result = "err code=cannot_move"
        elif command.startswith("jog "):
            axis, target = re.findall(r"=(\w+)", command)
            self.target[axis] = target
        self.line = board_usb.make_line(f"{number} {result}")

    def readline(self):
        line, self.line = self.line, b""
        return line


if __name__ == "__main__":
    unittest.main()
