"""Offline Kokoro worker. JSON lines on stdio; no network or credentials."""
import json
import os
import queue
import sys
import threading
import time
import wave
from pathlib import Path

import numpy as np
import sherpa_onnx


def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


model = Path(sys.argv[1])
work = queue.Queue()
epoch = 0


def read_commands():
    global epoch
    for line in sys.stdin:
        try:
            command = json.loads(line)
            if command.get('action') == 'cancel':
                epoch += 1
            elif command.get('action') == 'synthesize':
                work.put((epoch, command))
        except (ValueError, TypeError):
            pass
    epoch += 1
    work.put(None)


threading.Thread(target=read_commands, daemon=True).start()
try:
    config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=str(model / 'model.onnx'), voices=str(model / 'voices.bin'),
                tokens=str(model / 'tokens.txt'), data_dir=str(model / 'espeak-ng-data'),
                lexicon=','.join(str(model / name) for name in ('lexicon-us-en.txt', 'lexicon-zh.txt')),
                dict_dir=str(model / 'dict'),
            ), num_threads=2, provider='cpu', debug=False,
        ), max_num_sentences=1,
        rule_fsts=','.join(str(p) for p in sorted(model.glob('*.fst'))),
    )
    if not config.validate():
        raise ValueError('Invalid model files')
    engine = sherpa_onnx.OfflineTts(config)
    emit({'type': 'ready', 'sampleRate': engine.sample_rate, 'speakers': engine.num_speakers})
except Exception:
    emit({'type': 'fatal', 'error': '本地男声模型加载失败，请重新安装语音组件。'})
    sys.exit(1)

while True:
    item = work.get()
    if item is None:
        break
    generation, command = item
    request_id, target = command.get('id'), Path(command['file'])
    if generation != epoch:
        emit({'id': request_id, 'cancelled': True})
        continue
    started = time.monotonic()
    try:
        text = command['text']
        sid, speed = int(command['sid']), float(command['speed'])
        if not isinstance(text, str) or not 0 < len(text) <= 4000 or sid not in (58, 59, 65) or not .7 <= speed <= 1.4:
            raise ValueError('Invalid speech request')
        audio = engine.generate(text, sid=sid, speed=speed,
                                callback=lambda *_: int(generation == epoch))
        if generation != epoch:
            emit({'id': request_id, 'cancelled': True})
            continue
        samples = np.asarray(audio.samples)
        if not len(samples) or not np.isfinite(samples).all():
            raise ValueError('Empty audio')
        with target.open('wb') as handle:
            os.chmod(target, 0o600)
            with wave.open(handle, 'wb') as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(audio.sample_rate)
                wav.writeframes((np.clip(samples, -1, 1) * 32767).astype('<i2').tobytes())
        if generation != epoch:
            target.unlink(missing_ok=True)
            emit({'id': request_id, 'cancelled': True})
        else:
            emit({'id': request_id, 'file': str(target), 'seconds': len(samples) / audio.sample_rate,
                  'synthesisMs': round((time.monotonic() - started) * 1000)})
    except Exception:
        target.unlink(missing_ok=True)
        emit({'id': request_id, 'error': '本地男声合成失败，可在设置中切换系统声音后重试。'})
