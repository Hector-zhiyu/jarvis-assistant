'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { redactMemoryCredentials } = require('./memory-store.cjs');

const DEFAULT_PROACTIVE = Object.freeze({ enabled: true, tasks: true, digestTime: '18:00', quietStart: '22:00',
  quietEnd: '08:00', speech: false, mailSenders: Object.freeze([]), staleHours: 4 });
const KINDS = new Set(['task', 'approval', 'progress', 'reminder', 'mail', 'digest']);
const TASK_KINDS = new Set(['task', 'approval', 'progress', 'reminder']);
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NORMAL_COOLDOWN = 2 * 60 * 1000;
const URGENT_COOLDOWN = 60 * 1000;
const MAX_HISTORY = 100;
const MAX_SEEN = 4096;
const MAX_FILE = 1024 * 1024;
const MAIL_TITLE = '关注的发件人有新邮件';
const MAIL_BODY = '请打开邮件应用查看。';

function normalizeSender(address) {
  if (typeof address !== 'string' || address.length > 254) return '';
  const value = address.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value) ? value : '';
}

function normalizeProactive(patch = {}, previous = {}) {
  const choose = (key, validate) => [patch?.[key], previous?.[key], DEFAULT_PROACTIVE[key]].find(validate);
  const time = key => choose(key, value => typeof value === 'string' && (CLOCK.test(value) || (key === 'digestTime' && value === '')));
  const bool = key => choose(key, value => typeof value === 'boolean');
  return {
    enabled: bool('enabled'), tasks: bool('tasks'), digestTime: time('digestTime'), quietStart: time('quietStart'),
    quietEnd: time('quietEnd'), speech: bool('speech'),
    mailSenders: [...new Set(choose('mailSenders', Array.isArray).slice(0, 64).map(normalizeSender).filter(Boolean))].slice(0, 32),
    staleHours: choose('staleHours', value => Number.isFinite(value) && value >= 1 && value <= 72)
  };
}

const hash = value => createHash('sha256').update(value).digest('hex');
const redact = value => redactMemoryCredentials(value);
const plain = (value, limit) => typeof value === 'string' ? redact(value.toWellFormed()
  .replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, ''))
  .replace(/\s+/g, ' ').trim().slice(0, limit).toWellFormed() : '';
const protectedReference = (value, pattern) => typeof value === 'string' && pattern.test(value) && redact(value) === value;
const SOURCE_ID = /^[a-z][a-z0-9_-]{0,24}:[A-Za-z0-9][A-Za-z0-9:._/@+%-]{0,174}$/i;
const TARGET = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,119}$/;
const timestamp = value => value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : value;

function normalizeEvent(value, now, stored = false) {
  if (!value || !KINDS.has(value.kind) || !protectedReference(value.id, SOURCE_ID)) return null;
  const { kind } = value;
  const mail = kind === 'mail';
  if (stored && mail && !/^mail:[a-f0-9]{32}$/.test(value.id)) return null;
  const title = mail ? MAIL_TITLE : plain(value.title, 96);
  if (!title) return null;
  const candidate = timestamp(value.at);
  const at = Number.isFinite(candidate) && candidate > 0 && candidate <= now ? candidate : now;
  const target = !mail && protectedReference(value.target, TARGET) && !/^(?:https?|file):/i.test(value.target) ? value.target : '';
  return {
    id: mail && !stored ? `mail:${hash(value.id).slice(0, 32)}` : value.id, kind, title,
    body: mail ? MAIL_BODY : plain(value.body, 240), at: new Date(at).toISOString(),
    ...(kind === 'approval' || kind === 'reminder' || (TASK_KINDS.has(kind) && value.urgent === true) ? { urgent: true } : {}),
    ...(target ? { target } : {})
  };
}

function isEnabled(kind, config) {
  if (!config.enabled) return false;
  if (kind === 'mail') return config.mailSenders.length > 0;
  if (kind === 'digest') return config.digestTime !== '';
  if (kind === 'reminder') return true;
  return config.tasks;
}

function currentMode(mode, config, now) {
  const date = new Date(now);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const { quietStart: start, quietEnd: end } = config;
  const scheduledQuiet = start < end ? clock >= start && clock < end : start > end && (clock >= start || clock < end);
  if (mode === 'quiet' || scheduledQuiet) return 'quiet';
  return mode === 'focus' ? 'focus' : 'normal';
}

function readState(file, now) {
  const blank = { version: 1, lastAlert: null, lastUrgent: null, entries: [], seen: [] };
  let raw;
  try {
    if (fs.statSync(file).size > MAX_FILE) return blank;
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return blank; }
  if (raw?.version !== 1) return blank;
  const time = value => Number.isFinite(value) && value <= now && value > 0 ? value : null;
  const entries = (Array.isArray(raw.entries) ? raw.entries.slice(-MAX_HISTORY) : []).flatMap(entry => {
    const event = normalizeEvent(entry?.event, now, true);
    const savedAt = time(entry?.savedAt);
    return event && savedAt !== null && now - savedAt <= 14 * DAY ? [{ event, savedAt, pending: entry.pending === true }] : [];
  });
  const seen = (Array.isArray(raw.seen) ? raw.seen.slice(-MAX_SEEN) : []).filter(item => Array.isArray(item)
    && /^[a-f0-9]{64}$/.test(item[0]) && time(item[1]) !== null && now - item[1] <= 30 * DAY);
  return { ...blank, entries, seen, lastAlert: time(raw.lastAlert), lastUrgent: time(raw.lastUrgent) };
}

class ProactiveButler {
  constructor({ dir, notify, now = Date.now }) {
    this.file = path.join(dir, 'proactive.json');
    this.notify = notify;
    this.now = () => Number(now());
    this.state = readState(this.file, this.now());
  }

  save(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    this.state = state;
  }

  recent(limit = 30) {
    const size = Number.isFinite(limit) ? Math.max(0, Math.min(MAX_HISTORY, Math.floor(limit))) : 30;
    const now = this.now();
    return this.state.entries.filter(entry => now - entry.savedAt <= 14 * DAY).reverse()
      .sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at)).slice(0, size).map(entry => ({ ...entry.event }));
  }

  seen(key, now) {
    return this.state.seen.some(([id, at]) => id === key && now - at <= 30 * DAY);
  }

  pending(config, now) {
    return this.state.entries.filter(entry => entry.pending && now - entry.savedAt <= DAY && isEnabled(entry.event.kind, config));
  }

  cooledDown(now, urgent = false) {
    const last = urgent ? this.state.lastUrgent : this.state.lastAlert;
    return last === null || now < last || now - last >= (urgent ? URGENT_COOLDOWN : NORMAL_COOLDOWN);
  }

  deliver(event, previous, committed) {
    // Store the event and dedupe key before the external side effect, even if JARVIS restarts.
    this.save(committed);
    try { if (this.notify({ ...event }) !== false) return true; } catch { /* keep it available for a later summary */ }
    this.save(previous);
    return false;
  }

  publish(value, settings, mode = 'normal') {
    const now = this.now();
    const config = normalizeProactive(settings);
    const event = normalizeEvent(value, now);
    if (!event) return { status: 'invalid' };
    if (!isEnabled(event.kind, config) || (event.kind === 'mail' && value.sender !== undefined
      && !config.mailSenders.includes(normalizeSender(value.sender)))) return { status: 'disabled' };
    const key = hash(value.id);
    if (this.seen(key, now)) return { status: 'duplicate' };

    const state = this.state;
    const entry = { event, savedAt: now, pending: true };
    const queued = { ...state, entries: [...state.entries.filter(item => now - item.savedAt <= 14 * DAY), entry].slice(-MAX_HISTORY),
      seen: [...state.seen.filter(([, at]) => now - at <= 30 * DAY), [key, now]].slice(-MAX_SEEN) };
    const effective = currentMode(mode, config, now);
    const urgent = event.urgent === true;
    if (effective === 'quiet' || (effective === 'focus' && !urgent) || !this.cooledDown(now, urgent)
      || (!urgent && this.pending(config, now).length)) {
      this.save(queued);
      return { status: 'queued', event: { ...event } };
    }
    const allowedSpeech = config.speech || (value.forceSpeech === true && (TASK_KINDS.has(event.kind)));
    const speakText = allowedSpeech && effective === 'normal' ? plain(value.speak, 160) : '';
    const speak = speakText && (event.kind === 'mail' ? `${MAIL_TITLE}。${MAIL_BODY}` : speakText);
    const delivered = this.deliver({ ...event, ...(speak ? { speak } : {}) }, queued, { ...queued, lastAlert: now,
      lastUrgent: urgent ? now : state.lastUrgent, entries: [...queued.entries.slice(0, -1), { ...entry, pending: false }] });
    return { status: delivered ? 'delivered' : 'queued', event: { ...event } };
  }

  flush(settings, mode = 'normal') {
    const now = this.now();
    const config = normalizeProactive(settings);
    if (!config.enabled || currentMode(mode, config, now) !== 'normal' || !this.cooledDown(now)) return null;
    const pending = this.pending(config, now);
    if (!pending.length) return null;
    const labels = { task: '任务', approval: '审批', progress: '进度', reminder: '提醒事项', mail: '邮件', digest: '简报' };
    const parts = [...KINDS].map(kind => [kind, pending.filter(entry => entry.event.kind === kind).length])
      .filter(([, count]) => count > 0).map(([kind, count]) => `${labels[kind]} ${count} 条`);
    const event = { id: `backlog:${now}`, kind: 'digest', title: `${pending.length} 条动态待查看`,
      body: `${parts.join('、')}。可在提醒历史查看。`, at: new Date(now).toISOString() };
    const selected = new Set(pending);
    const state = this.state;
    const delivered = this.deliver({ ...event, ...(config.speech ? { speak: `你有 ${pending.length} 条新动态，可在提醒历史查看。` } : {}) },
      state, { ...state, lastAlert: now, entries: state.entries.map(entry => selected.has(entry) ? { ...entry, pending: false } : entry) });
    return { status: delivered ? 'delivered' : 'queued', event };
  }

  dueDigest(settings) {
    const config = normalizeProactive(settings);
    if (!isEnabled('digest', config)) return null;
    const now = this.now();
    const date = new Date(now);
    const today = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const [hours, minutes] = config.digestTime.split(':').map(Number);
    const scheduled = date.setHours(hours, minutes, 0, 0);
    if (now < scheduled || now - scheduled >= config.staleHours * HOUR || this.seen(hash(`digest:${today}`), now)) return null;
    return today;
  }
}

module.exports = { ProactiveButler, normalizeProactive, DEFAULT_PROACTIVE };
