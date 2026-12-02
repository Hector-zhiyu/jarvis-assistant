#!/bin/bash
set -euo pipefail
command -v uv >/dev/null || { echo '请先安装 uv，再运行此命令：https://docs.astral.sh/uv/getting-started/installation/'; exit 1; }
voice_root="$HOME/Library/Application Support/Jarvis Assistant"
model_root="$voice_root/voice-models"
archive="$model_root/kokoro-multi-lang-v1_1.tar.bz2"
expected='a3f4c73d043860e3fd2e5b06f36795eb81de0fc8e8de6df703245edddd87dbad'
mkdir -p "$model_root"
if [ ! -x "$voice_root/voice-runtime/bin/python" ]; then uv venv "$voice_root/voice-runtime" --python 3.12; fi
uv pip install --python "$voice_root/voice-runtime/bin/python" 'sherpa-onnx==1.13.8' 'sherpa-onnx-core==1.13.8' 'numpy==2.4.4'
if [ ! -f "$archive" ]; then
  curl -fL --retry 3 --continue-at - --connect-timeout 20 --max-time 1800 \
    -o "$archive.partial" 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2'
  [ "$(shasum -a 256 "$archive.partial" | cut -d ' ' -f 1)" = "$expected" ] || { echo '模型校验失败，请删除 .partial 文件并重试。'; exit 1; }
  mv "$archive.partial" "$archive"
fi
[ "$(shasum -a 256 "$archive" | cut -d ' ' -f 1)" = "$expected" ] || { echo '模型校验失败。'; exit 1; }
"$voice_root/voice-runtime/bin/python" - "$archive" "$model_root" <<'PY'
import sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    archive.extractall(sys.argv[2], filter='data')
PY
echo '本地中文男声已安装。重启 JARVIS，在系统设置中试听、选择声音。'
