const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const yauzl = require('yauzl');
const {redact,safePath} = require('../src/core.cjs');
const {OFFICE_TOOLS,createOfficeFile,readOfficeFile} = require('../src/office-tools.cjs');

const options = {safePath,redact,approve:async () => false};

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-office-test-'));
  t.after(() => fs.rm(directory, {recursive:true,force:true}));
  return directory;
}

async function parts(file, wanted) {
  const zip = await yauzl.openPromise(file, {autoClose:false});
  const contents = {};
  try {
    for await (const entry of zip.eachEntry()) {
      if (!wanted.includes(entry.fileName)) continue;
      const chunks = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
      contents[entry.fileName] = Buffer.concat(chunks).toString('utf8');
    }
  } finally {
    zip.close();
  }
  assert.equal(Object.keys(contents).length, wanted.length);
  return contents;
}

function word(title = '测试会议纪要') {
  return {
    file:'会议纪要.docx',title,
    sections:[{
      heading:'下周安排',
      paragraphs:['周三确认预算。\n周五验收。'],
      bullets:['主持人确认需求'],
      table:{headers:['任务','负责人'],rows:[['验收','测试用户']]},
    }],
  };
}

test('Office tools advertise each creation format and the bounded reader', () => {
  assert.deepEqual(OFFICE_TOOLS.map(tool => tool.function.name), [
    'create_word_document','create_powerpoint','create_excel_workbook','read_office_file',
  ]);
});

test('Word writes genuine editable paragraphs, native bullets and cells', async t => {
  const root = await workspace(t);
  const args = word();
  const result = await createOfficeFile('create_word_document', root, args, options);
  assert.equal(result.sections, 1);
  const xml = await parts(result.path, ['[Content_Types].xml','word/document.xml']);
  assert.match(xml['[Content_Types].xml'], /wordprocessingml\.document\.main\+xml/);
  assert.match(xml['word/document.xml'], /<w:pStyle w:val="Title"\/>/);
  assert.match(xml['word/document.xml'], /<w:numPr>/);
  assert.match(xml['word/document.xml'], /<w:tbl>/);
  assert.match(xml['word/document.xml'], /<w:t[^>]*>测试用户<\/w:t>/);
  const preview = await readOfficeFile(root, {file:args.file}, options);
  assert.match(preview.text, /测试会议纪要\n下周安排\n周三确认预算。\n周五验收。/);
  assert.equal(preview.truncated, false);
  assert.equal(preview.untrusted, true);
});

test('PowerPoint writes editable text in slide order with presenter notes', async t => {
  const root = await workspace(t);
  const file = '项目周报.pptx';
  const created = await createOfficeFile('create_powerpoint', root, {file,slides:[
    {title:'项目周报',subtitle:'四月',bullets:['已完成准备','正在测试'],notes:'先介绍准备工作。'},
    {title:'下一步',bullets:['安排验收']},
  ]}, options);
  const xml = await parts(created.path, ['ppt/slides/slide1.xml','ppt/slides/slide2.xml','ppt/notesSlides/notesSlide1.xml']);
  assert.match(xml['ppt/slides/slide1.xml'], /<a:t>项目周报<\/a:t>/);
  assert.match(xml['ppt/slides/slide2.xml'], /<a:t>安排验收<\/a:t>/);
  assert.match(xml['ppt/notesSlides/notesSlide1.xml'], /先介绍准备工作。/);
  const preview = await readOfficeFile(root, {file,start_slide:2,max_slides:1}, options);
  assert.equal(preview.slideCount, 2);
  assert.equal(preview.truncated, true);
  assert.match(preview.text, /第 2 页\n下一步\n安排验收/);
  assert.doesNotMatch(preview.text, /项目周报/);
});

test('Excel keeps typed cells, simple local formulas, and formula-looking literal text', async t => {
  const root = await workspace(t);
  const file = '台账.xlsx';
  const literal = '=WEBSERVICE("https://example.com/")';
  const result = await createOfficeFile('create_excel_workbook', root, {file,sheets:[
    {name:'日常台账',headers:['事项','金额','已结算'],rows:[
      ['收入',12,true],['支出',-4,false],['合计',null,''],['备注',literal,null],
    ],formulas:[{cell:'B4',formula:'=SUM(B2:B3)'}]},
    {name:'汇总表',rows:[[null]],formulas:[{cell:'A1',formula:"=IF('日常台账'!B4>=0,'日常台账'!B4,0)"}]},
  ]}, options);
  const xml = await parts(result.path, ['xl/worksheets/sheet1.xml','xl/worksheets/sheet2.xml','xl/sharedStrings.xml']);
  assert.match(xml['xl/worksheets/sheet1.xml'], /<pane[^>]*state="frozen"/);
  assert.match(xml['xl/worksheets/sheet1.xml'], /<c r="B2"><v>12<\/v><\/c>/);
  assert.match(xml['xl/worksheets/sheet1.xml'], /<c r="C2" t="b"><v>1<\/v><\/c>/);
  assert.match(xml['xl/worksheets/sheet1.xml'], /<f>SUM\(B2:B3\)<\/f>/);
  assert.match(xml['xl/worksheets/sheet2.xml'], /<f>IF\(/);
  assert.doesNotMatch(xml['xl/worksheets/sheet1.xml'], /<f>[^<]*WEBSERVICE/i);
  assert.match(xml['xl/sharedStrings.xml'], /WEBSERVICE/);
  const preview = await readOfficeFile(root, {file,sheet:'日常台账',range:'B2:C4'}, options);
  assert.deepEqual(preview.sheets, ['日常台账','汇总表']);
  assert.equal(preview.truncated, true);
  assert.match(preview.text, /B2: 12 \| C2: TRUE/);
  assert.match(preview.text, /B4: =SUM\(B2:B3\)/);
  assert.doesNotMatch(preview.text, /C1:|WEBSERVICE|工作表 汇总表/);
});

test('Excel rejects external, unsupported, and malformed formulas before creating a workbook', async t => {
  const root = await workspace(t);
  for (const formula of [
    '=WEBSERVICE("https://example.com/")',
    "='[external.xlsx]Sheet 1'!A1",
    '=cmd|"/C example"!A1',
    '=SUM(A1:A1000000)',
    '=1 2',
    '=SUM(A1:A3)+',
  ]) {
    await assert.rejects(createOfficeFile('create_excel_workbook', root, {
      file:'拒绝.xlsx',sheets:[{name:'工作表',rows:[[null]],formulas:[{cell:'A1',formula}]}],
    }, options), /公式仅支持/);
  }
  assert.deepEqual(await fs.readdir(root), []);
});

test('Denied and stale overwrite attempts preserve the current file', async t => {
  const root = await workspace(t);
  const original = await createOfficeFile('create_word_document', root, word(), options);
  const before = await fs.readFile(original.path);
  await assert.rejects(createOfficeFile('create_word_document', root, word('取消覆盖'), options), {
    code:'USER_CANCELLED',
  });
  assert.deepEqual(await fs.readFile(original.path), before);
  await assert.rejects(createOfficeFile('create_word_document', root, word('过期覆盖'), {
    ...options,approve:async () => {
      await fs.writeFile(original.path, '另一项编辑');
      return true;
    },
  }), /确认期间已变更/);
  assert.equal(await fs.readFile(original.path, 'utf8'), '另一项编辑');
  assert.deepEqual(await fs.readdir(root), [original.file]);
});

test('Approved overwrite keeps a byte-identical backup and writes a valid document', async t => {
  const root = await workspace(t);
  const original = await createOfficeFile('create_word_document', root, word(), options);
  const before = await fs.readFile(original.path);
  let approvals = 0;
  const updated = await createOfficeFile('create_word_document', root, word('更新纪要'), {
    ...options,approve:async request => {
      approvals++;
      assert.equal(request.description, original.file);
      assert.match(request.preview, /更新纪要/);
      return true;
    },
  });
  assert.equal(approvals, 1);
  assert.deepEqual(await fs.readFile(updated.backup), before);
  assert.match((await readOfficeFile(root,{file:updated.file},options)).text, /^更新纪要/);
  assert.equal((await fs.readdir(root)).length, 2);
});

test('Workspace boundaries, preview limits and damaged file errors apply to Office tools', async t => {
  const root = await workspace(t);
  const outside = await workspace(t);
  const outsideDocument = await createOfficeFile('create_word_document', outside, word(), options);
  await fs.symlink(outsideDocument.path, path.join(root,'越界.docx'));
  await assert.rejects(readOfficeFile(root, {file:'越界.docx'}, options), /工作目录之外/);
  await assert.rejects(createOfficeFile('create_word_document', root, {...word(),file:'../越界.docx'}, options), /超出/);
  await assert.rejects(createOfficeFile('create_word_document', root, {...word(),file:'错误.xlsx'}, options), /扩展名/);
  await fs.writeFile(path.join(root,'损坏.pptx'), '这不是 Office 文件');
  await assert.rejects(readOfficeFile(root, {file:'损坏.pptx'}, options), /无法读取 PowerPoint/);
  const document = await createOfficeFile('create_word_document', root, {
    ...word(),sections:[{paragraphs:['测'.repeat(1500)]}],
  }, options);
  const preview = await readOfficeFile(root, {file:document.file,max_chars:500}, options);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, 500);
});
