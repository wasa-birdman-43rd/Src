#!/usr/bin/env python3
"""USBでつないだ基板の状態と設定を読み書きし、操縦桿を校正し、舵を1台ずつ動かす。

使い方:
        python tools/board_usb.py ポート名 hello           種類と版を読む
        python tools/board_usb.py ポート名 status          状態を読む
CockpitとTail:
        python tools/board_usb.py ポート名 get [ファイル]  設定を読む。ファイルに控えを残せる
        python tools/board_usb.py ポート名 write ファイル  ファイルの設定を書き込む
        python tools/board_usb.py ポート名 power           電圧と電流を、Ctrl+Cで止めるまで表示する
        python tools/board_usb.py ポート名 power ファイル  1回だけ読み、ファイルに残す
Cockpitだけ:
        python tools/board_usb.py ポート名 adc             操縦桿とADCの値を読む
        python tools/board_usb.py ポート名 cal             操縦桿を校正する
Tailだけ:
        python tools/board_usb.py ポート名 maint           整備モードで舵を動かす

pyserialが必要（pip install pyserial）。形式の正本は、Docsの maintenance_tool.md §11。
"""

import argparse
import binascii
import contextlib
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


port_lock = threading.Lock()  # 応答が返るまで、次の要求を送らない


def ask(port, command, timeout=2.0):
    """要求を送り、応答を待つ。timeout秒の間に届かなければ、TimeoutErrorを出す。"""
    with port_lock:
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


REASONS = {
    "steering_active": "操舵の指令が届いている。操縦席側の電源を切る",
    "not_in_maintenance": "整備モードが終わっている。やり直す",
    "cannot_move": "位置が範囲外か、サーボから返信が無い",
    "invalid_rudder": "ラダーの値が範囲外か、組合せが正しくない",
    "invalid_elevator": "エレベーターの値が範囲外か、組合せが正しくない",
    "invalid_trim": "トリムの値が範囲外",
    "adc_fault": "ADCか、操縦桿の回路に異常がある",
    "not_on_battery": "電池で動いていない。校正は電池をつないで行う",
    "implausible": "操縦桿の値が、正常な回路では出ない範囲にある。線の外れや短絡を調べる",
    "unstable": "値が揺れている。操縦桿を止める",
    "unknown_command": "このファームウェアには無い",
    "power_stopped": "電圧と電流の監視を止めてある。異常で再起動した後か、止める設定でビルドしたもの",
}


def reason(values):
    """断られた応答から、表示する理由を作る。"""
    code = values["code"]
    return f"{code}（{REASONS[code]}）" if code in REASONS else code


class Refused(Exception):
    """基板が要求を断った。"""


def request(port, command, timeout=2.0):
    """要求を送り、応答の値を返す。断られたら、Refusedを出す。"""
    ok, values = ask(port, command, timeout)
    if not ok:
        raise Refused(f"{command} を断られた: {reason(values)}")
    return values


@contextlib.contextmanager
def maintenance(port, show=print):
    """整備モードに入り、生存通知を送り続ける。抜けると、基板が再起動して通常に戻る。"""
    finished = threading.Event()

    def keep_alive():
        # 3 s届かないと基板が再起動するので、1回失敗しても間に合う間隔で送る。
        while not finished.wait(1.0):
            try:
                ok, values = ask(port, "maint_keep", 0.5)
                trouble = None if ok else reason(values)
            except (OSError, TimeoutError):
                trouble = "応答が無い"
            if trouble:
                show(f"基板が整備モードを続けられない: {trouble}")

    request(port, "maint_enter")
    threading.Thread(target=keep_alive, daemon=True).start()
    try:
        yield
    finally:
        finished.set()
        ask(port, "maint_exit")


GROUPS = {
    "tail": ("rudder", "elevator"),
    "cockpit": ("rudder", "elevator", "trim", "self_test"),
}


def read_settings(port, board):
    """設定を {"rudder.center": "7500", ...} の形で読む。"""
    return {
        f"{group}.{item}": value
        for group in GROUPS[board]
        for item, value in request(port, f"get axis={group}").items()
    }


def show_changes(before, after, show):
    for key, value in after.items():
        if value != before[key]:
            show(f"  {key}: {before[key]} → {value}")


def commit(port, show):
    """仮の設定を保存する。"""
    saved = request(port, "commit", 5.0)
    show(f"保存した（{saved['save_ms']} ms）。再起動した後の値を確かめる")


def check_saved(port, board, wanted, show):
    """再起動を待ち、保存した設定を読み直して照合する。"""
    deadline = time.monotonic() + 10
    while True:
        try:
            if request(port, "status", 0.5)["maintenance"] == "0":
                break
        except TimeoutError:
            if time.monotonic() > deadline:
                raise
    if read_settings(port, board) != wanted or request(port, "status")["settings"] != "ok":
        show("再起動した後の設定が、書いたものと違う。この基板を使わない")
        return 1
    show("書き込んだ設定と一致した")
    return 0


def write_settings(port, text, read=input, show=print):
    """getで残した控えの形の設定を書き込む。"""
    board = request(port, "hello")
    current = read_settings(port, board["board"])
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
    show_changes(current, wanted, show)
    if read("この設定を書き込むか (y/n) ").strip() != "y":
        show("書き込まなかった")
        return 1

    with maintenance(port, show):
        for key, value in wanted.items():
            group, item = key.split(".")
            request(port, f"set axis={group} item={item} to={value}")
        commit(port, show)
    return check_saved(port, board["board"], wanted, show)


STICKS = {
    "rudder": ("ラダー", "左", "右"),
    "elevator": ("エレベーター", "前", "手前"),
}


def capture_stick(port, axis, read, show):
    """1本の操縦桿を、3点で取り込む。"""
    name, minus, plus = STICKS[axis]
    for point, action in (
        ("minus", f"{minus}いっぱいに倒したまま"),
        ("center", "手を離してから"),
        ("plus", f"{plus}いっぱいに倒したまま"),
    ):
        while True:
            read(f"{name}の操縦桿を、{action}Enterを押す ")
            ok, values = ask(port, f"cal_capture axis={axis} point={point}")
            if ok:
                break
            if values["code"] == "not_in_maintenance":  # 取り込んだ値は、再起動で消えている
                raise Refused("基板が再起動し、整備モードが終わっている。初めからやり直す")
            show(f"  取り込めない: {reason(values)}")


def calibrate(port, read=input, show=print):
    """操縦桿を校正して保存する。"""
    before = read_settings(port, "cockpit")
    with maintenance(port, show):
        for axis, (name, *_) in STICKS.items():
            if read(f"{name}の操縦桿を校正するか (y/n) ").strip() == "y":
                capture_stick(port, axis, read, show)
        wanted = read_settings(port, "cockpit")
        show_changes(before, wanted, show)
        if read("この校正を保存するか (y/n) ").strip() != "y":
            show("保存しなかった")
            return 1
        commit(port, show)
    return check_saved(port, "cockpit", wanted, show)


POWER_PLACES = {
    "batt": "電池",
    "buck": "降圧",
    "vdd": "3.3 V",
    "rudder": "ラダー",
    "elevator": "エレベーター",
}


def power_line(values):
    """電圧と電流を1行にする。"""
    parts = []
    for place, name in POWER_PLACES.items():
        volts, amps = values.get(f"{place}_mv"), values.get(f"{place}_ma")
        if volts == "none":
            parts.append(f"{name} 読めない")
        elif volts:
            parts.append(f"{name} {int(volts) / 1000:.2f} V {amps} mA")
    return " | ".join(parts)


def watch_power(port, show=print):
    """電圧と電流を、Ctrl+Cで止めるまで表示する。"""
    with contextlib.suppress(KeyboardInterrupt):
        while True:
            show(f"{time.strftime('%H:%M:%S')} {power_line(request(port, 'power'))}")
            time.sleep(0.5)
    return 0


MAINTENANCE_HELP = """整備モードに入った。舵は今の位置で止まっている。位置の単位はICSの目盛り。
  r 7550      ラダーを7550へゆっくり動かす。エレベーターは r の代わりに e
  r +5        止める位置を5だけ動かす。-5 も同じ
  s           止める
  p           電圧と電流を読む。動いている間も読める
  q           終わる。基板は再起動し、通常に戻る"""


def maintain(port, read=input, show=print):
    """整備モードに入り、打ち込まれたとおりに舵を動かす。"""

    def targets():
        values = request(port, "status")
        return {"r": int(values["rudder_target"]), "e": int(values["elevator_target"])}

    with maintenance(port, show):
        show(MAINTENANCE_HELP)
        while (text := read("> ").strip()) != "q":
            jog = re.fullmatch(r"([re]) *([+-]?)(\d+)", text)
            if jog:
                axis, sign, number = jog.groups()
                position = int(sign + number) + (targets()[axis] if sign else 0)
                name = {"r": "rudder", "e": "elevator"}[axis]
                ok, values = ask(port, f"jog axis={name} to={position}")
                show(f"{name} → {position}" if ok else f"動かせない: {reason(values)}")
            elif text == "s":
                ok, values = ask(port, "jog_stop")
                place = "ラダー {r}、エレベーター {e}".format(**targets())
                show(f"止めた。{place}" if ok else f"止められない: {reason(values)}")
            elif text == "p":
                ok, values = ask(port, "power")
                show(power_line(values) if ok else f"読めない: {reason(values)}")
            elif text:
                show(MAINTENANCE_HELP)
    return 0


# 使える基板が決まっているコマンド
ONLY_FOR = {
    "adc": ("cockpit",),
    "cal": ("cockpit",),
    "maint": ("tail",),
    "get": tuple(GROUPS),
    "write": tuple(GROUPS),
    "power": tuple(GROUPS),
}


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("port")
    parser.add_argument(
        "command", choices=("hello", "status", "power", "adc", "get", "write", "cal", "maint")
    )
    parser.add_argument("file", nargs="?", type=Path)
    args = parser.parse_args()
    if args.command == "write" and not (args.file and args.file.is_file()):
        parser.error("書き込むファイルが無い")
    if args.command != "write" and args.file and args.file.exists():
        parser.error("同じ名前のファイルがある。上書きしないので、別の名前にする")
    import serial

    # DTRとRTSは両方とも有効のまま開く。片方だけを切り替えると、基板が再起動することがある。
    try:
        with serial.serial_for_url(args.port, baudrate=115200, write_timeout=2) as port:
            board = request(port, "hello")["board"]
            if board not in ONLY_FOR.get(args.command, (board,)):
                sys.exit(f"{args.command} は、{board} では使えない")
            if args.command == "maint":
                return maintain(port)
            if args.command == "cal":
                return calibrate(port)
            if args.command == "power" and not args.file:
                return watch_power(port)
            if args.command == "write":
                return write_settings(port, args.file.read_text(encoding="utf-8-sig"))
            values = request(port, "hello" if args.command == "get" else args.command)
            if args.command == "get":
                values |= read_settings(port, board)
    except (serial.SerialException, TimeoutError) as error:
        sys.exit(f"{args.port} と通信できない: {error}")
    except Refused as error:
        sys.exit(str(error))
    except (EOFError, KeyboardInterrupt):
        sys.exit("途中で終わった")
    text = "".join(f"{key}={value}\n" for key, value in values.items())
    print(text, end="")
    if args.file:
        with args.file.open("x", encoding="utf-8") as file:  # 前の控えを上書きしない
            file.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
