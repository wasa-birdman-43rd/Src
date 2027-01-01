#!/usr/bin/env python3
"""USBでつないだ基板の状態を読む。Tailでは、舵を1台ずつ動かし、設定を読み書きできる。

使い方:
        python tools/board_usb.py ポート名 hello
        python tools/board_usb.py ポート名 status
Tailだけ:
        python tools/board_usb.py ポート名 maint           整備モードで舵を動かす
        python tools/board_usb.py ポート名 get [ファイル]  設定を読む。ファイルに控えを残せる
        python tools/board_usb.py ポート名 write ファイル  ファイルの設定を書き込む

pyserialが必要（pip install pyserial）。形式の正本は、Docsの maintenance_tool.md §11。
"""

import argparse
import binascii
import re
import sys
import threading
import time
from pathlib import Path


def make_line(body):
    """CRCを付けて、送る1行にする。"""
    return f"${body}*{binascii.crc_hqx(body.encode('ascii'), 0xFFFF):04X}\n".encode("ascii")


def parse_reply(line, number):
    """その番号への応答なら (成否, {キー: 値}) を返す。ログや、CRCが合わない行ならNoneを返す。"""
    # 改行の無いログの切れ端が前に付くことがあるので、最後の $ から後ろを読む。
    _, dollar, text = line.decode("ascii", "ignore").strip().rpartition("$")
    body, star, crc = text.rpartition("*")
    if not dollar or not star or make_line(body).decode()[-5:-1] != crc.upper():
        return None
    answered, result, *pairs = body.split(" ")
    if answered != str(number):
        return None
    return result == "ok", dict(pair.split("=", 1) for pair in pairs)


def ask(port, command, timeout=2.0):
    """要求を送り、応答を待つ。timeout秒の間に届かなければ、TimeoutErrorを出す。"""
    number = time.time_ns() // 1_000_000 % 1_000_000  # 前の要求への応答と区別する
    port.timeout = 0.1
    # 前に送られて基板に残っている文字と混ざらないように、先に改行を送る。
    port.write(b"\n" + make_line(f"{number} {command}"))
    received = b""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        received += port.readline()
        if not received.endswith(b"\n"):
            continue
        reply = parse_reply(received, number)
        received = b""
        if reply:
            return reply
    raise TimeoutError("応答が無い")


class Refused(Exception):
    """基板が要求を断った。"""


def request(port, command, timeout=2.0):
    """要求を送り、応答の値を返す。断られたら、Refusedを出す。"""
    ok, values = ask(port, command, timeout)
    if not ok:
        raise Refused(f"{command} を断られた: {values['code']}")
    return values


def read_settings(port):
    """設定を {"rudder.center": "7500", ...} の形で読む。"""
    return {
        f"{axis}.{item}": value
        for axis in ("rudder", "elevator")
        for item, value in request(port, f"get axis={axis}").items()
    }


def write_settings(port, text, read=input, show=print):
    """getで残した控えの形の設定を書き込み、再起動した後に読み直して照合する。"""
    board, current = request(port, "hello"), read_settings(port)
    given = dict(re.findall(r"^(\S+?)=(\S*)\s*$", text, re.MULTILINE))
    for key in ("board", "mac", "settings_version"):
        if given.get(key) != board[key]:
            show(f"この基板の控えではない。{key} が {given.get(key)} で、基板は {board[key]}")
            return 1
    if missing := current.keys() - given.keys():
        show(f"足りない項目がある: {' '.join(sorted(missing))}")
        return 1
    wanted = {}
    for key in current:
        if not re.fullmatch(r"[+-]?\d+", given[key]):
            show(f"整数でない: {key}={given[key]}")
            return 1
        wanted[key] = str(int(given[key]))  # 基板が返す形（+や先頭の0が無い半角）にそろえる
    for key, value in wanted.items():
        if value != current[key]:
            show(f"  {key}: {current[key]} → {value}")
    if read("この設定を書き込むか (y/n) ").strip() != "y":
        return 1

    request(port, "maint_enter")
    try:
        for key, value in wanted.items():
            axis, item = key.split(".")
            request(port, f"set axis={axis} item={item} to={value}")
        saved = request(port, "commit", 5.0)
        show(f"保存した（{saved['save_ms']} ms）。再起動した後の値を確かめる")
    finally:
        ask(port, "maint_exit")

    deadline = time.monotonic() + 10
    while True:
        try:
            if request(port, "status", 0.5)["maintenance"] == "0":
                break
        except TimeoutError:
            if time.monotonic() > deadline:
                raise
    if read_settings(port) != wanted or request(port, "status")["settings"] != "ok":
        show("再起動した後の設定が、書いたものと違う。この基板を使わない")
        return 1
    show("書き込んだ設定と一致した")
    return 0


MAINTENANCE_HELP = """整備モードに入った。舵は今の位置で止まっている。位置の単位はICSの目盛り。
  r 7550      ラダーを7550へゆっくり動かす。エレベーターは r の代わりに e
  r +5        止める位置を5だけ動かす。-5 も同じ
  s           止める
  q           終わる。基板は再起動し、通常に戻る"""


def maintain(port, read=input, show=print):
    """整備モードに入り、打ち込まれたとおりに舵を動かす。"""
    lock = threading.Lock()  # 応答が返るまで、次の要求を送らない
    finished = threading.Event()

    def send(command, timeout=2.0):
        with lock:
            return ask(port, command, timeout)

    def keep_alive():
        # 3 s届かないと基板が再起動するので、1回失敗しても間に合う間隔で送る。
        while not finished.wait(1.0):
            try:
                ok, values = send("maint_keep", 0.5)
                trouble = None if ok else values["code"]
            except (OSError, TimeoutError):
                trouble = "応答が無い"
            if trouble == "not_in_maintenance":
                show("基板が再起動し、整備モードが終わっている。qで終わってやり直す")
            elif trouble:
                show(f"基板が答えない: {trouble}。続くときは、qで終わってやり直す")

    def targets():
        values = send("status")[1]
        return {"r": int(values["rudder_target"]), "e": int(values["elevator_target"])}

    ok, values = send("maint_enter")
    if not ok:
        show(f"整備モードに入れない: {values['code']}")
        return 1
    threading.Thread(target=keep_alive, daemon=True).start()
    try:
        show(MAINTENANCE_HELP)
        while (text := read("> ").strip()) != "q":
            jog = re.fullmatch(r"([re]) *([+-]?)(\d+)", text)
            if jog:
                axis, sign, number = jog.groups()
                position = int(sign + number) + (targets()[axis] if sign else 0)
                name = {"r": "rudder", "e": "elevator"}[axis]
                ok, values = send(f"jog axis={name} to={position}")
                show(f"{name} → {position}" if ok else f"動かせない: {values['code']}")
            elif text == "s":
                ok, values = send("jog_stop")
                place = "ラダー {r}、エレベーター {e}".format(**targets())
                show(f"止めた。{place}" if ok else f"止められない: {values['code']}")
            elif text:
                show(MAINTENANCE_HELP)
    except (EOFError, KeyboardInterrupt):
        pass
    finally:
        finished.set()
        send("maint_exit")
    return 0


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("port")
    parser.add_argument("command", choices=("hello", "status", "maint", "get", "write"))
    parser.add_argument("file", nargs="?", type=Path)
    args = parser.parse_args()
    if args.command == "write" and not args.file:
        parser.error("書き込むファイルを指定する")
    import serial

    # DTRとRTSは両方とも有効のまま開く。片方だけを切り替えると、基板が再起動することがある。
    try:
        with serial.serial_for_url(args.port, baudrate=115200, write_timeout=2) as port:
            if args.command == "maint":
                return maintain(port)
            if args.command == "write":
                return write_settings(port, args.file.read_text(encoding="utf-8-sig"))
            values = request(port, "hello" if args.command == "get" else args.command)
            if args.command == "get":
                values |= read_settings(port)
    except (serial.SerialException, TimeoutError) as error:
        sys.exit(f"{args.port} と通信できない: {error}")
    except Refused as error:
        sys.exit(str(error))
    text = "".join(f"{key}={value}\n" for key, value in values.items())
    print(text, end="")
    if args.file:
        with args.file.open("x", encoding="utf-8") as file:  # 前の控えを上書きしない
            file.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
