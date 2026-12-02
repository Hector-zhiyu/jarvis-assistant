const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const {posix: partPath} = require('node:path');
const {addAbortSignal} = require('node:stream');
const sax = require('sax');
const yauzl = require('yauzl');

const MAX_FILE_BYTES = 20_000_000;
const MAX_PART_BYTES = 12_000_000;
const MAX_XML_BYTES = 32_000_000;
const WORD = /\/wordprocessingml(?:\/2006)?\/main$/;
const POWERPOINT = /\/presentationml(?:\/2006)?\/main$/;
const DRAWING = /\/drawingml(?:\/2006)?\/main$/;
const EXCEL = /\/spreadsheetml(?:\/2006)?\/main$/;
const RELATIONS = /\/officeDocument(?:\/2006)?\/relationships$/;
const isTag = (tag, namespace, name) => tag.local === name && namespace.test(tag.uri);
const attribute = (tag, name) => tag.attributes[name]?.value;
const relationshipId = tag => Object.values(tag.attributes).find(a => a.local === 'id' && RELATIONS.test(a.uri))?.value;
const isRelation = (relation, type) => relation?.type.endsWith('/' + type);

async function readArchive(file, signal) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('请选择普通 Office 文件。');
    if (info.size > MAX_FILE_BYTES) throw new Error('请选择 20MB 以内的 Office 文件。');
    const data = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < data.length) {
      signal?.throwIfAborted();
      const {bytesRead} = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('读取时文件发生变化，请重试。');
    return await yauzl.fromBufferPromise(data.subarray(0, offset), {validateEntrySizes:true});
  } finally {
    await handle.close();
  }
}

async function inspectArchive(file, signal, inspect) {
  const zip = await readArchive(file, signal);
  try {
    if (zip.entryCount > 3000) throw new Error('此 Office 文件包含过多部件。');
    const entries = new Map();
    for await (const entry of zip.eachEntry()) {
      signal?.throwIfAborted();
      if (entries.has(entry.fileName)) throw new Error('Office 文件包含重复的部件。');
      entries.set(entry.fileName, entry);
    }
    let totalXml = 0;
    const archive = {
      has: name => entries.has(name),
      async xml(name, handlers) {
        const entry = entries.get(name);
        if (!entry) throw new Error('Office 文件缺少必要部件。');
        totalXml += entry.uncompressedSize;
        if (entry.uncompressedSize > MAX_PART_BYTES || totalXml > MAX_XML_BYTES) {
          throw new Error('Office 文件的文本内容过大，请拆分后读取。');
        }
        signal?.throwIfAborted();
        const source = await zip.openReadStreamPromise(entry);
        const chunks = [];
        for await (const chunk of signal ? addAbortSignal(signal, source) : source) chunks.push(chunk);
        parseXml(Buffer.concat(chunks), handlers);
      },
    };
    return await inspect(archive);
  } finally {
    zip.close();
  }
}

function parseXml(data, {open, close, text}) {
  if (data.length < 2) throw new Error('Office 文件包含空的 XML 部件。');
  const bom = data.readUInt16BE(0);
  const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8';
  const parser = sax.parser(true, {xmlns:true, strictEntities:true});
  let depth = 0;
  parser.onerror = () => { throw new Error('Office 文件包含无效的 XML。'); };
  parser.ondoctype = () => { throw new Error('Office 文件的 XML 包含不受支持的文档类型声明。'); };
  parser.onopentag = tag => {
    if (++depth > 128) throw new Error('Office 文件的 XML 结构过深。');
    open?.(tag, depth);
  };
  parser.onclosetag = () => close?.(depth--);
  parser.ontext = parser.oncdata = text;
  parser.write(new TextDecoder(encoding, {fatal:true}).decode(data)).close();
}

async function relationships(archive, owner) {
  const directory = partPath.dirname(owner);
  const file = partPath.join(directory, '_rels', partPath.basename(owner) + '.rels');
  const items = new Map();
  if (!archive.has(file)) return items;
  await archive.xml(file, {
    open(tag) {
      if (tag.local !== 'Relationship' || attribute(tag, 'TargetMode') === 'External') return;
      const id = attribute(tag, 'Id'), target = attribute(tag, 'Target'), type = attribute(tag, 'Type');
      if (!id || !target || !type || /[:?#\\\u0000]/.test(target)) return;
      const part = target.startsWith('/') ? partPath.normalize(target).slice(1) : partPath.join(directory, target);
      if (part !== '..' && !part.startsWith('../')) items.set(id, {part,type});
    },
  });
  return items;
}

function preview(limit, redact) {
  // Retain a little text beyond the preview boundary so redaction sees whole keys.
  const bufferLimit = limit + 512;
  let buffer = '', truncated = false;
  return {
    get full() { return buffer.length >= bufferLimit; },
    append(text) {
      if (text.length > bufferLimit - buffer.length) truncated = true;
      buffer += text.slice(0, bufferLimit - buffer.length);
    },
    markTruncated() { truncated = true; },
    finish() {
      const text = redact(buffer).trim();
      let result = text.slice(0, limit);
      if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
      return {text:result,truncated:truncated || text.length > limit};
    },
  };
}

function checkRoot(tag, depth, namespace, name) {
  if (depth === 1 && !isTag(tag, namespace, name)) throw new Error('文件内容与 Office 扩展名不符。');
}

async function paragraphText(archive, file, paragraphNamespace, out, rootNamespace, rootName) {
  let paragraphDepth = 0, textDepth = 0;
  await archive.xml(file, {
    open(tag, depth) {
      checkRoot(tag, depth, rootNamespace, rootName);
      if (isTag(tag, paragraphNamespace, 'p')) paragraphDepth = depth;
      if (!paragraphDepth) return;
      if (isTag(tag, paragraphNamespace, 't')) textDepth = depth;
      if (isTag(tag, paragraphNamespace, 'tab')) out.append('\t');
      if (isTag(tag, paragraphNamespace, 'br') || isTag(tag, paragraphNamespace, 'cr')) out.append('\n');
    },
    close(depth) {
      if (textDepth === depth) textDepth = 0;
      if (paragraphDepth === depth) { out.append('\n'); paragraphDepth = 0; }
    },
    text(value) { if (textDepth) out.append(value); },
  });
}

function intOption(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 须为 ${min} 到 ${max} 的整数。`);
  }
  return value;
}

async function presentationText(archive, main, args, out) {
  const references = [];
  await archive.xml(main, {
    open(tag, depth) {
      checkRoot(tag, depth, POWERPOINT, 'presentation');
      if (isTag(tag, POWERPOINT, 'sldId')) references.push(relationshipId(tag));
    },
  });
  const parts = await relationships(archive, main);
  const start = intOption(args.start_slide, 1, 1, 10000, '起始幻灯片');
  const count = intOption(args.max_slides, 18, 1, 40, '预览幻灯片数');
  if (start > Math.max(1, references.length)) throw new Error(`演示文稿共有 ${references.length} 页，请检查起始页。`);
  if (start > 1 || start - 1 + count < references.length) out.markTruncated();
  for (const [index, id] of references.slice(start - 1, start - 1 + count).entries()) {
    if (out.full) { out.markTruncated(); break; }
    const relation = parts.get(id);
    if (!isRelation(relation, 'slide')) throw new Error('演示文稿缺少幻灯片。');
    out.append(`第 ${start + index} 页\n`);
    await paragraphText(archive, relation.part, DRAWING, out, POWERPOINT, 'sld');
    out.append('\n');
  }
  return {slideCount:references.length,startSlide:start};
}

function cellCoordinate(address) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/i.exec(address);
  if (!match) return null;
  let column = 0;
  for (const char of match[1].toUpperCase()) column = column * 26 + char.charCodeAt(0) - 64;
  const row = Number(match[2]);
  return column <= 16384 && row <= 1048576 ? {column,row} : null;
}

function cellAddress(column, row) {
  let letters = '';
  while (column > 0) {
    letters = String.fromCharCode(65 + (column - 1) % 26) + letters;
    column = Math.floor((column - 1) / 26);
  }
  return letters + row;
}

function selectedRange(range) {
  const label = range ?? 'A1:AV50';
  const [left, right = left, ...rest] = typeof label === 'string' && label.length < 30 ? label.toUpperCase().split(':') : [];
  const start = cellCoordinate(left);
  const end = cellCoordinate(right);
  if (!start || !end || rest.length || start.row > end.row || start.column > end.column ||
      end.row - start.row >= 200 || end.column - start.column >= 48) {
    throw new Error('请使用 A1:F20 形式的工作表范围，每次可读取至多 200 行和 48 列。');
  }
  return {start,end,label:label.toUpperCase()};
}

async function sharedStrings(archive, file, out) {
  const strings = [];
  let value = '', itemDepth = 0, textDepth = 0, phoneticDepth = 0;
  await archive.xml(file, {
    open(tag, depth) {
      if (isTag(tag, EXCEL, 'si')) { itemDepth = depth; value = ''; }
      if (isTag(tag, EXCEL, 'rPh')) phoneticDepth = depth;
      if (itemDepth && !phoneticDepth && isTag(tag, EXCEL, 't')) textDepth = depth;
    },
    close(depth) {
      if (textDepth === depth) textDepth = 0;
      if (phoneticDepth === depth) phoneticDepth = 0;
      if (itemDepth === depth) {
        if (strings.length < 150000) strings.push(value);
        itemDepth = 0;
      }
    },
    text(text) {
      if (!textDepth) return;
      if (text.length > 3000 - value.length) out.markTruncated();
      value += text.slice(0, 3000 - value.length);
    },
  });
  return strings;
}

function renderCell(cell, strings, out, redact) {
  let {value, formula} = cell;
  if (cell.type === 's' && value !== '') {
    value = strings[Number(value)];
    if (value === undefined) { value = '[共享字符串不可用]'; out.markTruncated(); }
  } else if (cell.type === 'b' && value !== '') {
    value = value === '1' ? 'TRUE' : 'FALSE';
  }
  value = redact(value);
  formula = redact(formula);
  if (value.length > 1000 || formula.length > 1000) out.markTruncated();
  value = value.slice(0, 1000).replace(/\r\n|[\n\r\t]/g, ' ');
  formula = formula.slice(0, 1000);
  if (formula || cell.hasFormula) {
    const expression = formula ? (formula.startsWith('=') ? formula : '=' + formula) : '共享公式';
    return `${cell.address}: ${expression}${value === '' ? ' [公式]' : ` [公式，缓存值 ${value}]`}`;
  }
  return value === '' ? '' : `${cell.address}: ${value}`;
}

async function worksheetText(archive, file, range, strings, out, redact) {
  let row = [], rowDepth = 0, rowNumber = 0, cellDepth = 0, cell, captureDepth = 0, field, phoneticDepth = 0;
  let column = 0;
  await archive.xml(file, {
    open(tag, depth) {
      checkRoot(tag, depth, EXCEL, 'worksheet');
      if (isTag(tag, EXCEL, 'row')) {
        rowDepth = depth;
        rowNumber = Number(attribute(tag, 'r')) || rowNumber + 1;
        row = [];
        column = 0;
      }
      if (rowDepth && isTag(tag, EXCEL, 'c')) {
        cellDepth = depth;
        const address = attribute(tag, 'r') ?? cellAddress(column + 1, rowNumber);
        const coordinate = cellCoordinate(address);
        column = coordinate?.column ?? column + 1;
        if (row.length >= 48 || !coordinate || coordinate.row < range.start.row || coordinate.row > range.end.row ||
            coordinate.column < range.start.column || coordinate.column > range.end.column) {
          out.markTruncated();
          return;
        }
        cell = {address,type:attribute(tag, 't'),value:'',formula:''};
      }
      if (!cell) return;
      if (isTag(tag, EXCEL, 'rPh')) phoneticDepth = depth;
      if (isTag(tag, EXCEL, 'f')) {
        cell.hasFormula = true;
        captureDepth = depth;
        field = 'formula';
      }
      if (isTag(tag, EXCEL, 'v') || (!phoneticDepth && cell.type === 'inlineStr' && isTag(tag, EXCEL, 't'))) {
        captureDepth = depth;
        field = 'value';
      }
    },
    close(depth) {
      if (captureDepth === depth) captureDepth = 0;
      if (phoneticDepth === depth) phoneticDepth = 0;
      if (cellDepth === depth) {
        if (cell) {
          const display = renderCell(cell, strings, out, redact);
          if (display) row.push(display);
          cell = undefined;
        }
        cellDepth = 0;
      }
      if (rowDepth === depth) {
        if (row.length) out.append(`第 ${rowNumber} 行 · ${row.join(' | ')}\n`);
        rowDepth = 0;
      }
    },
    text(text) {
      if (!captureDepth) return;
      const remaining = 1001 - cell[field].length;
      if (text.length > remaining) out.markTruncated();
      cell[field] += text.slice(0, remaining);
    },
  });
}

async function workbookText(archive, main, args, out, redact) {
  const range = selectedRange(args.range);
  const parts = await relationships(archive, main);
  const worksheets = [];
  await archive.xml(main, {
    open(tag, depth) {
      checkRoot(tag, depth, EXCEL, 'workbook');
      if (!isTag(tag, EXCEL, 'sheet')) return;
      const relation = parts.get(relationshipId(tag)), name = attribute(tag, 'name');
      if (name && isRelation(relation, 'worksheet')) worksheets.push({name,part:relation.part});
    },
  });
  const selected = args.sheet === undefined ? worksheets.slice(0, 8)
    : worksheets.filter(sheet => sheet.name === args.sheet);
  if (!selected.length) throw new Error('工作簿中没有匹配的工作表。');
  if (args.sheet === undefined && worksheets.length > selected.length) out.markTruncated();
  const shared = [...parts.values()].find(relation => isRelation(relation, 'sharedStrings'));
  const strings = shared ? await sharedStrings(archive, shared.part, out) : [];
  for (const sheet of selected) {
    if (out.full) { out.markTruncated(); break; }
    out.append(`工作表 ${sheet.name}\n`);
    await worksheetText(archive, sheet.part, range, strings, out, redact);
    out.append('\n');
  }
  return {
    sheets:worksheets.slice(0, 100).map(sheet => redact(sheet.name).slice(0, 100)),
    sheetCount:worksheets.length,
    range:range.label,
  };
}

async function extractOffice(file, format, args, {signal, redact}) {
  const limit = intOption(args.max_chars, 24000, 500, 40000, '预览字数');
  const out = preview(limit, redact);
  const metadata = await inspectArchive(file, signal, async archive => {
    const relation = [...(await relationships(archive, '')).values()].find(item => isRelation(item, 'officeDocument'));
    if (!relation || !archive.has(relation.part)) throw new Error('文件缺少 Office 主文档。');
    if (format === 'docx') return paragraphText(archive, relation.part, WORD, out, WORD, 'document');
    if (format === 'pptx') return presentationText(archive, relation.part, args, out);
    return workbookText(archive, relation.part, args, out, redact);
  });
  return {format,...out.finish(),...metadata,untrusted:true};
}

module.exports = {cellCoordinate,extractOffice};
