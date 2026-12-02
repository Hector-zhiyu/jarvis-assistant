'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { redactMemoryCredentials } = require('./memory-store.cjs');
const { writeJSON } = require('./core.cjs');

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const SOURCES = {
  mail: { interval: MINUTE, overlap: 10 * MINUTE, maxAge: DAY, maxBackoff: 15 * MINUTE },
};
const ADDRESS = /^[^\s@<>(),;:"\\\[\]\p{C}]+@[^\s@<>(),;:"\\\[\]\p{C}]+\.[^\s@<>(),;:"\\\[\]\p{C}]+$/u;

function bareAddress(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length <= 254 && ADDRESS.test(trimmed) ? trimmed.toLowerCase() : '';
}

function mailSender(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[\r\n]/.test(value)) return '';
  const from = /^(?:"(?:[^"\\]|\\.)*"|[^<>"@,;]*)\s*<([^<>]+)>$/.exec(value.trim());
  return bareAddress(from?.[1] || value);
}

function iso(time) {
  return new Date(time).toISOString();
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}


function mailEvent(item, senders) {
  const sender = mailSender(item?.sender);
  if (!senders.has(sender) || item.read !== false) return null;
  const internetId = item.internetMessageId;
  const messageId = item.messageId;
  const key = typeof internetId === 'string' && internetId.length <= 1000 && internetId.trim()
    ? `internet:${internetId.trim()}`
    : typeof messageId === 'string' && /^[1-9]\d{0,19}$/.test(messageId) ? `local:${messageId}:${item.receivedAt}` : '';
  if (!key) return null;
  return { id: `mail:${hash(`${sender}\0${key}`)}`, kind: 'mail', title: '关注邮件', body: '收件箱有一封来自关注地址的未读邮件。',
    speak: '有一封新的关注邮件。', urgent: true, at: item.receivedAt, target: 'mail', sender };
}

function freshState(key = '', startedAt = 0) {
  return { key, startedAt, state: key ? 'waiting' : 'disabled', running: false,
    nextAttempt: startedAt, lastSuccess: null, failures: 0, error: null, truncated: false, seen: new Map() };
}

function readCursors(filename) {
  const cursors = {};
  if (!filename) return cursors;
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size > 2048) return cursors;
    const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    for (const kind of Object.keys(SOURCES)) {
      const cursor = data?.[kind];
      if (!/^[\da-f]{64}$/.test(cursor?.scope) || !Number.isSafeInteger(cursor.at) ||
          !Number.isSafeInteger(cursor.startedAt) || cursor.startedAt < 0 || cursor.startedAt > cursor.at) continue;
      cursors[kind] = { scope: cursor.scope, at: cursor.at, startedAt: cursor.startedAt };
    }
  } catch { /* A missing or invalid cursor starts a fresh baseline. */ }
  return cursors;
}

function scanError(kind, cause, timedOut) {
  if (timedOut || cause?.code === 'MAC_TIMEOUT') return { code: 'SOURCE_TIMEOUT', message: '读取来源超时，将自动重试。' };
  if (cause?.code === 'MAIL_APP_NOT_RUNNING') return { code: cause.code, message: '打开 Apple 邮件后可检查关注邮件。' };
  if (['MAIL_PERMISSION_REQUIRED', 'PERMISSION_DENIED'].includes(cause?.code)) {
    return { code: 'MAIL_PERMISSION_REQUIRED', message: '需要在权限设置中授权 JARVIS 访问 Apple 邮件。' };
  }
  return { code: 'MAIL_UNAVAILABLE', message: '暂时无法读取 Apple 邮件收件箱。' };
}

class ProactiveSources {
  constructor({ macTools, dir, now = Date.now } = {}) {
    this.macTools = macTools;
    this.now = now;
    this.sources = { mail: freshState() };
    this.cursorPath = dir && path.join(dir, 'proactive-source-cursors.json');
    this.cursors = readCursors(this.cursorPath);
  }

  status() {
    return Object.fromEntries(Object.entries(this.sources).map(([kind, source]) => [kind, {
      state: source.state,
      lastSuccessAt: source.lastSuccess === null ? null : iso(source.lastSuccess),
      nextAttemptAt: source.key ? iso(source.nextAttempt) : null,
      code: source.error?.code ?? null, error: source.error?.message ?? null, truncated: source.truncated
    }]));
  }

  async poll(settings = {}, { signal } = {}) {
    if (signal?.aborted) return [];
    const now = Number(this.now());
    const senders = new Set((settings.enabled === true && Array.isArray(settings.mailSenders) ? settings.mailSenders : []).map(bareAddress).filter(Boolean));
    const mailKey = senders.size ? hash(`mail\0${[...senders].sort().join('\n')}`) : '';
    const plan = [
      this.#pollSource('mail', mailKey, now, signal, async ({ since, until, signal }) => {
        const data = await this.macTools.execute('mac_mail_search', { start: since, end: until, mailbox: 'inbox', limit: 100, readWithoutPrompt: true }, { signal });
        return { events: data.items.map(item => mailEvent(item, senders)).filter(Boolean), truncated: data.truncated };
      }),
    ];
    const events = (await Promise.all(plan)).flat();
    return signal?.aborted ? [] : events.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }

  #saveCursor(kind, value) {
    if (!this.cursorPath) return;
    if (value) this.cursors[kind] = value;
    else if (!Object.hasOwn(this.cursors, kind)) return;
    else delete this.cursors[kind];
    try { writeJSON(this.cursorPath, this.cursors); } catch { /* Polling can continue in memory. */ }
  }

  async #pollSource(kind, key, now, inputSignal, read) {
    if (!key) this.#saveCursor(kind, null);
    if (this.sources[kind].key !== key) {
      const saved = this.cursors[kind];
      const resume = key && saved?.scope === key && saved.at <= now;
      const source = freshState(key, resume ? saved.startedAt : now);
      if (resume) source.lastSuccess = saved.at;
      else this.#saveCursor(kind, null);
      this.sources[kind] = source;
    }
    const source = this.sources[kind];
    if (!key || source.running || now < source.nextAttempt) return [];

    const timing = SOURCES[kind];
    const since = Math.max(source.startedAt, now - timing.maxAge, (source.lastSuccess ?? source.startedAt) - timing.overlap);
    const timeout = AbortSignal.timeout(8000);
    const signal = inputSignal ? AbortSignal.any([inputSignal, timeout]) : timeout;
    source.running = true;
    try {
      const { events, truncated } = await read({ since: iso(Math.min(since, now - 1)), until: iso(now), signal });
      signal.throwIfAborted();
      if (this.sources[kind] !== source) return [];
      for (const [id, at] of source.seen) if (at < since) source.seen.delete(id);
      const fresh = [];
      for (const event of events) {
        const at = Date.parse(event.at);
        if (!Number.isFinite(at) || at < since || at >= now || source.seen.has(event.id)) continue;
        source.seen.set(event.id, at);
        fresh.push({ ...event, at: iso(at) });
      }
      source.state = 'ready';
      source.lastSuccess = now;
      source.nextAttempt = now + timing.interval;
      source.failures = 0;
      source.error = null;
      source.truncated = truncated === true;
      this.#saveCursor(kind, { at: now, scope: key, startedAt: source.startedAt });
      return fresh;
    } catch (error) {
      if (!inputSignal?.aborted && this.sources[kind] === source) {
        source.state = 'unavailable';
        source.error = scanError(kind, error, timeout.aborted);
        source.failures = Math.min(source.failures + 1, 10);
        source.nextAttempt = now + Math.min(timing.interval * 2 ** source.failures, timing.maxBackoff);
      }
      return [];
    } finally {
      source.running = false;
    }
  }
}

module.exports = { ProactiveSources };
