'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { MAC_TOOLS, MAC_TOOL_METADATA, MacTools, validateMacArgs, runNative } = require('../src/mac-tools.cjs');
const interval = { start: '2026-11-09T00:00:00+08:00', end: '2026-11-10T00:00:00+08:00' };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('tools expose bounded schemas, stable resource locks, and no model-supplied approval bypass', () => {
  assert.equal(new Set(MAC_TOOLS.map(t => t.function.name)).size, 20);
  for (const tool of MAC_TOOLS) {
    assert.equal(tool.type, 'function'); assert.equal(tool.function.parameters.additionalProperties, false);
    assert.ok(MAC_TOOL_METADATA[tool.function.name].locks.length);
    assert.ok(!tool.function.parameters.properties.approved);
    assert.ok(!tool.function.parameters.properties._guard);
  }
  for (const name of ['mac_calendar_update', 'mac_reminders_complete', 'mac_notes_append', 'mac_mail_send_draft']) assert.equal(MAC_TOOL_METADATA[name].requiresApproval, true);
  assert.equal(MAC_TOOL_METADATA.mac_mail_create_draft.requiresApproval, false);
});

test('validation rejects ambiguous dates, invalid ranges, unsafe IDs, headers, and extra fields', () => {
  const bad = [
    ['mac_calendar_events', { ...interval, start: '2026-11-09' }],
    ['mac_calendar_events', { ...interval, start: '2026-02-30T00:00:00Z' }],
    ['mac_calendar_events', { ...interval, end: '2028-01-01T00:00:00Z' }],
    ['mac_calendar_events', { ...interval, end: interval.start }],
    ['mac_calendar_events', { ...interval, limit: 101 }],
    ['mac_mail_send_draft', { draftId: '1', approved: true }],
    ['mac_mail_send_draft', { draftId: '9007199254740993' }],
    ['mac_mail_read', { messageId: '1 or all messages' }],
    ['mac_mail_create_draft', { to: ['a@example.test\nBcc:x@example.test'], subject: 'hi', body: '' }],
    ['mac_mail_create_draft', { to: ['a@example.test'], subject: 'hi\nBcc:x', body: '' }],
    ['mac_calendar_update', { eventId: 'id', occurrenceStart: interval.start, expectedModifiedAt: '' }]
  ];
  for (const [name, args] of bad) assert.throws(() => validateMacArgs(name, args), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => validateMacArgs('mac_shell', {}), { code: 'UNKNOWN_TOOL' });
  assert.deepEqual(validateMacArgs('mac_calendar_events', interval), interval);
});

test('sensitive actions need fresh native preview and explicit true approval; cancellation writes nothing', async () => {
  const calls = [];
  const invoke = async request => { calls.push(request); return { preview: { to: ['a@example.test'], body: 'Actual body' }, guard: { revision: 'fresh' } }; };
  await assert.rejects(new MacTools({ invoke }).execute('mac_mail_send_draft', { draftId: '42' }), { code: 'APPROVAL_REQUIRED' });
  assert.equal(calls.length, 0);
  const denied = new MacTools({ invoke, approve: async prompt => { assert.match(prompt.preview, /Actual body/); return false; } });
  await assert.rejects(denied.execute('mac_mail_send_draft', { draftId: '42' }), { code: 'USER_CANCELLED' });
  assert.deepEqual(calls.map(c => c.name), ['_prepare']);
  calls.length = 0;
  const allowed = new MacTools({ invoke, approve: async () => true });
  await allowed.execute('mac_mail_send_draft', { draftId: '42' });
  assert.deepEqual(calls.map(c => c.name), ['_prepare', 'mac_mail_send_draft']);
  assert.deepEqual(calls[1].args._guard, { revision: 'fresh' });
});

test('aborting while approval is open prevents submission', async () => {
  const controller = new AbortController(), calls = [];
  const tools = new MacTools({ invoke: async r => { calls.push(r.name); return { preview: {}, guard: {} }; }, approve: async () => { controller.abort(); return true; } });
  await assert.rejects(tools.execute('mac_mail_send_draft', { draftId: '42' }, { signal: controller.signal }), { code: 'ABORT_ERR', mayHaveChanged: false });
  assert.deepEqual(calls, ['_prepare']);
});

test('request snapshots cannot change while queued and same-app operations serialize', async () => {
  let release; const calls = [];
  const tools = new MacTools({ invoke: async r => { calls.push(r); if (calls.length === 1) await new Promise(resolve => { release = resolve; }); return { items: [] }; } });
  const first = tools.execute('mac_notes_search', { query: 'first' }); await tick();
  const args = { query: 'second' }, next = tools.execute('mac_notes_search', args); args.query = 'changed';
  await tick(); assert.equal(calls.length, 1); release(); await Promise.all([first, next]);
  assert.equal(calls[1].args.query, 'second');
});

test('aborted native mutation suppresses stale success and reports unknown effect', async () => {
  const controller = new AbortController();
  const tools = new MacTools({ invoke: async () => { controller.abort(); return { created: true }; } });
  await assert.rejects(tools.execute('mac_notes_create', { title: 't', body: 'b' }, { signal: controller.signal }), { code: 'ABORT_ERR', mayHaveChanged: true, outcome: 'unknown' });
});

test('native transport writes JSON on stdin, handles split Unicode, and uses no shell', async () => {
  const input = '中文\n"; Application("Mail").send() // $(touch /tmp/never)';
  let observed;
  const spawnWorker = (binary, args, options) => {
    observed = { binary, args, options }; const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    let received = ''; child.stdin.on('data', chunk => { received += chunk; });
    child.stdin.on('finish', () => {
      assert.deepEqual(JSON.parse(received), { name: 'mac_notes_create', args: { title: 't', body: input } });
      const bytes = Buffer.from(JSON.stringify({ ok: true, result: { body: input } })), index = bytes.indexOf(Buffer.from('中')) + 1;
      child.stdout.write(bytes.subarray(0, index)); child.stdout.write(bytes.subarray(index)); child.emit('close', 0);
    }); return child;
  };
  const result = await runNative('/helper', { name: 'mac_notes_create', args: { title: 't', body: input } }, { spawnWorker });
  assert.equal(result.body, input); assert.deepEqual(observed.args, []); assert.ok(!observed.options.shell);
});

// Execute the exact embedded JXA source against tiny in-memory app objects, never real user data.
const source = fs.readFileSync(path.join(__dirname, '../native/mac-tools.swift'), 'utf8').split('let automationScript = #"""\n')[1].split('\n"""#')[0];
function jxa(request, applications = {}) {
  const raw = JSON.stringify(request);
  const context = { ObjC: { import() {}, unwrap: x => x }, $: { NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: raw } }, NSString: { alloc: { initWithDataEncoding: data => data } }, NSUTF8StringEncoding: 4 }, Application: id => { assert.ok(applications[id], `Unexpected app access: ${id}`); return applications[id]; } };
  return JSON.parse(vm.runInNewContext(source + '\nrun()', context));
}
function collection(items) { items.byId = id => items.find(item => String(item.id()) === String(id)) || { exists: () => false }; return items; }
function mockDraft() {
  let body = 'Hello', subject = 'Subject';
  const content = () => body; content.attachments = [];
  return { exists: () => true, id: () => 42, sender: () => 'me@example.test', toRecipients: [{ address: () => 'to@example.test' }], ccRecipients: [], bccRecipients: [], subject: () => subject, content, changeSubject: v => { subject = v; } };
}

test('actual JXA treats hostile strings as data and escapes Notes HTML', () => {
  const input = '<script>Application("Mail").send()</script> & "\n中文';
  const result = jxa({ name: '__selftest', args: { text: input } });
  assert.equal(result.result.text, input); assert.match(result.result.html, /&lt;script&gt;/); assert.match(result.result.html, /<br>中文/);
});

test('actual JXA send refuses stale snapshots and attachments; ordered JSON keys do not invalidate approval', () => {
  const draft = mockDraft(); let sent = 0;
  const mail = { outgoingMessages: collection([draft]), alwaysCcMyself: () => false, alwaysBccMyself: () => true, send: () => { sent++; return true; } };
  const apps = { 'com.apple.mail': mail };
  const prepared = jxa({ name: '_prepare', args: { tool: 'mac_mail_send_draft', arguments: { draftId: '42' } } }, apps);
  assert.equal(prepared.ok, true); assert.equal(sent, 0);
  const guard = Object.fromEntries(Object.entries(prepared.result.guard).sort(([a], [b]) => a.localeCompare(b)));
  const sentResult = jxa({ name: 'mac_mail_send_draft', args: { draftId: '42', _guard: guard } }, apps);
  assert.equal(sentResult.result.submitted, true); assert.equal(sentResult.result.deliveryConfirmed, false); assert.equal(sent, 1);
  draft.changeSubject('Changed since approval');
  const stale = jxa({ name: 'mac_mail_send_draft', args: { draftId: '42', _guard: guard } }, apps);
  assert.equal(stale.error.code, 'STALE_OBJECT'); assert.equal(stale.error.mayHaveChanged, false); assert.equal(sent, 1);
  draft.content.attachments.push({});
  const attached = jxa({ name: '_prepare', args: { tool: 'mac_mail_send_draft', arguments: { draftId: '42' } } }, apps);
  assert.equal(attached.error.code, 'ATTACHMENTS_UNSUPPORTED');
});

test('actual JXA Notes append checks revision and preserves escaping, refuses rich notes', () => {
  const date = '2026-11-09T01:02:03.000Z'; let html = '<div>Title</div><div>Old text</div>';
  const note = { exists: () => true, id: () => 'note-id', name: () => 'Title', modificationDate: () => new Date(date), creationDate: () => new Date(date), passwordProtected: () => false, shared: () => false, plaintext: () => 'Title\nOld text', attachments: [] };
  Object.defineProperty(note, 'body', { get: () => () => html, set: value => { html = value; } });
  const apps = { 'com.apple.Notes': { notes: collection([note]) } }, args = { noteId: 'note-id', expectedModifiedAt: date, text: '<script>evil()</script>' };
  const prepared = jxa({ name: '_prepare', args: { tool: 'mac_notes_append', arguments: args } }, apps);
  assert.equal(prepared.ok, true);
  const result = jxa({ name: 'mac_notes_append', args: { ...args, _guard: prepared.result.guard } }, apps);
  assert.equal(result.ok, true); assert.match(html, /Old text/); assert.match(html, /&lt;script&gt;/); assert.ok(!html.includes('<script>'));
  const stale = jxa({ name: '_prepare', args: { tool: 'mac_notes_append', arguments: { ...args, expectedModifiedAt: '2026-11-08T00:00:00Z' } } }, apps);
  assert.equal(stale.error.code, 'STALE_OBJECT');
  html = '<table><tr><td>Rich note</td></tr></table>';
  assert.equal(jxa({ name: '_prepare', args: { tool: 'mac_notes_append', arguments: args } }, apps).error.code, 'RICH_NOTE_UNSUPPORTED');
});

test('actual JXA creates and saves a draft without invoking send', () => {
  let saved = 0, sent = 0;
  const mail = {
    outgoingMessages: collection([]), alwaysCcMyself: () => false, alwaysBccMyself: () => false,
    OutgoingMessage: props => { const content=()=>props.content;content.attachments=[];return {exists:()=>true,id:()=>99,sender:()=>props.sender||'me@example.test',subject:()=>props.subject,content,toRecipients:[],ccRecipients:[],bccRecipients:[]}; },
    ToRecipient: props => ({address:()=>props.address}), CcRecipient: props => ({address:()=>props.address}), BccRecipient: props => ({address:()=>props.address}),
    save: () => { saved++; }, send: () => { sent++; return true; }
  };
  const result=jxa({name:'mac_mail_create_draft',args:{to:['a@example.test'],cc:['b@example.test'],bcc:[],subject:'Subject',body:'Hello "世界"\nSecond line'}},{'com.apple.mail':mail});
  assert.equal(result.ok,true);assert.equal(result.result.draft.draftId,'99');assert.equal(result.result.sent,false);
  assert.deepEqual(result.result.draft.to,['a@example.test']);assert.deepEqual(result.result.draft.cc,['b@example.test']);
  assert.equal(saved,1);assert.equal(sent,0);
});

test('native transport kills a cancelled process and distinguishes a possibly committed write', async () => {
  const controller = new AbortController(); let killed=0;
  const spawnWorker = () => {const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{killed++;};return child;};
  const pending=runNative('/helper',{name:'mac_notes_create',args:{}},{spawnWorker,signal:controller.signal,mutates:true});
  controller.abort();
  await assert.rejects(pending,{code:'ABORT_ERR',outcome:'unknown',mayHaveChanged:true});assert.equal(killed,1);
});
