#!/usr/bin/env python3
"""Offline KWS: JSON lines in, metadata out; never records or uploads microphone audio."""
import base64
import binascii
import json
import os
import sys
import tempfile
from pathlib import Path

SAMPLE_RATE = 16000
MAX_PCM_BYTES = 16000  # At most 500 ms per message.
MAX_LINE_BYTES = 22000
COOLDOWN_SAMPLES = SAMPLE_RATE * 2
KEYWORD_VERSION = 2
KEYWORDS = ['贾维斯', '贾威斯', '加维斯', 'HI JARVIS', '嗨 JARVIS', '嗨贾维斯']
THRESHOLDS = [0.25, 0.45, 0.45, 0.25, 0.25, 0.25]
LABELS = ['贾维斯', '贾维斯', '贾维斯', 'Hi_Jarvis', '嗨_Jarvis', '嗨贾维斯']


def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def atomic_write(file, content):
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=file.parent,
                                     prefix=file.name + '.', delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
            os.replace(temporary, file)
        finally:
            temporary.unlink(missing_ok=True)


def ensure_keywords(model):
    """Upgrade installed keyword data locally, once; preserve originals for rollback."""
    marker = model / 'jarvis-install.json'
    keyword_file = model / 'jarvis-keywords.txt'
    try:
        metadata = json.loads(marker.read_text(encoding='utf-8'))
    except (FileNotFoundError, ValueError):
        metadata = {}
    if not isinstance(metadata, dict):
        metadata = {}
    version = metadata.get('keywordVersion', 0)
    if isinstance(version, int) and version >= KEYWORD_VERSION and keyword_file.is_file():
        return

    import sherpa_onnx
    tokens = sherpa_onnx.text2token(KEYWORDS, tokens=str(model / 'tokens.txt'),
                                   tokens_type='phone+ppinyin', lexicon=str(model / 'en.phone'))
    if len(tokens) != len(KEYWORDS) or not all(tokens):
        raise ValueError('Keyword tokenization failed')
    lines = [' '.join(word) + f' :1.5 #{threshold} @{label}'
             for word, threshold, label in zip(tokens, THRESHOLDS, LABELS)]
    for file in (keyword_file, marker):
        if file.is_file():
            try:
                with file.with_name(file.name + '.pre-v2').open('x', encoding='utf-8') as backup:
                    backup.write(file.read_text(encoding='utf-8'))
            except FileExistsError:
                pass
    atomic_write(keyword_file, '\n'.join(lines) + '\n')
    metadata.update(version=2, keywordVersion=KEYWORD_VERSION,
                    keywords=KEYWORDS, thresholds=THRESHOLDS)
    atomic_write(marker, json.dumps(metadata, ensure_ascii=False, indent=2) + '\n')


def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--configure':
        ensure_keywords(Path(sys.argv[2]))
        emit({'type': 'configured', 'keywordVersion': KEYWORD_VERSION})
        return
    import numpy as np
    import sherpa_onnx

    model = Path(sys.argv[1])
    ensure_keywords(model)
    suffix = 'epoch-13-avg-2-chunk-16-left-64.onnx'
    spotter = sherpa_onnx.KeywordSpotter(
        tokens=str(model / 'tokens.txt'),
        encoder=str(model / f'encoder-{suffix}'),
        decoder=str(model / f'decoder-{suffix}'),
        joiner=str(model / f'joiner-{suffix}'),
        keywords_file=str(model / 'jarvis-keywords.txt'),
        num_threads=1, sample_rate=SAMPLE_RATE,
        # 16 paths recovered Mandarin greeting+name samples that 4/8 paths missed.
        max_active_paths=16,
        keywords_score=1.5, keywords_threshold=0.25,
        num_trailing_blanks=1, provider='cpu',
    )
    stream = spotter.create_stream()
    sample_count = 0
    next_detection = 0
    emit({'type': 'ready', 'sampleRate': SAMPLE_RATE, 'engine': 'sherpa-onnx', 'offline': True})
    while True:
        raw = sys.stdin.buffer.readline(MAX_LINE_BYTES + 1)
        if not raw:
            return
        if len(raw) > MAX_LINE_BYTES or not raw.endswith(b'\n'):
            raise ValueError('Invalid or oversized wake audio message')
        try:
            message = json.loads(raw)
            if not isinstance(message, dict) or message.get('action') != 'audio':
                raise ValueError('Expected audio action')
            encoded = message.get('pcm')
            if not isinstance(encoded, str) or len(encoded) > 21336:
                raise ValueError('Invalid PCM payload')
            pcm = base64.b64decode(encoded, validate=True)
            if not pcm or len(pcm) > MAX_PCM_BYTES or len(pcm) % 2:
                raise ValueError('Expected 1–8000 mono PCM16 samples')
        except (ValueError, TypeError, binascii.Error):
            emit({'type': 'error', 'error': '本地唤醒收到无效音频。'})
            continue
        samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
        sample_count += len(samples)
        stream.accept_waveform(SAMPLE_RATE, samples)
        while spotter.is_ready(stream):
            spotter.decode_stream(stream)
            keyword = spotter.get_result(stream)
            if keyword:
                spotter.reset_stream(stream)
                if sample_count >= next_detection:
                    next_detection = sample_count + COOLDOWN_SAMPLES
                    # Threshold belongs to acoustic decoding, not a calibrated probability.
                    emit({'type': 'detected', 'keyword': '贾维斯',
                          'phrase': keyword.replace('_', ' '),
                          'audioSeconds': sample_count / SAMPLE_RATE})


if __name__ == '__main__':
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    except Exception:
        # Do not echo payloads, local paths, or model debug output to the UI.
        emit({'type': 'error', 'error': '本地唤醒引擎启动或处理失败，请重新安装唤醒组件。'})
        sys.exit(1)
