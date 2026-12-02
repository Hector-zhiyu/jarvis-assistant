'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const MAX_MEMORIES = 100;
const MAX_TEXT = 800;
const HIDDEN = '[凭据已隐藏]';
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const ignoredTerms = new Set(['记得', '记住', '之前', '什么', '一下', '我的', '用户', '告诉', '关于', '记录', '任务', 'the', 'and', 'for', 'you', 'your', 'what', 'was', 'about', 'remember', 'recall']);

function redactMemoryCredentials(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, HIDDEN)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[A-Z0-9]{16}|(?:jr|jm)_[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g, HIDDEN)
    .replace(/(\bBearer\s+)[^\s"',;，；。]+/gi, `$1${HIDDEN}`)
    .replace(/((?:\b(?:[A-Za-z]+_)*(?:api[_ -]?key|access[_ -]?token|password|passphrase|secret|authorization|cookie)\b|密码|口令|密钥|令牌)\s*(?:[:：=]|(?:是|为|\bis\b)(?!\s*(?:什么|多少|怎么|如何|\b(?:and|or|how|what|why)\b)))\s*)[^\r\n，。；！？]+/gi, `$1${HIDDEN}`)
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, `$1${HIDDEN}@`);
}

function validateText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.includes('\0')) throw new Error('请输入有效的记忆内容。');
  if (text.includes(HIDDEN) || redactMemoryCredentials(text) !== text) throw new Error('长期记忆不能保存密码、密钥或访问令牌。');
  return text.slice(0, MAX_TEXT).toWellFormed();
}

function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim();
}

function words(value) {
  return new Set(Array.from(segmenter.segment(value), ({segment, isWordLike}) =>
    isWordLike && segment.length > 1 && !ignoredTerms.has(segment) ? segment : null
  ).filter(Boolean));
}

function profileType(text) {
  if (/叫我|喊我|称呼我|称呼用户|被称呼为|(?:我|用户)的?(?:称呼|昵称)|偏好的?称呼|\b(?:call me|preferred (?:name|form of address)|(?:prefers?|wants?) to be (?:called|addressed as))\b/i.test(text)) return 'address';
  if (/我叫|(?:我|用户)的?(?:名字|姓名)|用户(?:名为|叫)|\b(?:my|(?:the )?user(?:['’]s)?) name\b/i.test(text)) return 'name';
  if (/偏好|偏爱|喜欢|习惯|(?:默认|总是|以后都)(?:用|使用|以)|\bprefer(?:s|ence|red)?\b|\blikes?\b|\balways use\b/i.test(text)) return 'preference';
  return '';
}

function rankedMatches(rows, query, contextOnly = false) {
  const phrase = normalize(query).slice(0, 900);
  const queryWords = words(phrase);
  const requestedProfile = phrase && profileType(phrase);
  const entries = rows.map((row, index) => ({row, index, text: normalize(row.text)}));
  for (const entry of entries) entry.type = profileType(entry.text);
  const currentName = entries.findLast(({type}) => type === 'name');
  const currentAddress = entries.findLast(({type}) => type === 'address');
  const candidates = contextOnly ? entries.filter(entry =>
    (entry.type !== 'name' || entry === currentName) && (entry.type !== 'address' || entry === currentAddress)
  ) : entries;
  return candidates.map(({row, index, text, type}) => {
    let score = phrase && text.includes(phrase) ? 100 : 0;
    if (type && type === requestedProfile) score += 8;
    if ((requestedProfile === 'name' && type === 'address') || (requestedProfile === 'address' && type === 'name')) score += 4;
    if (contextOnly) score += {address:3, name:2, preference:1}[type] || 0;
    const textWords = words(text);
    for (const word of queryWords) {
      if (textWords.has(word) || (/\p{Script=Han}/u.test(word) && text.includes(word))) score += Math.min(word.length, 8);
    }
    return { row, index, score };
  }).filter(({score}) => score > 0).sort((a, b) => b.score - a.score || b.index - a.index).map(({row}) => row);
}

function recallMemories(rows, query = '') {
  return normalize(query) ? rankedMatches(rows, query) : rows;
}

function formatMemoryContext(rows, query = '', { limit = 6, maxChars = 1800 } = {}) {
  const selected = rankedMatches(rows, query, true).slice(0, Math.max(0, Math.min(limit, 12)));
  const budget = Math.max(0, Math.min(maxChars, 4000));
  let context = '';
  for (const {text} of selected) {
    const line = `${context ? '\n' : ''}- ${text.replace(/\s+/g, ' ')}`;
    if (line.length + context.length <= budget) context += line;
  }
  return context;
}

class MemoryStore {
  constructor(file, legacyRows) {
    const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.fchmodSync(fd, 0o600); }
    finally { fs.closeSync(fd); }
    this.db = new DatabaseSync(file, { timeout: 1200 });
    try {
      this.db.exec('PRAGMA secure_delete = ON');
      this.transaction(() => {
        // The migration marker and imported rows commit together before state.json is cleaned up.
        if (this.db.prepare('PRAGMA user_version').get().user_version >= 1) return;
        this.db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL) STRICT');
        const insert = this.db.prepare('INSERT INTO memories (id, text, at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING');
        for (const row of legacyRows) {
          if (typeof row?.id !== 'string' || !row.id || typeof row.text !== 'string' || !row.text.trim()) continue;
          const text = redactMemoryCredentials(row.text).replaceAll('\0', '').trim().slice(0, MAX_TEXT).toWellFormed();
          if (text) insert.run(row.id, text, typeof row.at === 'string' ? row.at : new Date().toISOString());
        }
        this.db.exec('PRAGMA user_version = 1');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  list() {
    return this.db.prepare('SELECT id, text, at FROM memories ORDER BY rowid').all().map(row => ({...row}));
  }

  remember(value) {
    const text = validateText(value);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id, text, at FROM memories WHERE text = ? ORDER BY rowid LIMIT 1').get(text);
      if (existing) {
        this.update(existing.id, text);
        return {...existing};
      }
      if (this.db.prepare('SELECT COUNT(*) AS count FROM memories').get().count >= MAX_MEMORIES) {
        throw new Error('记忆已达100条，请先整理。');
      }
      const row = { id: randomUUID(), text, at: new Date().toISOString() };
      this.db.prepare('INSERT INTO memories (id, text, at) VALUES (?, ?, ?)').run(row.id, row.text, row.at);
      return row;
    });
  }

  edit(id, value) {
    const text = validateText(value);
    if (!this.update(id, text).changes) throw new Error('记忆不存在。');
  }

  update(id, text) {
    return this.db.prepare('UPDATE memories SET text = ?, rowid = (SELECT MAX(rowid) + 1 FROM memories) WHERE id = ?').run(text, id);
  }

  forget(id) {
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
  }
}

module.exports = { MemoryStore, recallMemories, formatMemoryContext, redactMemoryCredentials };
