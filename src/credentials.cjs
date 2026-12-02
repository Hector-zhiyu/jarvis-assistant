'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CONFIG_DIR } = require('./config.cjs');

// The main process owns the key. Renderers receive only the configured flag.
let savedKey = '';
function openAIKey() {
  return savedKey || process.env.OPENAI_API_KEY?.trim() || '';
}
function loadKey(safeStorage, dir = CONFIG_DIR) {
  savedKey = '';
  const file = path.join(dir, 'openai-key.enc');
  if (!fs.existsSync(file)) return;
  if (!safeStorage.isEncryptionAvailable()) throw new Error('无法使用 macOS 钥匙串解密已保存的 OpenAI 密钥。');
  savedKey = safeStorage.decryptString(fs.readFileSync(file));
}
function saveKey(value, safeStorage, dir = CONFIG_DIR) {
  if (typeof value !== 'string' || !/^sk-[\w-]{12,500}$/.test(value)) throw new Error('请输入有效的 OpenAI API 密钥。');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('macOS 钥匙串暂不可用，也可以使用 OPENAI_API_KEY 环境变量。');
  const file = path.join(dir, 'openai-key.enc');
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(temp, safeStorage.encryptString(value), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
  savedKey = value;
}
module.exports = { openAIKey, loadKey, saveKey };
