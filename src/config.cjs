'use strict';

const os = require('node:os');
const path = require('node:path');

const CONFIG_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Jarvis Assistant');
const DEFAULT_MODEL = process.env.OPENAI_MODEL?.trim() || 'gpt-6-luna';
const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL?.trim() || 'gpt-realtime-2.1';
const COMPUTER_MODEL = process.env.OPENAI_COMPUTER_MODEL?.trim() || DEFAULT_MODEL;

module.exports = { CONFIG_DIR, DEFAULT_MODEL, REALTIME_MODEL, COMPUTER_MODEL };
