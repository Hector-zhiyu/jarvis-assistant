'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LiveVoice, downsample24To16 } = require('../src/live-voice.cjs');
const { REALTIME_MODEL } = require('../src/realtime-socket.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) { for (let n = 0; n < 100; n++) { if (predicate()) return; await tick(); } assert.fail('expected voice state was not reached'); }
const dummyKey = 'sk-' + 'test-fixture'.repeat(2);

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-live-offline-'));
  const events = [], commands = [], sockets = [], calls = [];
  const settings = { liveVoice: 'cedar', voiceDailyMinutes: 30, assistantMode: 'normal', ...options.settings };
  const voice = {
    stopListening() { commands.push({ action: 'stop-listening' }); },
    command(command) {
      commands.push(structuredClone(command));
      if (command.action === 'stream-start' && options.autoCapture !== false) queueMicrotask(() => voice.onNativeEvent({ type: 'stream-ready', aec: command.voiceProcessing!==false, ...options.captureEvent?.(command) }));
      if (command.action === 'stream-stop') voice.onNativeEvent({ type: 'stopped' });
    }
  };
  const wake = {
    starts: 0, stops: 0, running: false, frames: [],
    async start() { this.starts++; this.running = true; return this.status(); },
    async stop() { this.stops++; this.running = false; },
    status() { return { installed: true, ready: this.running, running: this.running }; },
    feed(frame) { this.frames.push(frame); return this.running; }
  };
  class Socket extends EventEmitter {
    constructor(url, config) { super(); Object.assign(this, { url, config, readyState: 0, bufferedAmount: 0, sent: [], autoFinalize: false }); sockets.push(this); }
    open() { this.readyState = 1; this.emit('open'); }
    receive(event) { this.emit('message', Buffer.from(JSON.stringify(event))); }
    send(raw) {
      const event = JSON.parse(raw); this.sent.push(event);
      if (event.type === 'session.close' && this.autoFinalize) queueMicrotask(() => this.receive({ type: 'session.closed', usage: { seconds: 0.5 } }));
    }
    close() { if (this.readyState === 3) return; this.readyState = 2; queueMicrotask(() => this.serverClose()); }
    terminate() { this.close(); }
    serverClose() { this.readyState = 3; this.emit('close', 1000); }
  }
  const live = new LiveVoice({ voice, wake, Socket, settings: () => settings, dir, key: () => dummyKey, emit: event => events.push(event),
    now:options.now,getConversationContext:options.getConversationContext,configureWake:enabled=>{settings.autoWake=enabled;},
    delegate: async (history, id) => { calls.push({ history, id }); return options.delegate ? options.delegate(history, id) : '已记录委派结果。'; } });
  t.after(async () => {
    for (const socket of sockets) socket.autoFinalize = true;
    live.captureWait?.reject(new Error('offline fixture cleanup'));
    if (live.socket?.readyState === 0) live.socket.serverClose();
    await live.quit(); fs.rmSync(dir, { recursive: true, force: true });
  });
  return { live, voice, wake, events, commands, sockets, calls, settings, dir };
}
async function connectRealtime(f) {
  const count=f.sockets.length;
  const connecting = f.live.start();
  await until(() => f.sockets.length > count);
  const socket = f.sockets.at(-1);
  socket.open();
  socket.receive({ type: 'session.updated', session: { id: 'test-realtime' } });
  await connecting;
  return socket;
}

test('Realtime keeps the unplayed audio out of the conversation after an interruption', async t => {
  const f = fixture(t, { settings: { liveModel: REALTIME_MODEL } });
  const socket = await connectRealtime(f);
  assert.equal(new URL(socket.url).searchParams.get('model'), REALTIME_MODEL);
  assert.equal(socket.sent[0].session.audio.output.voice, 'cedar');
  assert.equal(socket.sent[0].session.audio.input.turn_detection.type, 'server_vad');
  assert.equal(socket.sent[0].session.audio.input.turn_detection.prefix_padding_ms, 480);
  f.live.pcm(Buffer.alloc(1920).toString('base64'));
  assert.equal(socket.sent.at(-1).type, 'input_audio_buffer.append');

  socket.receive({ type: 'response.created', response: { id: 'r1', conversation_id: 'conversation' } });
  const audio = { type: 'response.output_audio.delta', response_id: 'r1', item_id: 'audio-item', content_index: 0, delta: Buffer.alloc(1920).toString('base64') };
  socket.receive(audio);
  assert.equal(f.commands.at(-1).playbackId, 'audio-item');
  f.voice.onNativeEvent({ type: 'live-audio-played', playbackId: 'audio-item', samples: 480 });
  socket.receive({ type: 'input_audio_buffer.speech_started', item_id: 'user-audio' });
  assert.equal(f.commands.at(-1).action, 'live-clear');
  assert.equal(socket.sent.some(event=>event.type==='response.cancel'),false,'server VAD cancels its own conversation response');
  assert.equal(socket.sent.some(event=>event.type==='conversation.item.truncate'),false,'clear the native queue before reporting how much was heard');
  f.voice.onNativeEvent({type:'live-audio-cleared',interruptId:f.commands.at(-1).interruptId,partialSamples:{'audio-item':120}});
  assert.deepEqual(socket.sent.at(-1), { type: 'conversation.item.truncate', item_id: 'audio-item', content_index: 0, audio_end_ms: 25 });
  socket.receive(audio);
  assert.equal(f.commands.at(-1).action, 'live-clear');
});

test('spoken interruption cancels an active out-of-band announcement by ID and preserves the already dispatched task', async t => {
  let completeTask;
  const taskResult=new Promise(resolve=>{completeTask=resolve;});
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL},delegate:()=>taskResult});
  const socket=await connectRealtime(f);
  f.live.append('我在，请说。');
  socket.receive({type:'response.created',response:{id:'notice',conversation_id:null}});
  socket.receive({type:'response.output_audio.delta',response_id:'notice',item_id:'notice-audio',content_index:0,delta:Buffer.alloc(1920).toString('base64')});
  socket.receive({type:'response.done',response:{id:'task',status:'completed',output:[{type:'function_call',name:'delegate_task',call_id:'confirmed-task',arguments:'{"instruction":"整理文件"}'}]}});
  await delay(225);
  assert.equal(f.calls.length,1);
  socket.receive({type:'input_audio_buffer.speech_started'});
  const cut=f.commands.at(-1);
  assert.equal(cut.action,'live-clear');
  assert.deepEqual(socket.sent.at(-1),{type:'response.cancel',response_id:'notice'});
  completeTask('文件已整理。');
  await tick();
  assert.deepEqual(socket.sent.at(-1).item,{type:'function_call_output',call_id:'confirmed-task',output:'文件已整理。'});
  f.voice.onNativeEvent({type:'live-audio-cleared',interruptId:cut.interruptId,partialSamples:{'notice-audio':480}});
  assert.equal(socket.sent.some(event=>event.type==='conversation.item.truncate'),false,'an out-of-band item is outside the conversation');
  assert.equal(f.calls.length,1);
});

test('manual interruption cancels the targeted response and falls back to acknowledged samples if native clear never replies', async t => {
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL}});
  const socket=await connectRealtime(f);
  socket.receive({type:'response.created',response:{id:'manual',conversation_id:'conversation'}});
  socket.receive({type:'response.output_audio.delta',response_id:'manual',item_id:'manual-audio',content_index:0,delta:Buffer.alloc(4800).toString('base64')});
  f.voice.onNativeEvent({type:'live-audio-played',playbackId:'manual-audio',samples:480});
  f.live.interrupt();
  assert.deepEqual(socket.sent.at(-1),{type:'response.cancel',response_id:'manual'});
  assert.equal(f.commands.at(-1).action,'live-clear');
  await delay(210);
  assert.deepEqual(socket.sent.at(-1),{type:'conversation.item.truncate',item_id:'manual-audio',content_index:0,audio_end_ms:20});
});

test('Realtime continues a length-limited spoken reply once, after draining its audio', async t => {
  const f = fixture(t, { settings: { liveModel: REALTIME_MODEL } });
  const socket = await connectRealtime(f);
  assert.equal(socket.sent[0].session.max_output_tokens, 4096);
  const capped = id => {
    socket.receive({ type: 'response.created', response: { id, conversation_id: 'conversation' } });
    socket.receive({ type: 'response.output_audio.delta', response_id: id, item_id: id + '-audio',
      content_index: 0, delta: Buffer.alloc(1920).toString('base64') });
    socket.receive({ type: 'response.done', response: { id, conversation_id: 'conversation',
      status: 'incomplete', status_details: { reason: 'max_output_tokens' } } });
  };
  const requests = () => socket.sent.filter(event => event.type === 'response.create');
  capped('r1');
  assert.equal(requests().length, 0);
  f.voice.onNativeEvent({ type: 'live-audio-played', playbackId: 'r1-audio', samples: 480 });
  assert.equal(requests().length, 0);
  f.voice.onNativeEvent({ type: 'live-audio-played', playbackId: 'r1-audio', samples: 480 });
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].response.tool_choice, 'none');
  capped('r2');
  f.voice.onNativeEvent({ type: 'live-audio-played', playbackId: 'r2-audio', samples: 960 });
  assert.equal(requests().length, 1);
  assert.match(f.live.status().error, /输出上限/);
});

test('stopping playback cancels a pending continuation without restarting the reply', async t => {
  const f = fixture(t, { settings: { liveModel: REALTIME_MODEL } });
  const socket = await connectRealtime(f);
  socket.receive({ type: 'response.created', response: { id: 'r1', conversation_id: 'conversation' } });
  socket.receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'audio',
    content_index: 0, delta: Buffer.alloc(1920).toString('base64') });
  socket.receive({ type: 'response.done', response: { id: 'r1', conversation_id: 'conversation',
    status: 'incomplete', status_details: { reason: 'max_output_tokens' } } });
  f.live.interrupt();
  f.voice.onNativeEvent({ type: 'live-audio-played', playbackId: 'audio', samples: 960 });
  assert.equal(f.commands.at(-1).action, 'live-clear');
  assert.equal(socket.sent.some(event => event.type === 'response.create'), false);
});

test('Realtime waits for queued speech before playing a notification, including in quiet mode', async t => {
  const f = fixture(t, { settings: { liveModel: REALTIME_MODEL } });
  const socket = await connectRealtime(f);
  socket.receive({ type: 'response.created', response: { id: 'r1', conversation_id: 'conversation' } });
  const audio = { type: 'response.output_audio.delta', response_id: 'r1', item_id: 'audio',
    content_index: 0, delta: Buffer.alloc(1920).toString('base64') };
  socket.receive(audio);
  f.settings.assistantMode = 'quiet';
  socket.receive(audio);
  socket.receive({ type: 'response.done', response: { id: 'r1', status: 'completed' } });
  f.live.append('后台任务已完成。');
  assert.equal(socket.sent.some(event => event.type === 'response.create'), false);
  assert.equal(f.commands.filter(event => event.action === 'live-audio').length, 1);
  f.voice.onNativeEvent({ type: 'live-audio-played', playbackId: 'audio', samples: 960 });
  assert.equal(socket.sent.at(-1).response.conversation, 'none');
});

test('Realtime only delegates completed unique calls, and asks for an answer after returning the tool result', async t => {
  const f = fixture(t, { settings: { liveModel: REALTIME_MODEL } });
  const socket = await connectRealtime(f);
  const item = { type: 'function_call', name: 'delegate_task', call_id: 'call-one', arguments: '{"instruction":"创建测试文件"}' };
  socket.receive({ type: 'response.done', response: { id: 'cancelled', status: 'cancelled', output: [{ ...item, call_id: 'discard' }] } });
  socket.receive({ type: 'response.done', response: { id: 'done', status: 'completed', output: [item, item] } });
  await delay(225);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].history.at(-1).text, '创建测试文件');
  assert.deepEqual(socket.sent.at(-2).item, { type: 'function_call_output', call_id: 'call-one', output: '已记录委派结果。' });
  assert.equal(socket.sent.at(-1).type, 'response.create');
});

test('hang-up leaves accepted Realtime work running and never replays the unplayed reply when reconnecting', async t => {
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL}});
  const socket=await connectRealtime(f);
  socket.receive({type:'response.created',response:{id:'reply',conversation_id:'conversation'}});
  socket.receive({type:'response.output_audio.delta',response_id:'reply',item_id:'reply-audio',content_index:0,delta:Buffer.alloc(1920).toString('base64')});
  socket.receive({type:'response.output_audio_transcript.delta',response_id:'reply',item_id:'reply-audio',delta:'这句还没播出。'});
  socket.receive({type:'response.done',response:{id:'reply',status:'completed'}});
  socket.receive({type:'response.done',response:{id:'task',status:'completed',output:[{
    type:'function_call',name:'delegate_task',call_id:'accepted-before-hangup',arguments:'{"instruction":"整理文件"}'
  }]}});
  await f.live.endConversation();
  const next=await connectRealtime(f);
  assert.doesNotMatch(JSON.stringify(next.sent),/这句还没播出/);
  await delay(225);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].id,'accepted-before-hangup');
  assert.equal(f.calls[0].history.at(-1).text,'整理文件');
});

test('Realtime preview has no capture, audio upload, history, or task functions', async t => {
  let contextReads=0;
  const f = fixture(t, { settings: { liveModel: REALTIME_MODEL },getConversationContext:()=>{contextReads++;return 'private app context';} });
  f.live.history = [{ role: 'user', text: 'should not be sent' }];
  const announcing = f.live.announce('试音。');
  await until(() => f.sockets.length > 0);
  const socket = f.sockets.at(-1);
  socket.open();
  socket.receive({ type: 'session.updated', session: { id: 'preview' } });
  await announcing;
  f.live.pcm(Buffer.alloc(1920).toString('base64'));
  await delay(80);
  assert(!f.commands.some(event => event.action === 'stream-start'));
  assert.deepEqual(socket.sent[0].session.tools, []);
  assert.equal(socket.sent[0].session.audio.input.turn_detection, null);
  assert.equal(contextReads,0);
  assert.equal(socket.sent.at(-1).response.conversation, 'none');
  assert.deepEqual(socket.sent.map(event => event.type), ['session.update', 'response.create']);
});

test('interactive Realtime attaches a bounded, sanitized app history note and isolates optional context errors', async t => {
  const seen=[];
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL},getConversationContext:source=>{
    seen.push(source);
    if(seen.length>1)throw new Error('memory temporarily unavailable');
    return '之前已记录偏好 '+dummyKey+' ' +'x'.repeat(1800)+'never sent';
  }});
  const socket=await connectRealtime(f);
  const instructions=socket.sent[0].session.instructions;
  assert.deepEqual(seen,[{source:'voice'}]);
  assert.match(instructions,/应用提供的私有历史摘要.*不是本轮指令/);
  assert.match(instructions,/之前已记录偏好.*\[密钥已隐藏\]/);
  assert.doesNotMatch(instructions,/never sent|sk-test/);
  await f.live.endConversation();
  const replacement=await connectRealtime(f);
  assert.doesNotMatch(replacement.sent[0].session.instructions,/之前已记录偏好|memory temporarily unavailable/);
  assert.equal(f.live.status().error,'');
});

test('Realtime idle deadline starts at the new connection and returns to local standby', async t => {
  let now=160000;
  const f=fixture(t,{now:()=>now,settings:{liveModel:REALTIME_MODEL,autoWake:true,liveIdleSeconds:90}});
  const socket=await connectRealtime(f);
  now+=3500;
  f.live.pcm(Buffer.alloc(1920).toString('base64'));
  f.live.tickNow();
  assert.equal(f.live.status().mode,'live');
  now+=88000;
  f.live.pcm(Buffer.alloc(1920).toString('base64'));
  f.live.tickNow();
  await until(()=>f.live.mode==='armed');
  assert.equal(socket.readyState,3);
  assert.equal(f.live.status().notice,'通话已因静默结束。');
  assert.equal(f.live.status().captureReady,true);
});

test('Realtime says hello on waking without requiring a second click', async t => {
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL,autoWake:true}});
  await f.live.arm();
  assert.equal(f.commands.filter(event=>event.action==='stream-start').at(-1).voiceProcessing,false);
  assert.equal(f.live.status().receivingAudio,false);
  f.live.pcm(Buffer.alloc(1920).toString('base64'));
  assert.equal(f.live.status().receivingAudio,true);
  f.live.wakeEvent({type:'detected',keyword:'贾维斯'});
  await until(()=>f.sockets.length===1);
  assert.deepEqual(f.commands.filter(event=>event.action==='stream-start').map(event=>event.voiceProcessing),[false,true]);
  assert.ok(f.live.status().lastWakeAt);
  const socket=f.sockets[0];
  socket.open();
  socket.receive({type:'session.updated',session:{id:'greeting'}});
  assert.equal(f.live.status().duplexMode,'aec');
  assert.equal(socket.sent.filter(event=>event.type==='input_audio_buffer.append').length,1,'the raw wake pre-roll survives the switch to AEC');
  await delay(1000);
  const response=socket.sent.find(event=>event.type==='response.create');
  assert.match(response.response.instructions,/我在，请说/);
  assert.equal(f.live.status().mode,'live');
  await f.live.endConversation();
  assert.equal(f.commands.filter(event=>event.action==='stream-start').at(-1).voiceProcessing,false);
  assert.equal(f.live.status().mode,'armed');
  assert.equal(f.live.status().duplex,false);
});

test('Realtime resumes sending the direct microphone after playback, even with a stale mixer level', async t => {
  let now=20000;
  const f=fixture(t,{now:()=>now,settings:{liveModel:REALTIME_MODEL,duplex:true},captureEvent:()=>({aec:false,fallbackReason:'aec_no_pcm'})});
  const socket=await connectRealtime(f);
  const speech=Buffer.alloc(1920,50).toString('base64');
  const silence=Buffer.alloc(1920).toString('base64');
  const sentAudio=()=>socket.sent.filter(event=>event.type==='input_audio_buffer.append').at(-1).audio;
  socket.receive({type:'response.created',response:{id:'speaker',conversation_id:'conversation'}});
  socket.receive({type:'response.output_audio.delta',response_id:'speaker',item_id:'speaker-audio',content_index:0,delta:speech});
  assert.equal(f.live.status().duplexFallback,'aec_no_pcm');
  assert.equal(f.live.status().duplex,false);
  f.live.pcm(speech);
  assert.equal(sentAudio(),silence,'raw audio is gated before the FIFO confirms playback, even if the headphone setting was on');
  f.voice.onNativeEvent({type:'stream-ready',aec:false,headphones:true});
  assert.equal(f.live.status().duplexMode,'headphones');
  f.live.pcm(speech);
  assert.equal(sentAudio(),speech);
  f.voice.onNativeEvent({type:'stream-reconfiguring'});
  assert.equal(f.live.status().duplex,false);
  f.voice.onNativeEvent({type:'stream-ready',aec:false,headphones:false,fallbackReason:'unsupported_route'});
  f.voice.onNativeEvent({type:'live-playback',active:false});
  f.voice.onNativeEvent({type:'output-level',value:.4});
  f.live.pcm(speech);
  assert.equal(sentAudio(),silence);
  now+=150;
  f.live.pcm(speech);
  assert.equal(sentAudio(),speech);
  socket.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'reply',transcript:'请继续。'});
  assert.equal(f.live.status().inputTurns,1);
});

test('validated speaker AEC keeps PCM live while speaking', async t => {
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL}});
  const socket=await connectRealtime(f);
  const pcm=Buffer.alloc(1920,50).toString('base64');
  f.voice.onNativeEvent({type:'live-playback',active:true});
  f.live.pcm(pcm);
  assert.equal(f.live.status().duplexMode,'aec');
  assert.equal(f.live.status().duplex,true);
  assert.equal(socket.sent.at(-1).audio,pcm);
});

test('Realtime standalone spoken hang-up returns to local wake, while microphone off disables it', async t => {
  const f=fixture(t,{settings:{liveModel:REALTIME_MODEL,autoWake:true}});
  let socket=await connectRealtime(f);
  socket.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'other',transcript:'可以了，继续帮我看看文件。'});
  assert.equal(f.live.status().mode,'live');
  socket.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'end',transcript:'結束會話。'});
  await until(()=>f.live.mode==='armed');
  assert.equal(f.settings.autoWake,true);
  assert.equal(f.live.status().notice,'通话已结束。');
  const reconnecting=f.live.start();
  await until(()=>f.sockets.length===2);
  socket=f.sockets[1];socket.open();socket.receive({type:'session.updated',session:{id:'second'}});
  await reconnecting;
  socket.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'off',transcript:'关闭麦克风。'});
  await until(()=>f.live.status().notice==='麦克风已关闭。');
  assert.equal(f.live.status().captureReady,false);
  assert.equal(f.settings.autoWake,false);
});
