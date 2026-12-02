"""Build a local macOS app from JARVIS sources and installed production dependencies."""
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parent.parent
source = root / "node_modules/electron/dist/Electron.app"
if not source.is_dir():
    subprocess.run(["node", "-e", "require('electron')"], cwd=root, check=True)
if not source.is_dir():
    raise SystemExit("Electron.app is missing. Run npm ci on macOS first.")

output = root / "dist/JARVIS.app"
if output.exists():
    shutil.rmtree(output)
output.parent.mkdir(exist_ok=True)
shutil.copytree(source, output, symlinks=True)
resources = output / "Contents/Resources"
for license_file in ("LICENSE", "LICENSES.chromium.html"):
    shutil.copy2(source.parent / license_file, resources / ("Electron-" + license_file))

app = resources / "app"
app.mkdir()
extensions = {".cjs", ".js", ".css", ".html", ".svg", ".png", ".webmanifest"}
for directory in ("src", "assets"):
    for candidate in (root / directory).rglob("*"):
        if candidate.is_file() and not candidate.is_symlink() and candidate.suffix in extensions:
            packaged = app / candidate.relative_to(root)
            packaged.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(candidate, packaged)
(app / "native").mkdir()
for name in ("jarvis-speech", "jarvis-mac-tools", "jarvis-desktop-control", "neural_voice.py", "wake_word.py"):
    shutil.copy2(root / "native" / name, app / "native" / name)
dependencies = subprocess.check_output(["npm", "ls", "--all", "--omit=dev", "--parseable"], cwd=root, text=True)
for entry in dependencies.splitlines():
    installed = Path(entry)
    relative = installed.relative_to(root)
    if relative.parts and relative.parts[0] == "node_modules":
        shutil.copytree(installed, app / relative, symlinks=True, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("node_modules"))
shutil.copy2(root / "package.json", app / "package.json")

plist = output / "Contents/Info.plist"
info = plistlib.loads(plist.read_bytes())
info.update({
    "CFBundleName": "JARVIS",
    "CFBundleDisplayName": "JARVIS",
    "CFBundleIdentifier": "org.jarvisassistant.mac",
    "CFBundleExecutable": "JARVIS",
    "CFBundleShortVersionString": json.loads((root / "package.json").read_text())["version"],
    "CFBundleVersion": "1",
    "CFBundleIconFile": "Jarvis.icns",
    "NSCameraUsageDescription": "在你打开拍照分析时使用摄像头。",
    "NSMicrophoneUsageDescription": "接收语音指令。",
    "NSSpeechRecognitionUsageDescription": "在本机识别语音指令。",
    "NSScreenCaptureUsageDescription": "在你主动分析屏幕或批准桌面操作后，读取屏幕以核对结果。",
    "NSCalendarsFullAccessUsageDescription": "根据你的指令管理日历。",
    "NSRemindersFullAccessUsageDescription": "根据你的指令管理提醒事项。",
    "NSAppleEventsUsageDescription": "根据你的指令操作备忘录和邮件。",
})
info.pop("ElectronTeamID", None)
with tempfile.TemporaryDirectory() as temporary:
    iconset = Path(temporary) / "Jarvis.iconset"
    iconset.mkdir()
    for size in (16, 32, 128, 256, 512):
        for scale in (1, 2):
            name = f"icon_{size}x{size}" + ("@2x" if scale == 2 else "") + ".png"
            subprocess.run(["sips", "-z", str(size * scale), str(size * scale), str(root / "assets/icon.png"),
                            "--out", str(iconset / name)], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(resources / "Jarvis.icns")], check=True)
plist.write_bytes(plistlib.dumps(info))
(output / "Contents/MacOS/Electron").rename(output / "Contents/MacOS/JARVIS")
identity = os.environ.get("JARVIS_MAC_SIGN_IDENTITY") or "-"
subprocess.run(["codesign", "--force", "--deep", "--sign", identity, str(output)], check=True)
subprocess.run(["codesign", "--verify", "--deep", "--strict", str(output)], check=True)
print("Packaged:", output)
