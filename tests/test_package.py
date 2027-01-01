#!/usr/bin/env python3
"""書込みパッケージの検査を、架空のビルド結果で確かめる。"""

import hashlib
import json
import struct
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import package  # noqa: E402

COMMIT = "0123456789abcdef0123456789abcdef01234567"


def partition(label, kind, offset, size):
    return struct.pack("<HBBII16sI", 0x50AA, kind, 0, offset, size, label.encode(), 0)


def app(version=COMMIT[:7], project="tail", chip=9, size=4096):
    data = bytearray(size)
    data[0] = 0xE9
    struct.pack_into("<H", data, 12, chip)
    struct.pack_into("<I", data, 32, 0xABCD5432)
    data[48 : 48 + len(version)] = version.encode()
    data[80 : 80 + len(project)] = project.encode()
    return bytes(data)


def table(nvs=0x9000, app_offset=0x10000, app_size=0x177000):
    rows = partition("nvs", 1, nvs, 0x6000) + partition("factory", 0, app_offset, app_size)
    return (rows + b"\xeb\xeb" + b"\xff" * 14 + bytes(16)).ljust(0xC00, b"\xff")


class PackageTest(unittest.TestCase):
    def make(self, release="", **files):
        with tempfile.TemporaryDirectory() as work:
            build, out = Path(work) / "build", Path(work) / "dist"
            build.mkdir()
            contents = {"bootloader": bytes(0x5000), "partitions": table(), "firmware": app()}
            for name, data in {**contents, **files}.items():
                (build / f"{name}.bin").write_bytes(data)
            (build / "firmware.elf").write_bytes(b"elf")
            path = package.make_package("tail", COMMIT, release, build, out)
            with zipfile.ZipFile(path) as archive:
                names = sorted(archive.namelist())
                return names, json.loads(archive.read("manifest.json")), sorted(
                    p.name for p in out.iterdir()
                )

    def test_contents(self):
        names, manifest, out = self.make(release="v0.1.0")
        self.assertEqual(
            names, ["bootloader.bin", "firmware.bin", "manifest.json", "partitions.bin"]
        )
        self.assertEqual(out, ["tail-v0.1.0.elf", "tail-v0.1.0.zip"])
        files = [(0x0, bytes(0x5000)), (0x8000, table()), (0x10000, app())]
        self.assertEqual(
            manifest["files"],
            [
                {"name": name, "offset": hex(offset), "sha256": hashlib.sha256(data).hexdigest()}
                for name, (offset, data) in zip(package.OFFSETS, files)
            ],
        )
        self.assertEqual(
            (manifest["board"], manifest["commit"], manifest["release"]), ("tail", COMMIT, "v0.1.0")
        )
        for key, path, name in (
            ("settings_version", "tail/src/logic/settings.hpp", "kSettingsVersion"),
            ("protocol_version", "common/protocol/can_messages.hpp", "kVersion"),
        ):
            self.assertEqual(manifest[key], package.read_version(path, name))
            self.assertGreater(manifest[key], 0)

    def test_rejects(self):
        cases = {
            "別の基板": {"firmware": app(project="cockpit")},
            "コミットしていない変更": {"firmware": app(version=COMMIT[:7] + "-dirty")},
            "古いビルド": {"firmware": app(version="fedcba9")},
            "版が空": {"firmware": app(version="")},
            "イメージでない": {"firmware": b"\0" + app()[1:]},
            "別のチップ": {"firmware": app(chip=0)},
            "区画に入らない": {"partitions": table(app_size=0x800)},
            "アプリの位置": {"partitions": table(app_offset=0x20000)},
            "設定の領域に重なる": {"partitions": table(nvs=0x12000), "firmware": app(size=0x3000)},
            "大きいブートローダ": {"bootloader": bytes(0x8001)},
            "壊れた区画表": {"partitions": bytes(0xC00)},
        }
        for what, files in cases.items():
            with self.subTest(what), self.assertRaises(package.PackageError):
                self.make(**files)


if __name__ == "__main__":
    unittest.main()
