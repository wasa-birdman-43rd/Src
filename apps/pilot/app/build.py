"""web/ をCapacitorで包み、AndroidのAPKを作る。

使い方：python3 apps/pilot/app/build.py 出力先.apk [--private private.js]

Node.js 22以上、JDK 21、Android SDKが要る。SDKの場所を、環境変数ANDROID_HOMEに入れておく。組み立ての途中のものは、build/ に作る（Gitに入らない）。
--private を付けたものは、公開しない設定（README.md）を含む。班の外へ渡さない。名前とIDを分けるので、公開用と並べて入れられる。
"""

import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess

HERE = pathlib.Path(__file__).resolve().parent
WEB = HERE.parent / "web"
BUILD = HERE / "build"
PACKAGE = "io.github.wasa_birdman_43rd.pilot"
PACKAGES = ["@capacitor/android", "@capacitor/core", "@capacitor-community/text-to-speech"]  # ライセンスの文を付ける部品
PERMISSIONS = ["ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION"]


def run(name, *args, cwd=BUILD):
    program = shutil.which(name)  # Windowsのnpmとnpxは .cmd なので、場所を調べてから呼ぶ
    if not program:
        raise SystemExit(f"{name}が見つからない。Node.js 22以上が要る")
    subprocess.run([program, *args], cwd=cwd, check=True)


def licenses():
    """アプリに入る部品のライセンスの文を、1つのファイルにまとめる。無ければ止まる。"""
    parts = [(HERE / "licenses-apache.txt").read_text(encoding="utf-8")]
    for name in PACKAGES:
        folder = BUILD / "node_modules" / name
        parts.append(f"{name}\n\n{(folder / 'LICENSE').read_text(encoding='utf-8')}")
    return f"\n\n{'=' * 60}\n\n".join(parts)


def replace(path, pattern, new):
    """1か所だけ書き換える。Capacitorの版が変わって合わなくなったら、止まるようにする。"""
    text, n = re.subn(pattern, lambda _: new, path.read_text(encoding="utf-8"))
    if n != 1:
        raise SystemExit(f"{path.name}：「{pattern}」が{n}か所ある。1か所のはず")
    path.write_text(text, encoding="utf-8")


def prepare(private):
    shutil.rmtree(BUILD, ignore_errors=True)
    BUILD.mkdir()
    for name in ["package.json", "package-lock.json"]:
        shutil.copy(HERE / name, BUILD)
    shutil.copytree(WEB, BUILD / "www", ignore=shutil.ignore_patterns("private.js"))
    if private:
        shutil.copy(private, BUILD / "www" / "private.js")
    shutil.copy(HERE / "old-webview.html", BUILD / "www")
    package = PACKAGE + (".team" if private else "")
    config = {
        "appId": package,
        "appName": "鳥人間表示（班内用）" if private else "鳥人間表示",
        "webDir": "www",
        # 画面は108より古いWebViewでは動かない（style.cssのdvhが一番新しい）。古い端末では、更新の案内を出す
        "android": {"minWebViewVersion": 108},
        "server": {"errorPath": "old-webview.html"},
        "plugins": {"SystemBars": {"hidden": True, "initialViewportFitValueHint": "cover"}},
    }
    (BUILD / "capacitor.config.json").write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
    run("npm", "ci", "--no-audit", "--no-fund")
    (BUILD / "www" / "licenses.txt").write_text("\ufeff" + licenses(), encoding="utf-8")  # BOMが無いと文字化けする
    run("npx", "cap", "add", "android")

    android = BUILD / "android"
    main = android / "app/src/main"
    activity = (HERE / "MainActivity.java").read_text(encoding="utf-8").replace("PACKAGE", package)
    (main / "java" / package.replace(".", "/") / "MainActivity.java").write_text(activity, encoding="utf-8")
    uses = "\n".join(f'    <uses-permission android:name="android.permission.{p}" />' for p in PERMISSIONS)
    replace(main / "AndroidManifest.xml", r"(?=</manifest>)", uses + "\n")
    # 位置や設定を、端末の外へバックアップしない
    replace(main / "AndroidManifest.xml", r'android:allowBackup="true"', 'android:allowBackup="false"')
    replace(android / "variables.gradle", r"minSdkVersion = \d+", "minSdkVersion = 26")  # アイコンが1種類で済む版から
    replace(main / "res/values/ic_launcher_background.xml", r"#FFFFFF", "#0B5C8A")
    shutil.copy(HERE / "icon.xml", main / "res/drawable/ic_plane.xml")
    for name in ["ic_launcher", "ic_launcher_round"]:
        replace(main / f"res/mipmap-anydpi-v26/{name}.xml", "@mipmap/ic_launcher_foreground", "@drawable/ic_plane")
    return android


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=pathlib.Path)
    parser.add_argument("--private", type=pathlib.Path)
    args = parser.parse_args()
    out = args.out.resolve()
    sdk = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    if not sdk or not pathlib.Path(sdk).is_dir():
        raise SystemExit("環境変数ANDROID_HOMEに、Android SDKの場所を入れる（Android Studioなら、設定のAndroid SDKの欄に出ている）")
    android = prepare(args.private.resolve() if args.private else None)
    # 配布用の署名はせず、開発用の鍵で署名する。鍵は組み立てた端末ごとに違う
    run(str(android / ("gradlew.bat" if os.name == "nt" else "gradlew")), "--no-daemon", "--console=plain", "assembleDebug", cwd=android)
    shutil.copy(android / "app/build/outputs/apk/debug/app-debug.apk", out)
    print(out)


if __name__ == "__main__":
    main()
