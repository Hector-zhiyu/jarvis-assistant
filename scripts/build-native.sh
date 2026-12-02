#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
signing_identity="${JARVIS_MAC_SIGN_IDENTITY:--}"
swiftc -file-prefix-map "$PWD"=. -debug-prefix-map "$PWD"=. native/speech.swift -o native/jarvis-speech -framework Speech -framework AVFoundation -framework PDFKit -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker native/Info.plist
codesign --force --sign "$signing_identity" native/jarvis-speech

swiftc -file-prefix-map "$PWD"=. -debug-prefix-map "$PWD"=. -parse-as-library -O native/mac-tools.swift native/wechat-files.swift -o native/jarvis-mac-tools -framework EventKit -framework CoreServices -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker native/mac-tools.Info.plist
codesign --force --sign "$signing_identity" native/jarvis-mac-tools

swiftc -file-prefix-map "$PWD"=. -debug-prefix-map "$PWD"=. -parse-as-library -O native/desktop-control.swift -o native/jarvis-desktop-control -framework AppKit -framework ApplicationServices
codesign --force --sign "$signing_identity" --identifier org.jarvisassistant.mac.desktop-control native/jarvis-desktop-control
