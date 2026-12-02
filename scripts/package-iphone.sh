#!/bin/bash
# Build an iPhone device package for the recipient to sign with their own Apple team.
set -euo pipefail
cd "$(dirname "$0")/.."
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
mkdir -p dist "$staging/Payload"
xcodebuild -quiet -project ios/Jarvis.xcodeproj -scheme Jarvis \
  -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' \
  -derivedDataPath "$staging/build" CODE_SIGNING_ALLOWED=NO \
  JARVIS_BUNDLE_ID=org.example.jarvisassistant DEVELOPMENT_TEAM= JARVIS_RELAY_ORIGIN= \
  JARVIS_PUSH_ENABLED=NO DEBUG_INFORMATION_FORMAT=dwarf \
  SWIFT_SERIALIZE_DEBUGGING_OPTIONS=NO \
  "OTHER_SWIFT_FLAGS=\$(inherited) -file-prefix-map \"$PWD\"=. -debug-prefix-map \"$PWD\"=." build
app="$staging/Payload/Jarvis.app"
ditto --norsrc --noextattr --noacl "$staging/build/Build/Products/Release-iphoneos/Jarvis.app" "$app"
# Release builds outside an Xcode archive can retain linker paths in debug symbols.
xcrun strip -S "$app/Jarvis" "$app/PlugIns/JarvisCompanionWidget.appex/JarvisCompanionWidget"
python3 - "$app" dist/JARVIS-iPhone.ipa <<'PY'
from pathlib import Path
import plistlib
import sys
import zipfile
app, output = map(Path, sys.argv[1:])
extensions = list(app.glob('PlugIns/*.appex'))
if len(extensions) != 1:
    sys.exit("Missing the companion extension.")
for bundle in [app, *extensions]:
    info = plistlib.loads((bundle / 'Info.plist').read_bytes())
    expected = 'org.example.jarvisassistant' + ('.companion' if bundle != app else '')
    if info['CFBundleIdentifier'] != expected or info.get('JarvisRelayOrigin'):
        sys.exit("Unexpected release bundle configuration.")
if any(app.rglob('*.mobileprovision')) or any(app.rglob('_CodeSignature')):
    sys.exit("The public device package must be unsigned.")
with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive:
    for path in sorted(app.rglob('*')):
        if path.is_file():
            blob = path.read_bytes()
            if b"/var/folders/" in blob or str(Path.home()).encode() + b"/" in blob:
                sys.exit(f"Local build path detected in {path.name}")
            archive.write(path, path.relative_to(app.parent.parent))
print(output)
PY
