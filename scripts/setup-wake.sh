#!/bin/bash
set -euo pipefail
command -v uv >/dev/null || { echo '请先安装 uv，再运行此命令。'; exit 1; }
wake_root="$HOME/Library/Application Support/Jarvis Assistant"
model_name='sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20'
model_root="$wake_root/wake-models"
model="$model_root/$model_name"
archive="$model_root/$model_name.tar.bz2"
# GitHub release asset digest, https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/kws-models
expected='68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6'
mkdir -p "$model_root"
if [ ! -x "$wake_root/wake-runtime/bin/python" ]; then
  uv venv "$wake_root/wake-runtime" --python 3.12.13
fi
uv pip install --python "$wake_root/wake-runtime/bin/python" \
  'sherpa-onnx==1.13.8' 'sherpa-onnx-core==1.13.8' 'numpy==2.4.4' 'pypinyin==0.55.0' 'sentencepiece==0.2.1'
if [ ! -f "$archive" ]; then
  curl -fL --retry 3 --continue-at - --connect-timeout 20 --max-time 900 \
    -o "$archive.partial" "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/$model_name.tar.bz2"
  [ "$(shasum -a 256 "$archive.partial" | cut -d ' ' -f 1)" = "$expected" ] || { echo '唤醒模型校验失败，未安装。'; exit 1; }
  mv "$archive.partial" "$archive"
fi
[ "$(shasum -a 256 "$archive" | cut -d ' ' -f 1)" = "$expected" ] || { echo '唤醒模型校验失败，未安装。'; exit 1; }
"$wake_root/wake-runtime/bin/python" - "$archive" "$model_root" "$model" <<'PY'
import json, sys, tarfile
from pathlib import Path
archive, destination, model = sys.argv[1:]
with tarfile.open(archive) as source:
    source.extractall(destination, filter='data')
model = Path(model)
marker = model / 'jarvis-install.json'
if not marker.exists():
    marker.write_text(json.dumps({
        'version': 1, 'sherpaOnnx': '1.13.8', 'numpy': '2.4.4', 'model': model.name,
        'archiveSha256': '68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6'
    }, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
PY
# The worker configures/upgrades keywords atomically before model verification.
# This uses only the installed lexicon and vocabulary; no microphone is used.
script_root="$(cd "$(dirname "$0")/.." && pwd)"
"$wake_root/wake-runtime/bin/python" "$script_root/native/wake_word.py" "$model" </dev/null
echo '本地「贾维斯」唤醒组件已安装。推理只在本机进行，不需要联网。'
