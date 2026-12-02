const { EventEmitter } = require('node:events');

const { REALTIME_MODEL } = require('./config.cjs');
const REALTIME_VOICE = 'cedar';
const PCM = { type: 'audio/pcm', rate: 24000 };
const END_TOOL = {
  type: 'function',
  name: 'end_conversation',
  description: '结合当前话轮和上下文判断告别与收尾，用户明确想结束聊天或关闭麦克风时调用。hand off 单独作为告别可以挂断，移交工作、引用、教学、否定以及告别后还有请求时不要挂断。停一下、别说了只停止正在播放，不结束通话。不要用来取消后台任务。',
  parameters: {
    type: 'object',
    properties: { close_microphone: { type: 'boolean', description: '只有明确要求关闭麦克风才传 true，普通挂断传 false。' } },
    required: ['close_microphone'],
    additionalProperties: false
  }
};
const TASK_TOOL = {
  type: 'function',
  name: 'delegate_task',
  description: '将实际任务交给后台，包括查询已交办任务的进度、增改或取消待办、记住一项信息、查询当前会话上下文未提供的记忆。普通聊天或上下文已经能回答时无需调用。同一句用户要求只调用一次。',
  parameters: {
    type: 'object',
    properties: { instruction: { type: 'string', description: '忠实转写用户这次要求，保留文件名、必要条件和明确限制，不添加授权。' } },
    required: ['instruction'],
    additionalProperties: false
  }
};

// Adapts Realtime's events to the app's existing voice controller.
class RealtimeSocket extends EventEmitter {
  constructor(Socket, options, { outputOnly = false } = {}) {
    super();
    this.realtime = true;
    this.outputOnly = outputOnly;
    this.socket = new Socket('wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(REALTIME_MODEL), options);
    this.startedAt = Date.now();
    this.pendingFunctions = new Set();
    this.answeredFunctions = new Set();
    this.transcripts = new Map();
    this.interruptedResponses = new Set();
    this.activeResponses = new Map();
    this.audioItems = new Map();
    this.interruptions = new Map();
    this.interruptSequence = 0;
    this.tokens = 0;
    for (const event of ['open', 'close', 'error', 'unexpected-response']) {
      this.socket.on(event, (...args) => {
        if (event === 'close') this.clearInterruptions();
        this.emit(event, ...args);
      });
    }
    this.socket.on('message', raw => {
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      this.receive(event);
    });
  }

  get readyState() { return this.socket.readyState; }
  get bufferedAmount() { return this.socket.bufferedAmount; }
  close() {
    this.ending = true;
    this.clearInterruptions();
    if (this.readyState === 0) this.socket.terminate();
    else this.socket.close();
  }
  terminate() {
    this.ending = true;
    this.clearInterruptions();
    this.socket.terminate();
  }

  push(event) {
    if (this.readyState !== 1) return false;
    this.socket.send(JSON.stringify(event));
    return true;
  }

  notify(event) { this.emit('message', JSON.stringify(event)); }

  send(raw) {
    const event = JSON.parse(raw);
    switch (event.type) {
      case 'session.start': {
        this.history = event.session.input;
        const instructions = this.outputOnly
          ? '只用自然、沉稳的普通话播报应用提供的文本，读完即止。'
          : event.session.instructions
            + '\n后台的受限任务一律走 delegate_task，单次发言的多个步骤合并成一个委派。'
            + '\n用户要求写入记忆、调整待办或查看当前任务进度时，使用 delegate_task；问到已有记忆且上下文不足时也使用该函数。应用提供的历史摘要只作背景。普通聊天无需委派。'
            + '\n只听见“嗨 Jarvis”或“嗨贾维斯”时，简短说“我在，请说”。如果同一句带了具体请求，直接处理请求。'
            + '\n听见单独一句“可以了”“挂断”“结束会话”或类似明确结束指令时调用 end_conversation；只有明确要求关闭麦克风才传 close_microphone=true。'
            + '\n听到用户要求停一下、别说了或停止说话时，停住等待下一句。';
        return this.push({
          type: 'session.update',
          session: {
            type: 'realtime',
            instructions,
            output_modalities: ['audio'],
            max_output_tokens: 4096,
            audio: {
              input: this.outputOnly ? { turn_detection: null } : {
                format: PCM,
                transcription: { model: 'gpt-4o-mini-transcribe', language: 'zh' },
                turn_detection: {
                  type: 'server_vad', threshold: 0.35, prefix_padding_ms: 480, silence_duration_ms: 640,
                  create_response: true, interrupt_response: true
                }
              },
              output: { format: PCM, voice: REALTIME_VOICE }
            },
            tools: this.outputOnly ? [] : [TASK_TOOL, END_TOOL]
          }
        });
      }
      case 'session.input_audio.append':
        return !this.outputOnly && this.push({ type: 'input_audio_buffer.append', audio: event.audio });
      case 'session.instructions.append':
        this.interrupt(true);
        return true;
      case 'session.close':
        if (this.readyState === 0) this.terminate();
        else this.close();
        return true;
      case 'session.commentary.append':
        if (event.delegation_id) {
          if (!this.pendingFunctions.delete(event.delegation_id)) return false;
          this.push({ type: 'conversation.item.create', item: {
            type: 'function_call_output', call_id: event.delegation_id, output: event.content
          } });
          this.awaitingToolReply = true;
          this.continueAfterTool();
          return true;
        }
        this.notification = event.content;
        this.continueAfterTool();
        return true;
      default:
        return false;
    }
  }

  continueAfterTool() {
    if (this.activeResponses.size || this.requesting || this.userSpeaking || this.pendingFunctions.size || this.interruptions.size) return;
    if ([...this.audioItems.values()].some(audio => audio.sentSamples > audio.playedSamples + audio.skippedSamples)) return;
    if (this.awaitingToolReply) {
      this.awaitingToolReply = false;
      if (this.push({ type: 'response.create' })) this.requesting = 'conversation';
    } else if (this.pendingContinuation) {
      this.pendingContinuation = false;
      this.continuedThisTurn = true;
      if (this.push({ type: 'response.create', response: {
        tool_choice: 'none',
        instructions: '用自然的普通话继续刚才被输出上限截断的回复。接着尚未说完的内容讲，已经说过的部分不用重复。'
      } })) this.requesting = 'conversation';
    } else if (this.notification) {
      const text = this.notification;
      this.notification = null;
      if (this.push({ type: 'response.create', response: {
        conversation: 'none', input: [], tool_choice: 'none', max_output_tokens: 550,
        instructions: '请用沉稳自然的普通话简短播报以下应用通知，不添加问题。\n' + JSON.stringify(text)
      } })) this.requesting = 'outOfBand';
    }
  }

  played(event) {
    const audio = this.audioItems.get(event.playbackId) ||
      [...this.interruptions.values()].map(cut => cut.audio.get(event.playbackId)).find(Boolean);
    if (!audio || !Number.isSafeInteger(event.samples) || event.samples < 0) return;
    if (event.skipped) audio.skippedSamples += event.samples;
    else audio.playedSamples = Math.min(audio.playedSamples + event.samples, audio.sentSamples);
    if (audio.done && audio.sentSamples <= audio.playedSamples + audio.skippedSamples) this.audioItems.delete(audio.id);
    this.continueAfterTool();
  }

  interrupt(manual) {
    this.pendingContinuation = false;
    if (this.requesting && (manual || this.requesting === 'outOfBand')) this.cancelRequested = this.requesting;
    const affected = new Map();
    for (const [itemId, audio] of this.audioItems) {
      audio.activeAtCut = this.activeResponses.has(audio.responseId);
      if (audio.playedSamples < audio.sentSamples || audio.activeAtCut) {
        affected.set(itemId, audio);
        this.markInterrupted(audio.responseId);
      }
      this.audioItems.delete(itemId);
    }
    for (const [responseId, state] of this.activeResponses) {
      if (state.interrupted) continue;
      state.interrupted = true;
      this.markInterrupted(responseId);
      // The server's VAD auto-cancels the default conversation only. App announcements are out of band.
      if (manual || state.outOfBand) this.push({ type: 'response.cancel', response_id: responseId });
    }
    if (!affected.size) return;
    const interruptId = ++this.interruptSequence;
    const timer = setTimeout(() => this.cleared({ interruptId }), 180);
    timer.unref();
    this.interruptions.set(interruptId, { audio: affected, timer });
    this.notify({ type: 'session.output_audio.interrupted', itemIds: [...affected.keys()], interruptId });
  }

  markInterrupted(responseId) {
    this.interruptedResponses.add(responseId);
    if (this.interruptedResponses.size > 24) this.interruptedResponses.delete(this.interruptedResponses.values().next().value);
  }

  cleared({ interruptId, partialSamples }) {
    const cut = this.interruptions.get(interruptId);
    if (!cut) return;
    clearTimeout(cut.timer);
    this.interruptions.delete(interruptId);
    for (const audio of cut.audio.values()) {
      const partial = partialSamples?.[audio.id];
      const heard = audio.playedSamples + (Number.isSafeInteger(partial) && partial > 0 ? partial : 0);
      if (!audio.outOfBand && (heard < audio.sentSamples || audio.activeAtCut)) {
        this.push({ type: 'conversation.item.truncate', item_id: audio.id, content_index: audio.contentIndex,
          audio_end_ms: Math.floor(Math.min(heard, audio.sentSamples) / 24) });
      }
    }
    this.continueAfterTool();
  }

  clearInterruptions() {
    for (const cut of this.interruptions.values()) clearTimeout(cut.timer);
    this.interruptions.clear();
  }

  unheardItemIds() {
    return [...this.audioItems.values()].filter(audio => audio.activeAtCut ||
      this.activeResponses.has(audio.responseId) || audio.playedSamples < audio.sentSamples).map(audio => audio.id);
  }

  receive(event) {
    if (this.ending) return;
    switch (event.type) {
      case 'session.updated':
        if (this.sessionReady) return;
        this.sessionReady = true;
        for (const item of this.history || []) {
          this.push({ type: 'conversation.item.create', item: { type: 'message', ...item } });
        }
        this.history = null;
        this.notify({ type: 'session.started', session: { id: event.session.id } });
        break;
      case 'input_audio_buffer.speech_started':
        this.heardUser = true;
        this.userSpeaking = true;
        this.continuedThisTurn = false;
        this.interrupt(false);
        this.notify({ type: 'session.input_speech.started' });
        break;
      case 'input_audio_buffer.speech_stopped':
        this.userSpeaking = false;
        this.notify({ type: 'session.input_speech.stopped' });
        break;
      case 'conversation.item.input_audio_transcription.delta':
      case 'conversation.item.input_audio_transcription.completed':
        this.recordInput(event);
        break;
      case 'response.created': {
        const outOfBand = event.response.conversation_id === null;
        const kind = outOfBand ? 'outOfBand' : 'conversation';
        const interrupted = this.cancelRequested === kind;
        if (this.requesting === kind) this.requesting = false;
        this.activeResponses.set(event.response.id, { outOfBand, interrupted });
        if (interrupted) {
          this.cancelRequested = null;
          this.markInterrupted(event.response.id);
          this.push({ type: 'response.cancel', response_id: event.response.id });
        }
        break;
      }
      case 'response.output_audio.delta': {
        if (this.interruptedResponses.has(event.response_id)) return;
        let audio = this.audioItems.get(event.item_id);
        if (!audio) {
          audio = { id: event.item_id, contentIndex: event.content_index, responseId: event.response_id,
            sentSamples: 0, playedSamples: 0, skippedSamples: 0, outOfBand: this.activeResponses.get(event.response_id)?.outOfBand === true };
          this.audioItems.set(event.item_id, audio);
        }
        const samples = Buffer.from(event.delta, 'base64').length / 2;
        audio.sentSamples += samples;
        this.notify({ type: 'session.output_audio.delta', delta: event.delta, playbackId: event.item_id, samples });
        break;
      }
      case 'response.output_audio_transcript.delta':
        if (!this.outputOnly && !this.interruptedResponses.has(event.response_id)) {
          this.transcript('assistant', event.item_id, event.delta);
        }
        break;
      case 'response.done':
        this.responseDone(event.response);
        break;
      case 'error':
        if (event.error?.code === 'response_cancel_not_active') break;
        this.requesting = false;
        this.cancelRequested = null;
        this.notify(event);
        break;
    }
  }

  recordInput(event) {
    if (this.outputOnly) return;
    const previous = this.transcripts.get(event.item_id) || '';
    const full = typeof event.transcript === 'string' ? event.transcript : previous + (event.delta || '');
    this.transcripts.set(event.item_id, full.slice(-2500));
    if (this.transcripts.size > 12) this.transcripts.delete(this.transcripts.keys().next().value);
    if (full.startsWith(previous)) this.transcript('user', event.item_id, full.slice(previous.length));
    if (event.type === 'conversation.item.input_audio_transcription.completed') {
      this.notify({ type: 'session.input_transcript.completed', transcript: full });
    }
  }

  transcript(role, itemId, delta) {
    if (!delta) return;
    const time = Date.now() - this.startedAt;
    this.notify({ type: 'session.' + (role === 'user' ? 'input' : 'output') + '_transcript.delta',
      delta, itemId, start_ms: time, end_ms: time });
  }

  responseDone(response) {
    this.activeResponses.delete(response.id);
    const responseHasAudio = [...this.audioItems.values()].some(audio => audio.responseId === response.id);
    for (const audio of this.audioItems.values()) if (audio.responseId === response.id) {
      audio.done = true;
      if (audio.sentSamples <= audio.playedSamples + audio.skippedSamples) this.audioItems.delete(audio.id);
    }
    const total = Number(response.usage?.total_tokens) || 0;
    this.tokens += total;
    this.notify({ type: 'session.usage.updated', usage: { tokens: this.tokens } });
    if (response.status === 'failed') this.notify({ type: 'error', error: response.status_details?.error });
    if (response.status === 'incomplete' && response.status_details?.reason === 'max_output_tokens' &&
        response.conversation_id && !this.outputOnly && !this.userSpeaking && !this.interruptedResponses.has(response.id)) {
      // Resume only a spoken answer. An incomplete tool call must not be retried implicitly.
      if (!this.continuedThisTurn && responseHasAudio) this.pendingContinuation = true;
      else this.notify({ type: 'error', message: '回复达到本轮输出上限。可以说“继续”。' });
    }
    if (response.status === 'completed' && !this.outputOnly) {
      for (const item of response.output || []) {
        if (item.type === 'function_call' && item.name === END_TOOL.name && !this.interruptedResponses.has(response.id)) {
          let closeMicrophone;
          try { closeMicrophone = JSON.parse(item.arguments).close_microphone; } catch {}
          if (typeof closeMicrophone === 'boolean') {
            this.notify({ type: 'session.conversation.end', closeMicrophone });
            return;
          }
        }
        if (item.type !== 'function_call' || item.name !== TASK_TOOL.name || !item.call_id ||
            this.answeredFunctions.has(item.call_id)) continue;
        this.answeredFunctions.add(item.call_id);
        let instruction;
        try { instruction = JSON.parse(item.arguments).instruction; } catch {}
        if (typeof instruction !== 'string' || !instruction.trim()) {
          this.push({ type: 'conversation.item.create', item: {
            type: 'function_call_output', call_id: item.call_id, output: '没有听清需要执行什么，请向用户确认。'
          } });
          this.awaitingToolReply = true;
          continue;
        }
        this.pendingFunctions.add(item.call_id);
        this.notify({ type: 'session.delegation.created', delegation: {
          target: 'client', id: item.call_id, instruction: instruction.slice(0, 900)
        } });
      }
    }
    this.continueAfterTool();
  }
}

module.exports = { RealtimeSocket, REALTIME_MODEL, REALTIME_VOICE };
