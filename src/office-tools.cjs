const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {cellCoordinate, extractOffice} = require('./office-reader.cjs');

const FORMATS = {
  create_word_document:'docx',
  create_powerpoint:'pptx',
  create_excel_workbook:'xlsx',
};
const FORMAT_NAMES = {docx:'Word',pptx:'PowerPoint',xlsx:'Excel'};
const CHINESE_FONT = 'PingFang SC';
const OFFICE_TOOL_NAMES = {
  create_word_document:'创建 Word 文档',
  create_powerpoint:'创建 PowerPoint 演示文稿',
  create_excel_workbook:'创建 Excel 工作簿',
  read_office_file:'读取 Office 文件',
};

const string = description => ({type:'string',description});
const list = (items, maxItems, description) => ({type:'array',items,maxItems,description});
const object = (properties, required = []) => ({type:'object',properties,required,additionalProperties:false});
const tool = (name, description, properties, required) => ({
  type:'function',function:{name,description,parameters:object(properties, required)},
});
const fileProperty = string('工作目录内的相对路径，父目录须已存在');
const excelValue = {anyOf:['string','number','boolean','null'].map(type => ({type}))};
const OFFICE_TOOLS = [
  tool('create_word_document','创建可在 Word 中编辑的 .docx 文档。覆盖由工具请求确认。', {
    file:fileProperty,
    title:string('文档标题'),
    sections:list(object({
      heading:string('可选的小标题'),
      paragraphs:list(string('一段正文'), 50),
      bullets:list(string('一条项目符号内容'), 40),
      table:object({
        headers:list(string('列名'), 6),
        rows:list(list(string('单元格内容'), 6), 100),
      }, ['headers','rows']),
    }), 60, '按顺序排列的内容，每节可以包含小标题、正文、列表和一张表格'),
  }, ['file','title','sections']),
  tool('create_powerpoint','创建可在 PowerPoint 中编辑的 16:9 .pptx 演示文稿。每页文字保持简短。覆盖由工具请求确认。', {
    file:fileProperty,
    slides:list(object({
      title:string('幻灯片标题，约 35 个汉字以内'),
      subtitle:string('可选的简短副标题'),
      bullets:list(string('要点，每条约 35 个汉字以内'), 7),
      notes:string('可选的演讲者备注'),
    }, ['title']), 40, '按顺序排列的幻灯片'),
  }, ['file','slides']),
  tool('create_excel_workbook','创建可在 Excel 中编辑的 .xlsx 工作簿。普通文本会保留字面值。覆盖由工具请求确认。', {
    file:fileProperty,
    sheets:list(object({
      name:string('工作表名称'),
      headers:list(string('列名'), 48, '可选的首行列名，设置后冻结首行'),
      rows:list(list(excelValue, 48), 1200, '按行排列，单元格接受字符串、数字、布尔值或 null'),
      formulas:list(object({
        cell:string('实际单元格坐标，如 C4。列名占第 1 行'),
        formula:string('以 = 开头的 Excel 公式，支持同一工作簿内的引用和常用函数，如 =SUM(B2:B8)'),
      }, ['cell','formula']), 128, '可选公式。公式须放入空单元格，可在数据下方追加合计行'),
    }, ['name','rows']), 12, '按顺序排列的工作表'),
  }, ['file','sheets']),
  tool('read_office_file','提取 .docx 正文、.pptx 幻灯片文字或 .xlsx 单元格预览。公式显示原文和已有缓存。结果可能截断。', {
    file:fileProperty,
    max_chars:{type:'integer',minimum:500,maximum:40000,description:'最多返回的文字数量。默认 24000'},
    start_slide:{type:'integer',minimum:1,maximum:10000,description:'PowerPoint 的起始页，默认 1'},
    max_slides:{type:'integer',minimum:1,maximum:40,description:'PowerPoint 一次读取的页数，默认 18'},
    sheet:string('Excel 工作表的完整名称，省略时读取前 8 张工作表'),
    range:string('Excel 范围，例如 A1:F20，默认 A1:AV50，最多 200 行和 48 列'),
  }, ['file']),
];

function officeFormat(file) {
  const extension = typeof file === 'string' ? path.extname(file).slice(1).toLowerCase() : '';
  return Object.hasOwn(FORMAT_NAMES, extension) ? extension : '';
}

function isOfficeFile(file) { return Boolean(officeFormat(file)); }

function textField(value, label, max, redact, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()) ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/u.test(value)) {
    throw new Error(`${label}须使用 ${max} 字以内的有效文字${required ? '且不能为空' : ''}。`);
  }
  return redact(value).replace(/\r\n?/g, '\n');
}

function items(value, label, max, min = 0) {
  if (value === undefined && !min) return [];
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new Error(`${label}须提供 ${min} 到 ${max} 项。`);
  }
  return value;
}

function block(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}须为结构化内容。`);
  return value;
}

async function createWord(args, redact) {
  const {
    Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell,
    WidthType, TableLayoutType, BorderStyle, VerticalAlign,
  } = require('docx');
  const title = textField(args.title, '文档标题', 150, redact, true);
  const sections = items(args.sections, '文档内容', 60, 1);
  const paragraph = (value, options = {}) => new Paragraph({
    ...options,
    children:value.split('\n').map((line, index) => new TextRun({text:line,break:index ? 1 : 0})),
  });
  const content = [paragraph(title, {heading:HeadingLevel.TITLE})];
  for (const value of sections) {
    const section = block(value, '文档章节');
    const heading = textField(section.heading, '章节标题', 150, redact);
    if (heading) content.push(paragraph(heading, {heading:HeadingLevel.HEADING_1}));
    for (const value of items(section.paragraphs, '段落', 50)) {
      content.push(paragraph(textField(value, '段落', 12000, redact, true)));
    }
    for (const value of items(section.bullets, '列表条目', 40)) {
      content.push(paragraph(textField(value, '列表条目', 1500, redact, true), {bullet:{level:0}}));
    }
    if (section.table !== undefined) {
      const table = block(section.table, 'Word 表格');
      const headings = items(table.headers, '表格列名', 6, 1);
      const width = Math.floor(9360 / headings.length);
      const tableRow = (row, header = false) => new TableRow({
        tableHeader:header,
        children:headings.map((_, index) => new TableCell({
          width:{size:width,type:WidthType.DXA},
          verticalAlign:VerticalAlign.CENTER,
          margins:{top:100,bottom:100,left:130,right:130},
          ...(header ? {shading:{fill:'EEF3F7'}} : {}),
          children:[paragraph(textField(row[index] ?? '', '表格单元格', 2500, redact),
            header ? {style:'TableHeaderText'} : {style:'TableCellText'})],
        })),
      });
      const border = {style:BorderStyle.SINGLE,size:4,color:'D9D9D9'};
      const rows = items(table.rows, '表格行', 100).map(row => tableRow(items(row, '表格单元格', headings.length)));
      content.push(new Table({
        width:{size:100,type:WidthType.PERCENTAGE},
        layout:TableLayoutType.FIXED,
        columnWidths:headings.map(() => width),
        borders:{top:border,bottom:border,left:border,right:border,insideHorizontal:border,insideVertical:border},
        rows:[tableRow(headings, true),...rows],
      }));
    }
  }
  if (content.length === 1) throw new Error('请提供至少一段文档正文、章节标题、列表或表格。');
  const document = new Document({
    creator:'JARVIS',title,
    styles:{
      default:{
        document:{run:{font:{ascii:'Aptos',hAnsi:'Aptos',eastAsia:CHINESE_FONT},language:{eastAsia:'zh-CN'},
          size:22,color:'1F2937'},paragraph:{spacing:{line:312,after:140}}},
        title:{run:{size:54,bold:true,color:'000000'},paragraph:{spacing:{after:320},keepNext:true}},
        heading1:{run:{size:32,bold:true,color:'000000'},paragraph:{spacing:{before:280,after:120},keepNext:true}},
      },
      paragraphStyles:[
        {id:'TableHeaderText',name:'Table Header Text',basedOn:'Normal',run:{bold:true},paragraph:{spacing:{after:0}}},
        {id:'TableCellText',name:'Table Cell Text',basedOn:'Normal',paragraph:{spacing:{after:0}}},
      ],
    },
    sections:[{properties:{page:{margin:{top:1250,bottom:1250,left:1440,right:1440}}},children:content}],
  });
  return {data:await Packer.toBuffer(document),description:`${title}\n${sections.length} 节`,sections:sections.length};
}

function textWidth(value) {
  let width = 0;
  for (const char of value) width += /[^\u0000-\u00ff]/u.test(char) ? 2 : 1;
  return width;
}

function lineCount(value, width) {
  return value.split('\n').reduce((count,line) => count + Math.max(1, Math.ceil(textWidth(line) / width)), 0);
}

function slideFont(value, latinFont = 'Aptos') {
  return /\p{Script=Han}/u.test(value) ? CHINESE_FONT : latinFont;
}

async function createPowerPoint(args, redact) {
  const PptxGenJS = require('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'JARVIS';
  const slides = items(args.slides, '幻灯片', 40, 1);
  for (const [index,value] of slides.entries()) {
    const entry = block(value, '幻灯片');
    const title = textField(entry.title, '幻灯片标题', 110, redact, true);
    const subtitle = textField(entry.subtitle, '幻灯片副标题', 180, redact);
    if (lineCount(title, 67) > 2 || (subtitle && lineCount(subtitle, 117) > 2)) {
      throw new Error(`第 ${index + 1} 页的标题或副标题过长，请缩短。`);
    }
    if (index === 0) pptx.title = title;
    const slide = pptx.addSlide();
    slide.background = {color:'FFFFFF'};
    slide.addText(title, {
      x:0.82,y:0.67,w:11.65,h:1.18,margin:0,fontFace:slideFont(title,'Aptos Display'),fontSize:34,bold:true,color:'17314C',valign:'top',
    });
    if (subtitle) {
      slide.addText(subtitle, {
        x:0.83,y:1.93,w:11.65,h:0.54,margin:0,fontFace:slideFont(subtitle),fontSize:16,color:'53687E',valign:'top',
      });
    }
    let y = subtitle ? 2.68 : 2.03;
    for (const item of items(entry.bullets, '幻灯片要点', 7)) {
      const text = textField(item, '幻灯片要点', 220, redact, true);
      const lines = lineCount(text, 95);
      const height = 0.38 * lines;
      if (lines > 3 || y + height > 7.0) throw new Error(`第 ${index + 1} 页的要点过多，请精简或拆成多页。`);
      slide.addText(text, {
        x:0.87,y,w:11.55,h:height,margin:0,fontFace:slideFont(text),fontSize:19,color:'1F2937',bullet:{indent:22},valign:'top',
      });
      y += height + 0.17;
    }
    const notes = textField(entry.notes, '演讲者备注', 4000, redact);
    if (notes) slide.addNotes(notes);
  }
  return {
    data:Buffer.from(await pptx.write({outputType:'nodebuffer',compression:true})),
    description:`${pptx.title}\n${slides.length} 页`,slides:slides.length,
  };
}

const SAFE_FUNCTIONS = new Set([
  'ABS','AND','AVERAGE','COUNT','COUNTA','COUNTIF','COUNTIFS','IF','IFERROR','MAX','MIN','NOT',
  'OR','ROUND','ROUNDDOWN','ROUNDUP','SUM','SUMIF','SUMIFS','TRUE','FALSE',
]);
const MAX_WORKBOOK_ROW = 1201;
const MAX_WORKBOOK_COLUMNS = 48;

function workbookCoordinate(value) {
  const coordinate = cellCoordinate(value);
  if (!coordinate || coordinate.row > MAX_WORKBOOK_ROW || coordinate.column > MAX_WORKBOOK_COLUMNS) return null;
  return coordinate;
}

function localFormula(value, sheets) {
  const fail = () => { throw new Error('公式仅支持本工作簿范围内的单元格引用、基本运算和常用汇总函数。'); };
  if (!value.startsWith('=') || !value.slice(1).trim()) fail();
  // Tokenize before writing formula XML. Any identifier must be a cell, local sheet or allowed function.
  const token = /\s+|"(?:[^"]|"")*"|'(?:[^']|'')+'!|[\p{L}_][\p{L}\p{N}_.]*!|\$?[a-z]{1,3}\$?[1-9][0-9]{0,6}(?![\p{L}\p{N}_.(])|[a-z_][a-z0-9_.]*(?=\s*\()|TRUE\b|FALSE\b|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|<=|>=|<>|[+*/^&%=<>:,()-]/iuy;
  let offset = 1, pendingSheet = false, pendingRange = false;
  let needsValue = true, pendingFunction = '', previous = '', previousCell = false;
  const scopes = [];
  while (offset < value.length) {
    token.lastIndex = offset;
    const match = token.exec(value)?.[0];
    if (!match) fail();
    offset = token.lastIndex;
    if (/^\s+$/.test(match)) continue;
    const cell = workbookCoordinate(match.replaceAll('$', ''));
    if (pendingFunction && match !== '(') fail();
    if (pendingSheet && !cell) fail();
    if (pendingRange && !cell && !match.endsWith('!')) fail();
    if (cell) pendingRange = false;
    pendingSheet = false;
    if (match.endsWith('!')) {
      if (!needsValue) fail();
      const name = match.startsWith("'") ? match.slice(1, -2).replaceAll("''", "'") : match.slice(0, -1);
      if (!sheets.has(name.toLowerCase())) fail();
      pendingSheet = true;
    } else if (match === '(') {
      if (!needsValue || scopes.length >= 30) fail();
      scopes.push(pendingFunction);
      pendingFunction = '';
    } else if (match === ')') {
      if (!scopes.length) fail();
      const fn = scopes.pop();
      if (needsValue && !(previous === '(' && ['TRUE','FALSE'].includes(fn))) fail();
      needsValue = false;
    } else if (/^(?:[+*/^&%=<>:,-]|<=|>=|<>)$/.test(match)) {
      if (needsValue && !['+','-'].includes(match)) fail();
      if (match === ',' && !scopes.at(-1)) fail();
      if (match === ':') {
        if (!previousCell) fail();
        pendingRange = true;
      }
      needsValue = match !== '%';
    } else {
      if (!needsValue) fail();
      if (/^[a-z_$]/i.test(match) && !cell) {
        const fn = match.toUpperCase();
        if (!SAFE_FUNCTIONS.has(fn)) fail();
        if (/^\s*\(/.test(value.slice(offset))) pendingFunction = fn;
        else if (!['TRUE','FALSE'].includes(fn)) fail();
      }
      needsValue = Boolean(pendingFunction);
    }
    previous = match;
    previousCell = Boolean(cell);
  }
  if (pendingSheet || scopes.length || needsValue) fail();
  return value.slice(1);
}

async function createExcel(args, redact) {
  const writeExcelFile = require('write-excel-file/node');
  const names = new Set();
  const sheets = items(args.sheets, '工作表', 12, 1).map(value => {
    const sheet = block(value, '工作表');
    const name = textField(sheet.name, '工作表名称', 31, redact, true);
    if (/[:\\/?*\[\]\n\t]|^'|'$/.test(name) || names.has(name.toLowerCase()) || name.toLowerCase() === 'history') {
      throw new Error('工作表名称须唯一，并使用 Excel 允许的字符和名称。');
    }
    names.add(name.toLowerCase());
    return {...sheet,name};
  });
  const workbook = sheets.map(sheet => {
    const headers = items(sheet.headers, '工作表列名', MAX_WORKBOOK_COLUMNS).map(header => ({
      value:textField(header, '工作表列名', 150, redact, true),
      backgroundColor:'#17314C',textColor:'#FFFFFF',fontWeight:'bold',wrap:true,
    }));
    if (!Array.isArray(sheet.rows)) throw new Error('工作表须提供 rows 数组。');
    const content = items(sheet.rows, '工作表行', 1200).map(row => items(row, '工作表单元格', MAX_WORKBOOK_COLUMNS).map(cell => {
      if (cell === null || typeof cell === 'boolean' || Number.isFinite(cell)) return cell;
      const value = textField(cell, '工作表单元格', 4000, redact);
      return value.includes('\n') || textWidth(value) > 42 ? {value,wrap:true} : value;
    }));
    if (headers.length) content.unshift(headers);
    for (const item of items(sheet.formulas, '工作表公式', 128)) {
      const entry = block(item, '工作表公式');
      const address = textField(entry.cell, '公式单元格', 10, redact, true);
      const coordinate = workbookCoordinate(address);
      if (!coordinate) throw new Error('公式单元格须在 A1:AV1201 范围内。');
      const row = coordinate.row - 1, column = coordinate.column - 1;
      if (content[row]?.[column] != null) throw new Error(`公式目标 ${address} 已经有值，请将其留空。`);
      const formula = localFormula(textField(entry.formula, '公式', 600, redact, true), names);
      while (content.length <= row) content.push([]);
      while (content[row].length < column) content[row].push(null);
      content[row][column] = {type:'Formula',value:formula};
    }
    const widths = [];
    for (const row of content) {
      row.forEach((cell,column) => {
        const value = typeof cell === 'object' ? cell?.value : cell;
        const length = typeof value === 'string' ? Math.max(...value.split('\n').map(textWidth)) : 10;
        const width = cell?.type === 'Formula' ? 14 : length + 3;
        widths[column] = Math.min(45, Math.max(widths[column] || 12, width));
      });
    }
    return {sheet:sheet.name,data:content,columns:Array.from({length:widths.length}, (_,index) => ({width:widths[index] || 12})),
      ...(headers.length ? {stickyRowsCount:1} : {})};
  });
  return {data:await writeExcelFile(workbook).toBuffer(),
    description:`${sheets.map(sheet => sheet.name).join('、')}\n${sheets.length} 张工作表`,sheets:sheets.length};
}

async function existingFile(file) {
  try {
    const info = await fs.lstat(file, {bigint:true});
    if (!info.isFile()) throw new Error('请选择普通文件，不能覆盖目录或符号链接。');
    return info;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sameFile(before, after, linked = false) {
  return after && (linked || before.ctimeNs === after.ctimeNs) &&
    ['dev','ino','size','mtimeNs'].every(key => before[key] === after[key]);
}

async function createOfficeFile(name, workspace, args, {safePath, approve, redact = String, signal}) {
  const format = FORMATS[name];
  if (!Object.hasOwn(FORMATS, name) || officeFormat(args.file) !== format) throw new Error('文件扩展名与所选 Office 格式不符。');
  if (Buffer.byteLength(JSON.stringify(args)) > 350000) throw new Error('单次生成内容限制为 350KB，请拆分处理。');
  const target = await safePath(workspace, args.file, true);
  const before = await existingFile(target);
  signal?.throwIfAborted();
  const create = {docx:createWord,pptx:createPowerPoint,xlsx:createExcel}[format];
  const {data,description,...metadata} = await create(args, redact);
  if (before) {
    signal?.throwIfAborted();
    const allowed = await approve({
      title:`覆盖已有 ${FORMAT_NAMES[format]} 文件`,description:args.file,preview:description.slice(0, 600),confirmLabel:'备份并覆盖',
    }, signal);
    if (!allowed) throw Object.assign(new Error('用户取消覆盖，文件未修改。'), {code:'USER_CANCELLED'});
  }
  signal?.throwIfAborted();
  if (await safePath(workspace, args.file, true) !== target) throw new Error('目标路径已变更，请重新发起操作。');
  if (before && !sameFile(before, await existingFile(target))) throw new Error('目标文件在确认期间已变更，请重新发起操作。');
  const temporary = path.join(path.dirname(target), `.jarvis-office-${randomUUID()}.tmp`);
  const backupName = `${path.basename(args.file, path.extname(args.file)).slice(0, 40)}.jarvis-backup-${randomUUID()}.${format}`;
  const backup = before ? path.join(path.dirname(target), backupName) : null;
  let staged = false, backedUp = false, saved = false;
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    staged = true;
    try { await handle.writeFile(data, {signal}); }
    finally { await handle.close(); }
    if (await safePath(workspace, args.file, true) !== target) throw new Error('目标路径已变更，请重新发起操作。');
    signal?.throwIfAborted();
    if (before) {
      if (!sameFile(before, await existingFile(target))) throw new Error('目标文件已变更，请重新发起操作。');
      await fs.link(target, backup);
      backedUp = true;
      if (!sameFile(before, await existingFile(backup), true) || !sameFile(before, await existingFile(target), true)) {
        throw new Error('目标文件已变更，请重新发起操作。');
      }
      signal?.throwIfAborted();
      await fs.rename(temporary, target);
    } else {
      await fs.link(temporary, target);
    }
    saved = true;
  } finally {
    if (staged) await fs.rm(temporary, {force:true});
    if (backedUp && !saved) await fs.rm(backup, {force:true});
  }
  return {saved:true,file:args.file,path:target,format,bytes:data.length,...metadata,...(backup ? {backup} : {})};
}

async function readOfficeFile(workspace, args, {safePath, redact = String, signal}) {
  const format = officeFormat(args.file);
  if (!format) throw new Error('请选择 .docx、.pptx 或 .xlsx 文件。');
  signal?.throwIfAborted();
  const target = await safePath(workspace, args.file);
  try {
    return {file:args.file,...await extractOffice(target, format, args, {signal,redact})};
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`无法读取 ${FORMAT_NAMES[format]} 文件。${redact(error.message).slice(0, 220)}`, {cause:error});
  }
}

module.exports = {OFFICE_TOOLS,OFFICE_TOOL_NAMES,isOfficeFile,createOfficeFile,readOfficeFile};
