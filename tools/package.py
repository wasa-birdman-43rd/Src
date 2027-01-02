#!/usr/bin/env python3
"""ビルド結果を検査し、書込みパッケージ（zip）とELFを作る。

使い方: python3 tools/package.py <cockpit|tail|measurement> <コミットのハッシュ> [リリースの版]
出力先: dist/

zipの中身の正本は、Docsの specifications/maintenance_tool.md §8.1。
"""

import hashlib
import json
import re
import shutil
import struct
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BOARDS = ("cockpit", "tail", "measurement")
OFFSETS = {"bootloader.bin": 0x0, "partitions.bin": 0x8000, "firmware.bin": 0x10000}
CHIP_ESP32S3 = 9


class PackageError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise PackageError(message)


def read_version(path, name):
    """設定の形式や通信の版を、ソースから読む。"""
    found = re.findall(rf"\b{name} = (\d+);", (ROOT / "firmware" / path).read_text(encoding="utf-8"))
    require(len(found) == 1, f"{path} に {name} が1つだけ無い")
    return int(found[0])


def read_partitions(data):
    """区画表を [(名前, 種類, 開始, 大きさ)] にする。種類は0がアプリ、1がデータ。"""
    partitions = []
    for i in range(0, len(data) - 31, 32):
        if data[i : i + 2] != b"\xaa\x50":
            break
        _, kind, _, offset, size, label, _ = struct.unpack("<HBBII16sI", data[i : i + 32])
        partitions.append((label.rstrip(b"\0").decode(), kind, offset, size))
    return partitions


def read_app(data):
    """ファームウェアに埋め込まれた (版, プロジェクト名) を返す。"""
    require(len(data) >= 112 and data[0] == 0xE9, "firmware.bin がESP32のイメージではない")
    chip = struct.unpack_from("<H", data, 12)[0]
    require(chip == CHIP_ESP32S3, f"ESP32-S3向けではない（チップの番号 {chip}）")
    require(struct.unpack_from("<I", data, 32)[0] == 0xABCD5432, "アプリの情報が無い")
    return tuple(data[i : i + 32].split(b"\0")[0].decode() for i in (48, 80))


def check(board, commit, files):
    """書き込んではいけない組み合わせを止める。アプリの区画の大きさを返す。"""
    version, project = read_app(files["firmware.bin"])
    require(project == board, f"{board} のはずが、中身は {project}")
    require(len(version) >= 7 and commit.startswith(version), f"版 {version} がコミットと違う")

    partitions = read_partitions(files["partitions.bin"])
    apps = [p for p in partitions if p[1] == 0]
    require(len(apps) == 1 and apps[0][2] == OFFSETS["firmware.bin"], "アプリの区画の位置が違う")
    require(len(files["firmware.bin"]) <= apps[0][3], "アプリが区画に入らない")

    # 設定（NVS）などのデータの区画を上書きしない。
    ranges = [(name, OFFSETS[name], len(data)) for name, data in files.items()]
    ranges += [(label, offset, size) for label, kind, offset, size in partitions if kind != 0]
    ranges.sort(key=lambda r: r[1])
    for (name, start, size), (next_name, next_start, _) in zip(ranges, ranges[1:]):
        require(start + size <= next_start, f"{name} が {next_name} の領域に重なる")
    return apps[0][3]


def make_package(board, commit, release, build, out):
    files = {name: (build / name).read_bytes() for name in OFFSETS}
    app_size = check(board, commit, files)
    manifest = {
        "board": board,
        "release": release or None,
        "commit": commit,
        "settings_version": read_version(f"{board}/src/logic/settings.hpp", "kSettingsVersion"),
        "protocol_version": read_version("common/protocol/can_messages.hpp", "kVersion"),
        "files": [
            {
                "name": name,
                "offset": hex(OFFSETS[name]),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
            for name, data in files.items()
        ],
    }
    out.mkdir(parents=True, exist_ok=True)
    stem = f"{board}-{release or commit[:7]}"
    package = out / f"{stem}.zip"
    with zipfile.ZipFile(package, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    shutil.copyfile(build / "firmware.elf", out / f"{stem}.elf")  # パニックの解析に使う
    used = len(files["firmware.bin"])
    print(f"- {package.name}：アプリ {used / 1024:.0f} KB（区画の {used / app_size:.0%}）")
    return package


def main():
    if len(sys.argv) not in (3, 4) or sys.argv[1] not in BOARDS:
        print(__doc__)
        return 2
    board, commit = sys.argv[1:3]
    release = sys.argv[3] if len(sys.argv) == 4 else ""
    build = ROOT / "firmware" / board / ".pio" / "build" / board
    try:
        make_package(board, commit, release, build, ROOT / "dist")
    except PackageError as error:
        print(f"FAIL {board}: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
