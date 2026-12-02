'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'blocked']);
const STATES = new Set(['queued', 'running', 'approval', ...TERMINAL]);
const ACTIVE = "'queued','running','approval'";
const MAX_ACTIVE_TASKS = 100;
const MAX_DEVICES = 8;
const PAIR_TTL = 5 * 60_000;
const PAIR_ATTEMPTS = 8;
const TASK_DETAILS = `tasks.*, EXISTS (
  SELECT 1 FROM decisions WHERE task_id = tasks.id AND approval_id = json_extract(tasks.approval, '$.id')
) AS decided`;

const apiError = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = value => createHash('sha256').update(value).digest('hex');
const iso = value => new Date(value).toISOString();
const HIDDEN = '[凭据已隐藏]';

function redact(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, HIDDEN)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[A-Z0-9]{16}|[A-Za-z]{2,8}_[a-f0-9]{64}|[a-z]{2}_[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g, HIDDEN)
    .replace(/(\bBearer\s+)[^\s"',;，；。]+/gi, `$1${HIDDEN}`)
    .replace(/((?:\b(?:[A-Za-z]+_)*(?:api[_ -]?key|(?:access[_ -]?)?token|password|passphrase|secret|authorization|cookie)\b|密码|口令|密钥|令牌)\s*(?:[:：=]|(?:是|为|\bis\b)(?!\s*(?:什么|多少|怎么|如何|\b(?:and|or|how|what|why)\b)))\s*)[^\r\n，。；！？]+/gi, `$1${HIDDEN}`)
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, `$1${HIDDEN}@`);
}

function clean(value, limit) {
  return typeof value === 'string' ? redact(value)
    .replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
    .trim().slice(0, limit).toWellFormed() : '';
}

function publicTask(row) {
  return {
    id: row.id, title: row.title, status: row.status, updatedAt: row.updated_at,
    progress: { message: row.progress_message, percent: row.progress_percent },
    summary: row.summary, error: row.error,
    ...(row.approval && !row.decided ? { approval: JSON.parse(row.approval) } : {})
  };
}

class RelayStore {
  constructor({ file, macToken, now = Date.now }) {
    this.macToken = macToken;
    this.now = now;
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.fchmodSync(fd, 0o600); }
      finally { fs.closeSync(fd); }
    }
    this.db = new DatabaseSync(file, { timeout: 2500, enableForeignKeyConstraints: true });
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON');
      this.transaction(() => {
        const version = this.db.prepare('PRAGMA user_version').get().user_version;
        if (version > 3) throw new Error('Relay database version is newer than this server.');
        if (version === 0) this.db.exec(`
          CREATE TABLE pairing (
            slot INTEGER PRIMARY KEY CHECK(slot = 1),
            digest TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE devices (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL,
            paired_at TEXT NOT NULL, revoked_at TEXT, push_token TEXT UNIQUE
          ) STRICT;
          CREATE TABLE mac_state (
            slot INTEGER PRIMARY KEY CHECK(slot = 1),
            last_seen INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE tasks (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
            request_id TEXT NOT NULL, request_hash TEXT NOT NULL, instruction TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            title TEXT NOT NULL, status TEXT NOT NULL,
            progress_message TEXT NOT NULL DEFAULT '', progress_percent REAL NOT NULL DEFAULT 0,
            summary TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', approval TEXT,
            UNIQUE(device_id, request_id)
          ) STRICT;
          CREATE INDEX task_device_updates ON tasks(device_id, updated_at DESC);
          CREATE INDEX task_status_created ON tasks(status, created_at);
          CREATE TABLE decisions (
            id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), approval_id TEXT NOT NULL,
            allowed INTEGER NOT NULL CHECK(allowed IN (0, 1)), acknowledged INTEGER NOT NULL DEFAULT 0,
            UNIQUE(task_id, approval_id)
          ) STRICT;
          CREATE TABLE memories (
            id TEXT PRIMARY KEY, text TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE notifications (
            task_id TEXT NOT NULL REFERENCES tasks(id), event TEXT NOT NULL, scope TEXT NOT NULL,
            expires_at INTEGER NOT NULL, next_attempt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(task_id, event, scope)
          ) STRICT;
          PRAGMA user_version = 1;
        `);
        if (version < 2) this.db.exec(`
          CREATE TABLE artifacts (
            id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
            filename TEXT NOT NULL, media_type TEXT NOT NULL, content_hash TEXT NOT NULL,
            data BLOB NOT NULL, created_at TEXT NOT NULL,
            UNIQUE(task_id, filename)
          ) STRICT;
          PRAGMA user_version = 2;
        `);
        if (version < 3) this.db.exec(`
          CREATE TABLE chat_receipts (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
            request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
            state TEXT NOT NULL, effects TEXT NOT NULL, response TEXT,
            created_at TEXT NOT NULL, UNIQUE(device_id, request_id)
          ) STRICT;
          PRAGMA user_version = 3;
        `);
        this.db.prepare("UPDATE chat_receipts SET state = 'uncertain' WHERE state = 'running'").run();
      });
    } catch (cause) {
      this.db.close();
      throw cause;
    }
  }

  close() { this.db.close(); }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  deviceForToken(token) {
    return this.db.prepare('SELECT id, name FROM devices WHERE token_hash = ? AND revoked_at IS NULL').get(hash(token));
  }

  deviceList() {
    return this.db.prepare('SELECT id, name, paired_at AS pairedAt FROM devices WHERE revoked_at IS NULL ORDER BY paired_at DESC').all();
  }

  revokeDevice(deviceId) {
    this.transaction(() => {
      const result = this.db.prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?), push_token = NULL WHERE id = ?')
        .run(iso(this.now()), deviceId);
      if (!result.changes) throw apiError(404, 'DEVICE_NOT_FOUND', '找不到这台设备。');
      this.db.prepare(`UPDATE tasks SET status = 'cancelled', instruction = NULL, approval = NULL, updated_at = ?
        WHERE device_id = ? AND status IN (${ACTIVE})`).run(iso(this.now()), deviceId);
      this.db.prepare('DELETE FROM notifications WHERE task_id IN (SELECT id FROM tasks WHERE device_id = ?)').run(deviceId);
    });
  }

  pairingDigest(code) { return createHmac('sha256', this.macToken).update(code).digest('hex'); }

  newPairing() {
    return this.transaction(() => {
      if (this.deviceList().length >= MAX_DEVICES) throw apiError(409, 'DEVICE_LIMIT', '已达配对上限，请先移除一台设备。');
      const code = String(randomInt(100_000_000)).padStart(8, '0');
      const expiry = this.now() + PAIR_TTL;
      this.db.prepare('REPLACE INTO pairing (slot, digest, expires_at, attempts) VALUES (1, ?, ?, 0)')
        .run(this.pairingDigest(code), expiry);
      return { code, expiresAt: iso(expiry) };
    });
  }

  pair(code, name) {
    const result = this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM pairing WHERE slot = 1').get();
      if (!row || row.expires_at <= this.now() || row.attempts >= PAIR_ATTEMPTS) return { expired: true };
      const valid = timingSafeEqual(Buffer.from(row.digest, 'hex'), Buffer.from(this.pairingDigest(code), 'hex'));
      if (!valid) {
        this.db.prepare('UPDATE pairing SET attempts = attempts + 1 WHERE slot = 1').run();
        return { wrong: true };
      }
      if (this.deviceList().length >= MAX_DEVICES) throw apiError(409, 'DEVICE_LIMIT', '已达配对上限，请先移除一台设备。');
      const token = `jr_${randomBytes(32).toString('base64url')}`;
      const device = { id: randomUUID(), name };
      this.db.prepare('INSERT INTO devices (id, name, token_hash, paired_at) VALUES (?, ?, ?, ?)')
        .run(device.id, name, hash(token), iso(this.now()));
      this.db.prepare('DELETE FROM pairing WHERE slot = 1').run();
      return { token, device };
    });
    if (result.expired) throw apiError(403, 'PAIRING_CLOSED', '配对码已失效，请在 Mac 上重新生成。');
    if (result.wrong) throw apiError(403, 'WRONG_CODE', '配对码不正确。');
    return result;
  }

  status(device) {
    const lastSeen = this.db.prepare('SELECT last_seen FROM mac_state WHERE slot = 1').get()?.last_seen;
    return { macOnline: lastSeen !== undefined && this.now() - lastSeen < 15_000,
      lastSeenAt: lastSeen === undefined ? null : iso(lastSeen), device };
  }

  createTask(deviceId, requestId, instruction, chatId) {
    const requestHash = hash(instruction);
    return this.transaction(() => {
      const existing = this.db.prepare(`SELECT ${TASK_DETAILS} FROM tasks WHERE device_id = ? AND request_id = ?`).get(deviceId, requestId);
      if (existing) {
        if (existing.request_hash !== requestHash) throw apiError(409, 'REQUEST_CONFLICT', '这个请求编号已有不同内容。');
        if (chatId) this.noteChatEffect(chatId, 'task', publicTask(existing));
        return { task: publicTask(existing), replayed: true };
      }
      const count = this.db.prepare(`SELECT COUNT(*) AS count FROM tasks WHERE status IN (${ACTIVE})`).get().count;
      if (count >= MAX_ACTIVE_TASKS) throw apiError(429, 'QUEUE_FULL', '待处理任务太多，请稍后重试。');
      const id = randomUUID();
      const now = iso(this.now());
      this.db.prepare(`INSERT INTO tasks (id, device_id, request_id, request_hash, instruction, created_at, updated_at, title, status, progress_message)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', '等待 Mac 接收')`)
        .run(id, deviceId, requestId, requestHash, instruction, now, now, instruction.split(/\r?\n/, 1)[0].slice(0, 100).toWellFormed());
      const task = publicTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
      if (chatId) this.noteChatEffect(chatId, 'task', task);
      return { task, replayed: false };
    });
  }

  listTasks(deviceId) {
    return this.db.prepare(`SELECT ${TASK_DETAILS} FROM tasks WHERE device_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 50`)
      .all(deviceId).map(publicTask);
  }

  ownedTask(deviceId, taskId) {
    const task = this.db.prepare(`SELECT ${TASK_DETAILS} FROM tasks WHERE id = ? AND device_id = ?`).get(taskId, deviceId);
    if (!task) throw apiError(404, 'TASK_NOT_FOUND', '找不到这项任务。');
    return task;
  }

  decide(deviceId, taskId, approvalId, allowed) {
    this.transaction(() => {
      const task = this.ownedTask(deviceId, taskId);
      const previous = this.db.prepare('SELECT allowed FROM decisions WHERE task_id = ? AND approval_id = ?').get(taskId, approvalId);
      if (previous?.allowed === Number(allowed)) return;
      if (previous || task.status !== 'approval' || !task.approval || JSON.parse(task.approval).id !== approvalId) {
        throw apiError(409, 'APPROVAL_STALE', '这项确认已处理或失效，请刷新任务。');
      }
      this.db.prepare('INSERT INTO decisions (id, task_id, approval_id, allowed) VALUES (?, ?, ?, ?)')
        .run(randomUUID(), taskId, approvalId, Number(allowed));
      this.db.prepare('DELETE FROM notifications WHERE task_id = ? AND event = ? AND scope = ?').run(taskId, 'approval', approvalId);
    });
  }

  getWork() {
    return this.transaction(() => {
      this.db.prepare('REPLACE INTO mac_state (slot, last_seen) VALUES (1, ?)').run(this.now());
      const tasks = this.db.prepare(`SELECT id, device_id AS deviceId, instruction FROM tasks
        WHERE status IN (${ACTIVE}) ORDER BY created_at, rowid`).all();
      const decisions = this.db.prepare(`
        SELECT d.id, d.task_id AS taskId, d.approval_id AS approvalId, d.allowed
        FROM decisions d JOIN tasks t ON t.id = d.task_id
        WHERE d.acknowledged = 0 AND t.status = 'approval' AND json_extract(t.approval, '$.id') = d.approval_id
        ORDER BY d.rowid
      `).all().map(decision => ({ ...decision, allowed: Boolean(decision.allowed) }));
      return { tasks, decisions };
    });
  }

  updateTasks(updates, acknowledgedDecisionIds, pushEnabled) {
    this.transaction(() => {
      const select = this.db.prepare('SELECT * FROM tasks WHERE id = ?');
      const updateTask = this.db.prepare(`UPDATE tasks SET title = ?, status = ?, progress_message = ?, progress_percent = ?,
        summary = ?, error = ?, approval = ?, updated_at = ?, instruction = CASE WHEN ? THEN NULL ELSE instruction END WHERE id = ?`);
      const insertNotification = this.db.prepare(`INSERT OR IGNORE INTO notifications
        (task_id, event, scope, expires_at, next_attempt) VALUES (?, ?, ?, ?, ?)`);
      const deleteApprovalNotifications = this.db.prepare("DELETE FROM notifications WHERE task_id = ? AND event = 'approval'");
      const ack = this.db.prepare('UPDATE decisions SET acknowledged = 1 WHERE id = ?');
      const now = this.now();
      for (const update of updates) {
        const previous = select.get(update.id);
        if (!previous || TERMINAL.has(previous.status) || (previous.status !== 'queued' && update.status === 'queued')) continue;
        const oldApproval = previous.approval ? JSON.parse(previous.approval) : null;
        const sameApproval = oldApproval && oldApproval.id === update.approval?.id;
        const nextApproval = sameApproval ? previous.approval : update.approval && JSON.stringify(update.approval);
        const { title, status, progress, summary, error } = update;
        if (title === previous.title && status === previous.status && progress.message === previous.progress_message &&
            progress.percent === previous.progress_percent && summary === previous.summary && error === previous.error &&
            nextApproval === previous.approval) continue;
        const terminal = TERMINAL.has(status);
        updateTask.run(title, status, progress.message, progress.percent, summary, error, nextApproval, iso(now),
          Number(terminal), update.id);
        if (!sameApproval) deleteApprovalNotifications.run(update.id);
        if (pushEnabled && (terminal || (update.approval && !sameApproval)) &&
            this.db.prepare('SELECT push_token FROM devices WHERE id = ?').get(previous.device_id)?.push_token) {
          insertNotification.run(update.id, status, update.approval?.id || '', now + 3_600_000, now);
        }
      }
      for (const id of acknowledgedDecisionIds) ack.run(id);
    });
  }

  memories() {
    return this.db.prepare('SELECT id, text, created_at AS createdAt FROM memories ORDER BY created_at DESC, rowid DESC').all();
  }

  addMemory(text, chatId) {
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT id, text, created_at AS createdAt FROM memories WHERE text = ?').get(text);
      if (previous) {
        if (chatId) this.noteChatEffect(chatId, 'memory');
        return previous;
      }
      if (this.db.prepare('SELECT COUNT(*) AS count FROM memories').get().count >= 100) {
        throw apiError(409, 'MEMORY_FULL', '长期记忆已满，请先删除一条。');
      }
      const item = { id: randomUUID(), text, createdAt: iso(this.now()) };
      this.db.prepare('INSERT INTO memories (id, text, created_at) VALUES (?, ?, ?)').run(item.id, item.text, item.createdAt);
      if (chatId) this.noteChatEffect(chatId, 'memory');
      return item;
    });
  }

  deleteMemory(id) { this.db.prepare('DELETE FROM memories WHERE id = ?').run(id); }

  registerPushToken(deviceId, token) {
    this.transaction(() => {
      this.db.prepare('UPDATE devices SET push_token = NULL WHERE push_token = ? AND id <> ?').run(token, deviceId);
      this.db.prepare('UPDATE devices SET push_token = ? WHERE id = ? AND revoked_at IS NULL').run(token, deviceId);
    });
  }

  beginChat(deviceId, requestId, requestHash) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM chat_receipts WHERE device_id = ? AND request_id = ?').get(deviceId, requestId);
      if (existing) {
        if (existing.request_hash !== requestHash) throw apiError(409, 'REQUEST_CONFLICT', '这个聊天请求编号已有不同内容。');
        if (existing.state === 'done') return { response: JSON.parse(existing.response) };
        if (existing.state === 'running') throw apiError(409, 'CHAT_IN_PROGRESS', '这条消息仍在处理，请稍后再查。');
        const response = this.chatEffectReceipt(existing.effects);
        if (response) return { response };
        throw apiError(409, 'CHAT_UNCERTAIN', '这条消息的处理已中断，请查看任务和记忆后再发起新消息。');
      }
      const id = randomUUID();
      this.db.prepare(`INSERT INTO chat_receipts (id, device_id, request_id, request_hash, state, effects, created_at)
        VALUES (?, ?, ?, ?, 'running', ?, ?)`)
        .run(id, deviceId, requestId, requestHash, JSON.stringify({ tasks: [], memory: false }), iso(this.now()));
      return { id };
    });
  }

  // Called within the task/memory transaction so a committed effect always has a receipt.
  noteChatEffect(chatId, type, value) {
    const row = this.db.prepare('SELECT effects FROM chat_receipts WHERE id = ?').get(chatId);
    if (!row) throw apiError(409, 'CHAT_UNCERTAIN', '这条聊天请求已失效。');
    const effects = JSON.parse(row.effects);
    if (type === 'task' && !effects.tasks.some(task => task.id === value.id)) effects.tasks.push(value);
    if (type === 'memory') effects.memory = true;
    this.db.prepare('UPDATE chat_receipts SET effects = ? WHERE id = ?').run(JSON.stringify(effects), chatId);
  }

  chatEffectReceipt(saved) {
    const { tasks, memory } = JSON.parse(saved);
    const descriptions = [];
    if (tasks.length) descriptions.push('任务已加入 Mac 队列，可在任务中查看进度');
    if (memory) descriptions.push('已保存你指定的长期记忆');
    return descriptions.length ? { message: descriptions.join('。') + '。', ...(tasks.length ? { tasks } : {}) } : null;
  }

  finishChat(id, response) {
    this.db.prepare("UPDATE chat_receipts SET state = 'done', response = ? WHERE id = ?").run(JSON.stringify(response), id);
  }

  failChat(id) {
    this.db.prepare("UPDATE chat_receipts SET state = 'uncertain' WHERE id = ?").run(id);
  }

  addArtifact(taskId, filename, mediaType, data) {
    return this.transaction(() => {
      const task = this.db.prepare(`SELECT t.id FROM tasks t JOIN devices d ON d.id = t.device_id
        WHERE t.id = ? AND d.revoked_at IS NULL`).get(taskId);
      if (!task) throw apiError(404, 'TASK_NOT_FOUND', '找不到这项任务。');
      const digest = hash(data);
      const existing = this.db.prepare('SELECT id, filename, media_type AS mediaType, content_hash, length(data) AS size FROM artifacts WHERE task_id = ? AND filename = ?')
        .get(taskId, filename);
      if (existing) {
        if (existing.content_hash !== digest || existing.mediaType !== mediaType) {
          throw apiError(409, 'ARTIFACT_CONFLICT', '已有同名的不同文件。');
        }
        const { content_hash, ...artifact } = existing;
        return artifact;
      }
      if (this.db.prepare('SELECT COUNT(*) AS count FROM artifacts WHERE task_id = ?').get(taskId).count >= 4) {
        throw apiError(409, 'ARTIFACT_LIMIT', '每项任务最多交付四个文件。');
      }
      const id = randomUUID();
      this.db.prepare('INSERT INTO artifacts (id, task_id, filename, media_type, content_hash, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, taskId, filename, mediaType, digest, data, iso(this.now()));
      return { id, filename, mediaType, size: data.length };
    });
  }

  artifactList(deviceId, taskId) {
    this.ownedTask(deviceId, taskId);
    return this.db.prepare('SELECT id, filename, media_type AS mediaType, length(data) AS size FROM artifacts WHERE task_id = ? ORDER BY rowid')
      .all(taskId);
  }

  artifact(deviceId, taskId, artifactId) {
    this.ownedTask(deviceId, taskId);
    const artifact = this.db.prepare('SELECT filename, media_type AS mediaType, data FROM artifacts WHERE id = ? AND task_id = ?')
      .get(artifactId, taskId);
    if (!artifact) throw apiError(404, 'ARTIFACT_NOT_FOUND', '找不到这个文件。');
    return artifact;
  }

  dueNotifications() {
    const now = this.now();
    this.db.prepare('DELETE FROM notifications WHERE expires_at <= ?').run(now);
    return this.db.prepare(`
      SELECT n.*, d.id AS device_id, d.push_token FROM notifications n JOIN tasks t ON t.id = n.task_id
      JOIN devices d ON d.id = t.device_id WHERE n.next_attempt <= ? ORDER BY n.next_attempt LIMIT 20
    `).all(now);
  }

  settleNotification(row, outcome) {
    this.transaction(() => {
      if (outcome === 'retry') {
        this.db.prepare(`UPDATE notifications SET attempts = attempts + 1, next_attempt = ?
          WHERE task_id = ? AND event = ? AND scope = ?`)
          .run(this.now() + Math.min(60_000 * (2 ** row.attempts), 900_000), row.task_id, row.event, row.scope);
        return;
      }
      if (outcome === 'invalidate') {
        this.db.prepare('UPDATE devices SET push_token = NULL WHERE id = ? AND push_token = ?').run(row.device_id, row.push_token);
      }
      this.db.prepare('DELETE FROM notifications WHERE task_id = ? AND event = ? AND scope = ?').run(row.task_id, row.event, row.scope);
    });
  }
}

module.exports = { RelayStore, STATES, TERMINAL, apiError, clean, hash, publicTask, redact };
