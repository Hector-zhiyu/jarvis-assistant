const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { CONFIG_DIR: ROOT } = require('./config.cjs');
const MODEL = 'sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20';
const MODEL_FILES = ['encoder', 'decoder', 'joiner'].map(name => `${name}-epoch-13-avg-2-chunk-16-left-64.onnx`)
  .concat(['tokens.txt', 'jarvis-keywords.txt', 'jarvis-install.json']);
const MAX_PCM_BYTES = 16000;
const MAX_QUEUE_BYTES = 48000;
const cancelled = () => new Error('本地唤醒已停止。');

class WakeWord {
  constructor({ emit = () => {}, root = ROOT, spawnWorker = spawn, readyTimeoutMs = 20000 } = {}) {
    this.emit = emit;
    this.root = root;
    this.spawnWorker = spawnWorker;
    this.readyTimeoutMs = readyTimeoutMs;
    this.run = null;
    this.stopping = null;
    this.epoch = 0;
  }

  status() {
    const python = path.join(this.root, 'wake-runtime/bin/python');
    const model = path.join(this.root, 'wake-models', MODEL);
    const installed = [python, ...MODEL_FILES.map(name => path.join(model, name))].every(file => {
      try { return fs.statSync(file).isFile(); } catch { return false; }
    });
    return { installed, available: installed, running: !!this.run, ready: !!this.run?.ready,
      offline: true, sampleRate: 16000, engine: 'sherpa-onnx', python, model };
  }

  start() {
    if (this.run) return this.run.promise;
    if (this.stopping) {
      const epoch = this.epoch;
      return this.stopping.then(() => {
        if (epoch !== this.epoch) throw cancelled();
        return this.start();
      });
    }
    const info = this.status();
    if (!info.installed) return Promise.reject(new Error('本地唤醒组件未安装，请运行 bash scripts/setup-wake.sh。'));
    const run = { ready: false, buffer: '', child: null };
    run.promise = new Promise((resolve, reject) => { run.resolve = resolve; run.reject = reject; });
    this.run = run;
    const fail = message => {
      if (this.run !== run) return;
      run.reject(new Error(message));
      this.emit({ type: 'error', error: message });
      this.stop().catch(() => {});
    };
    try {
      run.child = this.spawnWorker(info.python, ['-I', '-u', path.join(__dirname, '../native/wake_word.py'), info.model], {
        stdio: ['pipe', 'pipe', 'pipe'],
        // Inference has no API keys, cloud endpoints, or networking code.
        env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', PYTHONUNBUFFERED: '1',
          PYTHONNOUSERSITE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' }
      });
      const child = run.child;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => {
        if (this.run !== run) return;
        run.buffer += data.toString('utf8');
        if (run.buffer.length > 65536) return fail('本地唤醒引擎返回了过大的消息。');
        let newline;
        while ((newline = run.buffer.indexOf('\n')) !== -1 && this.run === run) {
          const line = run.buffer.slice(0, newline);
          run.buffer = run.buffer.slice(newline + 1);
          let event;
          try { event = JSON.parse(line); } catch { return fail('本地唤醒引擎返回了无效消息。'); }
          if (!event || typeof event !== 'object') return fail('本地唤醒引擎返回了无效消息。');
          if (event.type === 'ready' && !run.ready) {
            clearTimeout(run.timer);
            run.ready = true;
            run.resolve(this.status());
            this.emit({ type: 'ready', offline: true, sampleRate: 16000 });
          } else if (event.type === 'detected' && run.ready && event.keyword === '贾维斯') {
            this.emit({ type: 'detected', keyword: '贾维斯', audioSeconds: event.audioSeconds,
              ...(typeof event.phrase === 'string' && event.phrase.length <= 80 ? { phrase: event.phrase } : {}) });
          } else if (event.type === 'error') {
            fail('本地唤醒引擎处理失败，请重新启动唤醒或重新安装组件。');
          }
        }
      });
      child.stderr.on('data', () => {}); // Native diagnostics may contain local paths.
      child.stdin.on('error', () => fail('本地唤醒音频通道已断开。'));
      child.on('error', () => fail('本地唤醒引擎无法启动。'));
      child.on('close', () => {
        if (this.run !== run) return;
        clearTimeout(run.timer);
        this.run = null;
        run.reject(new Error('本地唤醒引擎已退出。'));
        this.emit({ type: 'error', error: '本地唤醒引擎已退出，请重新启动唤醒。' });
      });
      run.timer = setTimeout(() => fail('本地唤醒引擎启动超时。'), this.readyTimeoutMs);
    } catch {
      this.run = null;
      run.reject(new Error('本地唤醒引擎无法启动。'));
      this.emit({ type: 'error', error: '本地唤醒引擎无法启动。' });
    }
    return run.promise;
  }

  feed(pcm) {
    const run = this.run;
    if (!run?.ready || !run.child?.stdin.writable || run.child.stdin.destroyed) return false;
    if (typeof pcm !== 'string' || !pcm.length || pcm.length > 21336 || pcm.length % 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(pcm)) return false;
    const decoded = Buffer.from(pcm, 'base64');
    if (!decoded.length || decoded.length > MAX_PCM_BYTES || decoded.length % 2 || decoded.toString('base64') !== pcm) return false;
    const message = JSON.stringify({ action: 'audio', pcm }) + '\n';
    if (run.child.stdin.writableLength + message.length > MAX_QUEUE_BYTES) {
      this.emit({ type: 'error', error: '本地唤醒音频积压，已停止识别，请重新启动唤醒。' });
      this.stop().catch(() => {});
      return false;
    }
    try {
      // A false write() means the packet WAS accepted; writableLength bounds later writes.
      run.child.stdin.write(message);
      return true;
    } catch {
      this.emit({ type: 'error', error: '本地唤醒音频通道已断开。' });
      this.stop().catch(() => {});
      return false;
    }
  }

  stop() {
    this.epoch++;
    if (this.stopping) return this.stopping;
    const run = this.run;
    this.run = null; // Ignore all stale output immediately, including pending detection.
    if (!run) return Promise.resolve();
    clearTimeout(run.timer);
    run.reject(cancelled());
    const child = run.child;
    if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve();
    let resolveStop;
    const stopping = new Promise(resolve => { resolveStop = resolve; });
    this.stopping = stopping;
    let timer;
    const done = () => {
      clearTimeout(timer);
      if (this.stopping === stopping) this.stopping = null;
      resolveStop();
    };
    child.once('close', done);
    // Discard queued audio instead of finishing inference on it.
    child.stdin.destroy();
    timer = setTimeout(() => child.kill('SIGKILL'), 500);
    timer.unref?.();
    child.kill('SIGTERM');
    return stopping;
  }
}

module.exports = { WakeWord, ROOT, MODEL, MODEL_FILES, MAX_PCM_BYTES, MAX_QUEUE_BYTES };
