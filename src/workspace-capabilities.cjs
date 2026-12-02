'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const commonApp = (bundle, name) => [[bundle, name]];
const wps = ['com.kingsoft.wpsoffice.mac', 'WPS Office'];
const officeApps = (bundle, name, apple, compat) => [[bundle, name], [apple, compat], ['com.apple.iWork.' + compat, compat], wps];
const APPLICATIONS = {
  Finder: commonApp('com.apple.finder', 'Finder'),
  Safari: commonApp('com.apple.Safari', 'Safari'),
  Calculator: commonApp('com.apple.calculator', '计算器'),
  Calendar: commonApp('com.apple.iCal', '日历'),
  Reminders: commonApp('com.apple.reminders', '提醒事项'),
  Notes: commonApp('com.apple.Notes', '备忘录'),
  Mail: commonApp('com.apple.mail', '邮件'),
  Preview: commonApp('com.apple.Preview', '预览'),
  TextEdit: commonApp('com.apple.TextEdit', '文本编辑'),
  Word: officeApps('com.microsoft.Word', 'Microsoft Word', 'com.apple.Pages', 'Pages'),
  PowerPoint: officeApps('com.microsoft.Powerpoint', 'Microsoft PowerPoint', 'com.apple.Keynote', 'Keynote'),
  Excel: officeApps('com.microsoft.Excel', 'Microsoft Excel', 'com.apple.Numbers', 'Numbers'),
  WPS: [wps]
};
const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|tiff?|heic|heif)$/i;
const VIEWABLE_FILES = /\.(docx?|pptx?|xlsx?|pages|key|numbers|txt|md|csv|tsv|rtf|pdf|png|jpe?g|webp|gif|tiff?|heic|heif|mp[34]|m4[av]|mov|wav|json)$/i;
const PRIVATE_NAME = /credentials|private.?key|\.pem$/i;
const BUNDLE_DIR = /\.(app|bundle|workflow|action|prefPane|plugin|kext)$/i;

async function openSupportedApplication(name, launch) {
  if (!Object.hasOwn(APPLICATIONS, name)) throw new Error('应用不在可用列表中。');
  for (const [bundle, title] of APPLICATIONS[name]) {
    try {
      await launch(bundle);
      return { opened: true, name, application: title };
    } catch (error) {
      if (error.name === 'AbortError') throw error;
    }
  }
  throw new Error('未找到可打开的 ' + name + ' 应用。');
}

async function openWorkspaceItem(workspace, file, { safePath, openFile }) {
  const resolved = await safePath(workspace, file);
  const info = await fs.stat(resolved);
  const isDirectory = info.isDirectory() && !BUNDLE_DIR.test(resolved);
  const isDocument = info.isFile() && VIEWABLE_FILES.test(resolved);
  if (!isDirectory && !isDocument) throw new Error('可打开工作目录、文档、图片和媒体文件。');
  await openFile(resolved);
  return { opened: true, file, kind: isDirectory ? 'directory' : 'file' };
}

function fileKind(name) {
  if (/\.(docx?|pages)$/i.test(name)) return 'word';
  if (/\.(pptx?|key)$/i.test(name)) return 'powerpoint';
  if (/\.(xlsx?|numbers|csv)$/i.test(name)) return 'excel';
  return IMAGE_EXTENSIONS.test(name) ? 'image' : 'file';
}

async function listWorkspaceFiles(workspace) {
  const directory = await fs.opendir(workspace);
  const entries = [];
  let examined = 0;
  for await (const entry of directory) {
    if (++examined > 320) break;
    if (entry.name.startsWith('.') || PRIVATE_NAME.test(entry.name) || /\.jarvis-backup-/i.test(entry.name)) continue;
    if ((entry.isDirectory() && !BUNDLE_DIR.test(entry.name)) || (entry.isFile() && VIEWABLE_FILES.test(entry.name))) entries.push(entry);
  }
  const found = await Promise.allSettled(entries.map(async entry => {
    const stat = await fs.stat(path.join(workspace, entry.name));
    return {
      name: entry.name, path: entry.name, kind: stat.isDirectory() ? 'directory' : fileKind(entry.name),
      modifiedAt: stat.mtime.toISOString(), bytes: stat.isFile() ? stat.size : 0
    };
  }));
  return found.filter(result => result.status === 'fulfilled').map(result => result.value)
    .sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt)).slice(0, 12);
}

async function workspaceStorage(workspace) {
  const stats = await fs.statfs(workspace);
  const total = stats.bsize * stats.blocks;
  return { total, used: Math.max(0, total - stats.bsize * stats.bfree) };
}

async function imageSource(workspace, file, { safePath, decodeImage }) {
  const resolved = await safePath(workspace, file);
  const stat = await fs.stat(resolved);
  if (!IMAGE_EXTENSIONS.test(resolved) || !stat.isFile() || !stat.size || stat.size > 20_000_000) {
    throw new Error('请选择工作目录内 20MB 以内的普通图片。');
  }
  const image = await decodeImage(resolved);
  const { width, height } = image.getSize();
  if (image.isEmpty() || !width || !height) throw new Error('当前图片格式无法解码。');
  return { image, width, height, bytes: stat.size, format: path.extname(resolved).slice(1).toLowerCase() };
}

async function resizeWorkspaceImage(workspace, args, options) {
  const { safePath, signal, approve } = options;
  if (typeof args.output !== 'string' || !/\.(png|jpe?g)$/i.test(args.output)) throw new Error('请指定 .png 或 .jpg 输出文件。');
  if (!Number.isInteger(args.max_dimension) || args.max_dimension < 16 || args.max_dimension > 4096) {
    throw new Error('最长边需要在 16 至 4096 像素之间。');
  }
  const source = await imageSource(workspace, args.file, options);
  const destination = await safePath(workspace, args.output, true);
  const scale = Math.min(1, args.max_dimension / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale)), height = Math.max(1, Math.round(source.height * scale));
  const variant = scale === 1 ? source.image : source.image.resize({ width, height, quality: 'best' });
  const data = /\.png$/i.test(destination) ? variant.toPNG() : variant.toJPEG(88);
  if (!data.length || data.length > 30_000_000) throw new Error('转换后的图片为空或超过 30MB。');
  const current = await fs.lstat(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (current) {
    if (!current.isFile()) throw new Error('输出位置已有同名目录或非普通文件。');
    const accepted = await approve({ title: '覆盖已有图片', description: args.output, preview: `${width} × ${height} 像素`, confirmLabel: '覆盖图片' }, signal);
    if (!accepted) throw Object.assign(new Error('用户取消覆盖，文件未修改。'), { code: 'USER_CANCELLED' });
  }
  signal.throwIfAborted();
  const temporary = path.join(path.dirname(destination), '.jarvis-image-' + randomUUID());
  try {
    await fs.writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    if (await safePath(workspace, args.output, true) !== destination) throw new Error('输出目录已变更，请重试。');
    signal.throwIfAborted();
    if (current) {
      const latest = await fs.lstat(destination);
      if (latest.ino !== current.ino || latest.dev !== current.dev || latest.ctimeMs !== current.ctimeMs) throw new Error('目标已变更，未覆盖。');
      await fs.rename(temporary, destination);
    } else await fs.link(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return { saved: true, file: args.output, width, height, bytes: data.length };
}

module.exports = { APPLICATIONS, openSupportedApplication, openWorkspaceItem, listWorkspaceFiles, workspaceStorage, imageSource, resizeWorkspaceImage };
