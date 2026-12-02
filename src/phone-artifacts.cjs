'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { safePath } = require('./core.cjs');

const TYPES = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.csv': 'text/csv', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'
};

async function generatedArtifacts(job, workspace) {
  const paths = [...new Set((job.result?.verifiedActions || []).filter(action => action.result?.saved === true)
    .map(action => action.result.file).filter(name => typeof name === 'string'))].slice(0, 4);
  const files = [];
  for (const relative of paths) {
    const mediaType = TYPES[path.extname(relative).toLowerCase()];
    if (!mediaType) continue;
    let fd;
    try {
      const target = await safePath(workspace, relative);
      fd = await fsp.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = await fd.stat();
      if (!stat.isFile() || stat.size > 10 * 1024 * 1024) continue;
      const data = await fd.readFile();
      if (data.length > 10 * 1024 * 1024) continue;
      files.push({ filename: path.basename(relative), mediaType, dataBase64: data.toString('base64') });
    } catch { /* Each task still retains its original output path on the Mac. */ }
    finally { await fd?.close(); }
  }
  return files;
}

module.exports = { generatedArtifacts };
