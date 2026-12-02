'use strict';
const $=s=>document.querySelector(s), api=window.jarvis;
let state, busy=false, phase='idle', draft=null, activeRun=null, attachment=null, activeTab='jobs';
let liveState={mode:'off',connected:false},liveBubble=null,liveBubbleRole=null;
let inputLevel=0,outputLevel=0,voiceEpoch=0,speaking=false,playbackActive=false;
let listening=false,listenMode=null,wakeEnabled=false,followupUntil=0,toastTimer,selectedTask;
let speechQueue=[],voicePumpRunning=false,pendingCommands=[],suppressedVoiceRun=null,sentenceBuffer=new VoicePolicy.SentenceBuffer(),lastReply='',playbackReference='',referenceUntil=0,bargeInAt=0,nativeAEC=false,nativeDuplex=false,lastInteractionAt=0,agentPhase='idle',cameraStream=null,voices=[];
const cpuSamples=[];
let nowDayKey='', fetchDashboard=null, agendaRequestDay='';
let dashboard={calendar:{status:'loading',events:[]},files:[],capabilities:[],storage:null};
let snapshotLoaded=false, snapshotError=false;
let calendarDate=new Date();
let visibleMonth=new Date(calendarDate.getFullYear(),calendarDate.getMonth(),1);
const zhNumber=new Intl.NumberFormat('zh-CN');
const calendarDateLabel=new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'short'});
const monthLabel=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long'});
const fullDateLabel=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',weekday:'long'});
let verified=false;
let detailVisible=false,engineReady=false,projectionTimer=null,compactReply='',compactTranscript='',compactNotice='',voiceCapabilities=null,voiceCheckBusy=false,listenStarting=false,autoWakeBlocked=false,coreRaf=null;
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
const labels={idle:['STANDBY','随时待命','文字、语音，或交给我一个任务。'],thinking:['PROCESSING','正在思考','正在理解你的请求…'],working:['EXECUTING','正在处理','执行进度与结果会显示在下方。'],listening:['LISTENING','我在听','说完后稍停片刻，或再次点击麦克风停止。'],speaking:['VOICE ACTIVE','正在汇报','可以直接开口打断，也可以按 Esc 停止朗读。'],error:['ATTENTION','需要你的注意','请查看对话中的具体说明。']};
function toast(text){compactNotice=text;publishCompanion();clearTimeout(toastTimer);$('#toast').textContent=text;$('#toast').hidden=false;toastTimer=setTimeout(()=>{$('#toast').hidden=true;if(compactNotice===text){compactNotice='';publishCompanion();}},5200);}
function describeVoice(){
  const local=state?.settings.speechMode==='local';
  const raw=local?(listening?(listenMode==='wake'?'armed':'live'):'off'):liveState.mode;
  const issue=local?'':(liveState.error||'');
  const notice=local?'':(liveState.notice||'');
  const voiceState=raw==='off'?(issue?'error':notice?'ended':'off'):raw;
  const active=raw==='live'&&!liveState.outputOnly;
  const wantWake=state?.settings.autoWake===true;
  const labels={
    off:['语音已关闭','点「立即通话」直接交流，或开启免按键唤醒。'],
    ended:['通话已结束',notice||'后台任务会继续运行。'],
    error:['语音未就绪',issue||'请检查输入设备后重试。'],
    arming:['正在准备本地待命','正在启动麦克风和本地唤醒词检测。'],
    armed:['等待唤醒','说「嗨，贾维斯」或「Hi Jarvis」。听到「我在」后再说指令。'],
    connecting:['正在连接实时语音','连接成功后，Jarvis 会回应。'],
    live:liveState.outputOnly?['正在试听','正在播放音色样本。']:speaking?['正在回应',nativeDuplex?'可以直接开口打断。':'当前音频设备使用轮流通话。点「停止播报」或按 Esc 后就可以说话。']:['正在聆听','直接继续说。说「可以了」或「挂断」结束通话。'],
    ending:['正在结束通话','关闭云端语音，后台任务继续。']
  };
  const [title,detail]=labels[voiceState]||labels.off;
  const action=raw==='connecting'?'取消连接':raw==='ending'?'正在结束':active?'结束通话':liveState.outputOnly?'开始通话':'立即通话';
  const wakeAction=raw==='arming'?'暂停唤醒':wantWake?raw==='off'&&issue?'重试唤醒':'暂停唤醒':'开启唤醒';
  return {voiceState,title,detail:issue&&raw==='armed'?issue:notice&&raw==='armed'?notice+' '+detail:detail,action,wakeAction,
    busy:raw==='ending',active,wantWake,notice,issue};
}
function renderVoiceSurface(){
  const view=describeVoice();
  document.body.dataset.voiceState=view.voiceState;
  if(view.voiceState==='armed'&&phase==='idle') $('#core-state').textContent='ARMED';
  if(view.voiceState==='arming'||view.voiceState==='connecting') $('#core-state').textContent='CONNECTING';
  const panel=$('#voice-panel');
  if(panel){panel.title=view.detail;panel.dataset.voiceState=view.voiceState;panel.style.setProperty('--voice-level',String(Math.min(1,Math.max(0,speaking?outputLevel:view.active?inputLevel:0))));}
  for(const [id,text] of [['voice-title',view.title],['voice-detail',view.detail]]){
    const element=document.getElementById(id);
    if(element&&element.textContent!==text)element.textContent=text;
  }
  for(const [id,text] of [['voice-action',view.action],['wake-action',view.wakeAction]]){
    const button=document.getElementById(id);
    if(!button)continue;
    const label=button.querySelector('[data-label]')||button;
    if(label.textContent!==text)label.textContent=text;
    button.disabled=!engineReady||view.busy;
    if(id==='wake-action')button.setAttribute('aria-pressed',String(view.wantWake));
  }
  $('#mic').disabled=$('#core-talk').disabled=!engineReady||view.busy;
  $('#core-talk').setAttribute('aria-label', 'JARVIS：'+view.action);
  $('#mic').title=view.action;
  $('#mic').setAttribute('aria-label',view.action);
  $('#interrupt-voice').hidden=!speaking||!view.active;
  const turns=$('#voice-turns');
  turns.hidden=!view.active||state?.settings.speechMode==='local';
  turns.textContent='本次已识别 '+(liveState.inputTurns||0)+' 轮';
  const collecting=state?.settings.speechMode==='local'?listening:liveState.receivingAudio;
  const micStatus=$('#mic-signal');
  micStatus.textContent=collecting?'麦克风收音中':view.voiceState==='arming'?'正在接入麦克风':view.voiceState==='error'?'请检查语音状态':'未收音';
  micStatus.parentElement.dataset.signal=collecting?'active':'inactive';
  $('#wake-last').textContent=liveState.lastWakeAt?'最近唤醒 '+new Date(liveState.lastWakeAt).toLocaleTimeString('zh-CN',{hour12:false}):'唤醒词未触发';
  if(!collecting)drawMicLevel(0);
}
function drawMicLevel(level){
  $('#mic-meter').style.transform=`scaleX(${Math.max(0,Math.min(1,level||0))})`;
}
function setPhase(next){phase=next;const v=labels[next]||labels.idle;$('#core-state').textContent=v[0];$('#greeting').textContent=v[1]+(next==='idle'&&state?.settings.userName?`，${state.settings.userName}。`:'');$('#status-caption').textContent=v[2];$('#orbit-agent').textContent=busy?'ACTIVE':verified?'READY':'STANDBY';$('#orbit-voice').textContent=listening?'LISTENING':speaking?'SPEAKING':wakeEnabled?'ARMED':'STANDBY';$('#stop').hidden=!busy;$('#send').disabled=false;$('#send span').textContent='发送';if(listening&&speaking&&nativeDuplex){$('#core-state').textContent='FULL DUPLEX';$('#status-caption').textContent='正在说，也在听。直接开口即可打断。';}$('#mic').classList.toggle('listening',listening);renderVoiceSurface();publishCompanion();}
function time(t){return new Date(t).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});}
function renderText(element,text){
  element.replaceChildren();
  const pattern=/(https:\/\/[^\s<>\u3000-\u303f]+)|\*\*([^*]+)\*\*/g;let start=0,m;
  while((m=pattern.exec(text))){element.append(document.createTextNode(text.slice(start,m.index)));if(m[1]){const link=document.createElement('a');link.href=m[1].replace(/[.,)]+$/,'');link.textContent=m[1];link.addEventListener('click',e=>{e.preventDefault();api.external(link.href).catch(e=>toast(e.message));});element.append(link);}else{const strong=document.createElement('strong');strong.textContent=m[2];element.append(strong);}start=pattern.lastIndex;}
  element.append(document.createTextNode(text.slice(start)));
}
function addMessage(message,pending=false){
  $('.welcome')?.remove();const el=document.createElement('article');el.className=`message ${message.role}${pending?' pending':''}${message.error?' error':''}`;
  const head=document.createElement('div');head.className='message-head';const avatar=document.createElement('span');avatar.className='avatar';if(message.role==='user'){avatar.textContent='U';}else{avatar.append(icon('mark'));}const name=document.createElement('span');name.textContent=message.role==='user'?'YOU':'J.A.R.V.I.S.';const clock=document.createElement('span');clock.className='message-time';clock.textContent=time(message.at||Date.now());head.append(avatar,name,clock);const body=document.createElement('div');body.className='message-body';renderText(body,message.content||'');el.append(head,body);if(message.role==='assistant'&&!pending){const actions=document.createElement('div');actions.className='message-actions';const copy=document.createElement('button');copy.textContent='复制';copy.onclick=()=>api.copyText(body.textContent).then(()=>toast('已复制。'));const replay=document.createElement('button');replay.textContent='朗读';replay.onclick=()=>speak(body.textContent,{preview:true});actions.append(copy,replay);el.append(actions);}if(message.hasImage){const badge=document.createElement('small');badge.textContent='▧ 已附加屏幕截图';badge.style.color='#7dabb9';el.append(badge);}$('#messages').append(el);scrollMessages();return el;
}
function scrollMessages(){const el=$('#messages');el.scrollTop=el.scrollHeight;}
const welcomeHTML=$('#messages').innerHTML;
function renderMessages(){if(!state.messages.length){$('#messages').innerHTML=welcomeHTML;return;}$('#messages').replaceChildren();for(const m of state.messages)addMessage(m);}
function renderActivity(){
  const totals={running:0,queued:0,approval:0};
  for(const job of state.jobs||[])if(Object.hasOwn(totals,job.status))totals[job.status]++;
  $('#tab-jobs').classList.toggle('active',activeTab==='jobs');
  $('#job-count').textContent=totals.running+totals.queued+totals.approval;
  $('#job-capacity').hidden=activeTab!=='jobs';
  for(const [status,count] of Object.entries(totals)){
    const value=$('#jobs-'+status);
    value.textContent=status==='running'?`${count} / 3`:count;
    value.dataset.active=String(count>0);
  }
  for(const [id,count] of [['reminder-count',(state.reminders||[]).filter(r=>!r.done).length],['task-count',state.tasks.length],['memory-count',state.memories.length]]) $('#'+id).textContent=String(count).padStart(2,'0');
  $('#memory-label').textContent=state.memories.length+' 条已保存记忆';
  $('#activity-heading-label').textContent={jobs:'任务队列',tasks:'执行记录',memory:'长期记忆',reminders:'本机提醒'}[activeTab];
  $('#task-filter-label').textContent={jobs:'全部任务',tasks:'执行记录',memory:'记忆',reminders:'提醒'}[activeTab];
  for(const button of document.querySelectorAll('.tabs button'))button.setAttribute('aria-pressed',String(button.id==='tab-'+activeTab));
  renderCalendar();
  if(activeTab==='jobs'){renderJobs();return;}
  $('#tab-tasks').classList.toggle('active',activeTab==='tasks');$('#tab-memory').classList.toggle('active',activeTab==='memory');$('#tab-reminders').classList.toggle('active',activeTab==='reminders');$('#activity-mode').textContent=activeTab==='tasks'?'工具执行详情':activeTab==='memory'?'已保存的记忆':'本机提醒';
  const list=$('#activity-list');list.replaceChildren();
  if(activeTab==='reminders'){
    const add=document.createElement('button');add.className='reminder-create';add.textContent='+ 添加提醒';add.onclick=()=>openReminder();list.append(add);
    for(const r of (state.reminders||[]).filter(r=>!r.done).sort((a,b)=>Date.parse(a.dueAt)-Date.parse(b.dueAt))){const row=document.createElement('div');row.className='reminder-row';const info=document.createElement('div'),b=document.createElement('b'),small=document.createElement('small'),cancel=document.createElement('button');b.textContent=r.text;small.textContent=new Date(r.dueAt).toLocaleString('zh-CN');info.append(b,small);cancel.textContent='取消';cancel.onclick=async()=>{state=await api.cancelReminder(r.id);renderActivity();};row.append(info,cancel);list.append(row);}return;
  }
  if(activeTab==='memory'){
    const add=document.createElement('button');
    add.className='reminder-create';
    add.textContent='+ 添加记忆';
    add.onclick=()=>openMemory();
    list.append(add);
  }
  const items=activeTab==='tasks'?[...state.tasks].reverse():[...state.memories].reverse();
  if(!items.length){const empty=document.createElement('div');empty.className='empty-activity';const line=document.createElement('span');line.className='empty-line';const text=document.createElement('p');text.textContent=activeTab==='tasks'?'任务就绪，等待你的指令。':'你希望我记住什么？';const small=document.createElement('small');small.textContent=activeTab==='tasks'?'执行步骤与结果会显示在这里':'说“记住…”即可保存，也可以随时删除';empty.append(line,text,small);list.append(empty);return;}
  for(const item of items){
    if(activeTab==='memory'){const row=document.createElement('div');row.className='memory-row';const p=document.createElement('p');p.textContent=item.text;const edit=document.createElement('button');edit.textContent='编辑';edit.onclick=()=>openMemory(item);const del=document.createElement('button');del.textContent='删除';del.setAttribute('aria-label','删除记忆：'+item.text);del.onclick=async()=>{try{state=await api.forget(item.id);renderActivity();}catch(error){toast(error.message);}};const actions=document.createElement('div');actions.className='memory-actions';actions.append(edit,del);row.append(p,actions);list.append(row);continue;}
    const row=document.createElement('button');row.className='task-row '+item.status;const symbol=document.createElement('span');symbol.className='task-symbol';symbol.textContent={done:'✓',running:'·',failed:'!',cancelled:'−',approval:'?'}[item.status]||'·';const info=document.createElement('div');info.className='task-info';const name=document.createElement('b');name.textContent=item.name;const desc=document.createElement('small');desc.textContent=item.error||item.args.file||item.args.query||item.args.name||item.args.text||'点击查看执行详情';info.append(name,desc);const status=document.createElement('span');status.className='task-state';status.textContent={done:'已完成',running:'执行中',failed:'未完成',cancelled:'已停止',approval:'待确认'}[item.status];const clock=document.createElement('span');clock.className='task-time';clock.textContent=time(item.at);row.append(symbol,info,status,clock);row.onclick=()=>{selectedTask=item;$('#task-detail-title').textContent=item.name;$('#task-detail-body').textContent=JSON.stringify({输入:item.args,状态:status.textContent,...(item.result?{结果:item.result}:{}),...(item.error?{说明:item.error}:{})},null,2);$('#reveal-output').hidden=!(item.tool==='write_file'&&item.result?.saved);$('#task-dialog').showModal();};list.append(row);
  }
}
function updateQueue(){const q=$('#queue-status');q.hidden=!pendingCommands.length;q.textContent=pendingCommands.length?`待执行 ${pendingCommands.length} 条 · 点击清空`:'';}
async function submit(text,options={}){
  const input=$('#prompt');text=(text??input.value).trim();if(!text)return;
  const local=VoicePolicy.intent(text);
  if($('#approval-dialog').open&&/^(确认|允许|同意|执行)[。！!]?$/u.test(text)){toast('请在确认卡中点击按钮，语音不会代替这一步。');return;}
  if(local&&!options.fromQueue){await handleIntent(local);input.value='';return;}
  const image=options.image!==undefined?options.image:options.fromVoice?null:attachment;
  if(!options.fromQueue&&!options.fromVoice&&!options.keepDraft){attachment=null;$('#attachment').hidden=true;input.value='';input.style.height='23px';}

  await stopSpeaking();busy=true;agentPhase='thinking';setPhase('thinking');
  try{await api.chat(text,image);}catch(e){busy=false;setPhase('error');toast(e.message);}
}
function drainQueue(){if(!busy&&!state?.active&&pendingCommands.length){const next=pendingCommands.shift();updateQueue();submit(next.text,{image:next.image,fromQueue:true});}}
async function stopSpeaking(muteRun=true){voiceEpoch++;speechQueue=[];if(muteRun&&busy)suppressedVoiceRun=activeRun;speaking=false;playbackActive=false;await api.stopTTS();outputLevel=0;setPhase(busy?agentPhase:listening?'listening':'idle');}
function enqueueSpeech(text,options={}){if(state?.settings.speechMode!=='local')return;if(!state?.settings.voice&&!options.preview)return;const clean=VoicePolicy.cleanSpeech(text);if(!clean)return;speechQueue.push({text:clean,options});prepareNextSpeech();pumpVoice();}
function prepareNextSpeech(){for(const item of speechQueue.slice(0,2))api.prepareSpeech(item.text,item.options).catch(()=>{});}
async function pumpVoice(){
  if(voicePumpRunning||!speechQueue.length)return;voicePumpRunning=true;const epoch=voiceEpoch;
  try{while(speechQueue.length&&epoch===voiceEpoch){const item=speechQueue.shift();speaking=true;playbackReference=item.text;referenceUntil=Infinity;setPhase('speaking');const playback=api.speak(item.text,item.options);prepareNextSpeech();await playback;}}
  catch(e){if(epoch===voiceEpoch)toast('朗读暂不可用：'+e.message);}
  finally{voicePumpRunning=false;if(epoch===voiceEpoch){speaking=false;playbackActive=false;referenceUntil=Date.now()+700;setPhase(busy?agentPhase:listening?'listening':'idle');}if(speechQueue.length)pumpVoice();}
}
async function speak(text,previewOptions){if(state?.settings.speechMode!=='local'){toast('请开启实时语音后让我汇报；文字回复保留在界面。');return;}await stopSpeaking(false);const buffer=new VoicePolicy.SentenceBuffer();for(const sentence of buffer.push(text,true))enqueueSpeech(sentence,{...(previewOptions||{}),preview:Boolean(previewOptions)});}
async function haltListening(){if(state?.settings.speechMode!=='local'){await api.liveStop();return;}listening=false;listenMode=null;await stopSpeaking();await api.stopListening();$('#live-caption').hidden=true;setPhase(busy?agentPhase:'idle');}
async function startListening(mode='conversation',automatic=false){
  if(state?.settings.speechMode!=='local'){
    if(liveState.mode==='ending')return;
    try{
      if(mode==='wake'){await api.wakeArm();return;}
      if(liveState.mode==='connecting'||(liveState.connected&&!liveState.outputOnly)){await api.liveEnd();return;}
      if(listenStarting)return;
      listenStarting=true;
      if(liveState.outputOnly)await api.liveStop();
      await api.liveStart();
    }catch(error){
      if(!/已取消|连接结束/.test(error.message))toast(error.message);
    }finally{listenStarting=false;}
    return;
  }
  if(listenStarting)return;if(!automatic)autoWakeBlocked=false;if(listening){await disableWake();await haltListening();return;}
  listenStarting=true;await stopSpeaking();listenMode=mode;listening=true;lastInteractionAt=Date.now();followupUntil=mode==='conversation'?Infinity:0;setPhase('listening');
  try{await api.listen();}catch(e){listening=false;listenMode=null;setPhase('idle');toast(e.message);}finally{listenStarting=false;}
}
function scheduleRearm(){} // The native recognizer now stays alive across utterances.
function showCaption(text){compactTranscript=text;publishCompanion();$('#live-caption').hidden=!text;$('#live-caption-text').textContent=text;}
async function handleIntent(intent){
  lastInteractionAt=Date.now();
  if(intent==='stop-speech'){await stopSpeaking();showCaption('已停止朗读，任务继续。');}
  if(intent==='cancel-all'){pendingCommands=[];updateQueue();await stopSpeaking();await api.cancel();}
  if(intent==='cancel-task'){const jobs=(await api.jobs()).filter(j=>['queued','running','approval'].includes(j.status));if(jobs.length>1){activeTab='jobs';renderActivity();await api.showDetail();toast('当前有多项任务，请指定任务名称，或在任务卡上点击取消。');return;}await stopSpeaking();if(jobs.length===1)await api.jobCancel(jobs[0].id);else await api.cancel();}
  if(intent==='repeat'){if(lastReply)await speak(lastReply);else toast('还没有可重读的回复。');}
  if(intent==='standby'){if(state?.settings.speechMode!=='local'){state=await api.wakePreference(true);await api.liveEnd();return;}await stopSpeaking();state=await api.settings({autoWake:true});await api.wakeArm();return;}
  if(intent==='sleep'){await disableWake();await haltListening();toast('麦克风已关闭。');}
  if(intent==='progress'&&state?.settings.speechMode!=='local'){activeTab='jobs';state.jobs=await api.jobs();renderActivity();toast((state.jobs||[]).filter(j=>['running','approval','queued'].includes(j.status)).map(j=>j.title+'：'+jobLabel(j.status)).join('；')||'当前没有未完成任务。');return;}
  if(intent==='progress'){const current=state.tasks.filter(t=>['running','approval'].includes(t.status)).at(-1);await speak(current?`正在${current.name}${current.status==='approval'?'，等待你在界面确认。':'。'}`:busy?'正在生成回复。':'当前没有正在执行的任务。');}
  if(intent==='settings'){await api.showDetail();$('#settings').click();}
  if(intent==='workspace')await api.showWorkspace();
  if(intent==='tasks'){await api.showDetail();activeTab='jobs';renderActivity();}
  if(intent==='memory'){await api.showDetail();activeTab='memory';renderActivity();}
  if(intent==='open-detail')await api.showDetail();
  if(intent==='desktop')await api.desktop();
  if(intent==='slower'||intent==='faster'){state=await api.settings({voiceRate:(state.settings.voiceRate||.45)+(intent==='slower'?-.03:.03)});toast(intent==='slower'?'语速已调慢。':'语速已调快。');}
}
function voiceEvent(e){
  if(e.type==='level'&&(state?.settings.speechMode==='local'?listening:liveState.receivingAudio)) WorkstationVisuals.recordLevel(e.value,'input');
  if(e.type==='output-level'&&speaking) WorkstationVisuals.recordLevel(e.value,'output');
  if(state?.settings.speechMode!=='local'){if(e.type==='level'){inputLevel=e.value;drawMicLevel(liveState.receivingAudio?inputLevel:0);publishCompanion();}if(e.type==='output-level'){outputLevel=e.value;if(speaking){$('#voice-panel').style.setProperty('--voice-level',String(outputLevel));publishCompanion();}}return;}
  if(e.type==='listening'){listening=true;nativeAEC=e.aec;nativeDuplex=Boolean(e.duplex);$('#duplex-status').textContent=e.aec?'回声消除双工':e.headphones?'耳机双工 · 无回声消除':'半双工回退';$('#duplex-status').dataset.ready=String(e.duplex);setPhase(busy?agentPhase:'listening');if(listenMode==='wake'&&Date.now()>followupUntil){$('#status-caption').textContent='本机聆听中，说“贾维斯”唤醒。';$('#greeting').textContent='唤醒待机中';}return;}
  if(e.type==='level'){inputLevel=e.value;drawMicLevel(inputLevel);publishCompanion();return;}
  if(e.type==='output-level'){outputLevel=e.value;publishCompanion();return;}
  if(e.type==='synthesizing'){speaking=true;setPhase('speaking');$('#status-caption').textContent='正在准备普通话语音…';return;}
  if(e.type==='speech-started'){speaking=true;playbackActive=true;playbackReference=e.text;referenceUntil=Infinity;setPhase('speaking');return;}
  if(e.type==='speech-ended'){playbackActive=false;referenceUntil=Date.now()+700;return;}
  if(e.type==='partial'){
    const text=(e.text||'').trim();if(!text)return;
    const echo=Date.now()<referenceUntil&&VoicePolicy.isEcho(text,playbackReference);
    if(echo)return;
    const engaged=listenMode==='conversation'||VoicePolicy.hasWake(text)||Date.now()<followupUntil||speaking;
    if(engaged){showCaption(text);lastInteractionAt=Date.now();if((speaking||speechQueue.length)&&VoicePolicy.normalize(text).length>=2){bargeInAt=Date.now();stopSpeaking();followupUntil=Date.now()+60000;showCaption('正在听你说：'+text);}}
    return;
  }
  if(e.type==='final'){
    const raw=(e.text||'').trim();if(!raw)return;
    if(Date.now()<referenceUntil&&VoicePolicy.isEcho(raw,playbackReference))return;
    const engaged=listenMode==='conversation'||VoicePolicy.hasWake(raw)||Date.now()<followupUntil||Date.now()-bargeInAt<10000;
    if(!engaged)return;
    const text=VoicePolicy.stripWake(raw);followupUntil=Date.now()+60000;lastInteractionAt=Date.now();
    if(!text){showCaption('我在，请继续说。');speak('我在。');return;}
    showCaption(text);submit(text,{fromVoice:true});
  }
  if(e.type==='warning'){toast(e.text);}
  if(e.type==='error'){autoWakeBlocked=e.code!=='no_input_device';listening=false;listenMode=null;wakeEnabled=false;updateWake();nativeAEC=false;nativeDuplex=false;$('#duplex-status').textContent='语音需要设置';setPhase(busy?agentPhase:'idle');toast(e.text);}
  if(e.type==='stopped'){listening=false;nativeAEC=false;nativeDuplex=false;$('#duplex-status').textContent='麦克风已关闭';setPhase(busy?agentPhase:speaking?'speaking':'idle');}
  if(e.type==='closed'){autoWakeBlocked=true;speechQueue=[];voiceEpoch++;listening=false;listenMode=null;speaking=false;wakeEnabled=false;updateWake();setPhase(busy?agentPhase:'idle');if(!e.expected)toast('语音引擎已退出，点击麦克风可重新启动。');}
}
function updateWake(){const b=$('#wake-toggle');const wanted=wakeEnabled||state?.settings.autoWake;b.setAttribute('aria-pressed',String(Boolean(wanted)));b.replaceChildren();const dot=document.createElement('span');dot.className='switch-dot';b.append(dot,document.createTextNode('唤醒待机：'+(wakeEnabled?'开启':liveState.connected&&wanted?'交流后待命':wanted?'待设备/权限':'关闭')));publishCompanion();}
function refreshSettings(){const s=state.settings;if($('#model-provider'))$('#model-provider').textContent='OPENAI';$('#model-label').textContent=s.model;$('#assistant-mode').value=s.assistantMode||'normal';$('#voice-toggle').textContent=s.speechMode==='local'?(s.voice?'朗读开启':'朗读关闭'):(s.assistantMode==='quiet'?'语音静音':'实时语音');$('#workspace-path').firstChild.textContent=s.workspace.split('/').pop()+' ';$('#workspace-path').title=s.workspace;}
async function probe(){const result=await api.probe();verified=result.ok;$('#connection-led').classList.toggle('connected',verified);$('#connection-label').textContent=verified?'OpenAI 已连接':(state?.openaiConfigured?'检查连接':'请在设置中添加密钥');$('#model-indicator').classList.toggle('amber',!verified);return result;}
async function refreshTelemetry(){
  if(!detailVisible||document.hidden)return;
  try{
    const telemetry=await api.telemetry();
    const used=telemetry.memoryUsed/1073741824,total=telemetry.memoryTotal/1073741824;
    const cpu=Math.min(100,Math.max(0,telemetry.cpu));
    updateGauge('cpu-gauge','cpu',Number.isFinite(cpu)?Math.round(cpu):null);
    $('#chip').textContent=$('#brief-chip').textContent=telemetry.chip;
    $('#cpu-summary').textContent=Number.isFinite(cpu)?Math.round(cpu)+'%':'—';
    $('#cores').textContent=telemetry.cores+' 核';
    $('#mem').textContent=used.toFixed(1);
    $('#mem-total').textContent='/ '+Math.round(total)+' GB';
    updateGauge('mem-gauge','mem-percent',total>0?Math.round(used/total*100):null);
    const hours=Math.floor(telemetry.uptime/3600),minutes=Math.floor(telemetry.uptime%3600/60);
    $('#uptime').textContent=hours+' 小时 '+minutes+' 分';
    $('#uptime-gauge').textContent=hours?hours+' 小时':minutes+' 分钟';
    $('#uptime-gauge').title=$('#uptime').textContent;
    $('#tokens').textContent=zhNumber.format(telemetry.tokens);
    $('#system-freshness').textContent=new Date(telemetry.time||Date.now()).toLocaleTimeString('zh-CN',{hour12:false});
    cpuSamples.push(telemetry.cpu);
    if(cpuSamples.length>44)cpuSamples.shift();
    drawCPU();
  }catch{$('#system-freshness').textContent='采样失败';}
}

function drawCPU(){
  const canvas=$('#cpu-chart'),dpr=Math.min(devicePixelRatio||1,2);
  const width=canvas.clientWidth,height=canvas.clientHeight;
  if(!width||!height)return;
  const pw=Math.round(width*dpr), ph=Math.round(height*dpr);
  if(canvas.width!==pw||canvas.height!==ph){canvas.width=pw;canvas.height=ph;}
  const ctx=canvas.getContext('2d');
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,width,height);
  ctx.strokeStyle='#31616b';ctx.lineWidth=.6;
  for(let i=0;i<=4;i++){
    const y=Math.min(height-.5,Math.max(.5,height*i/4));
    ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(width,y);ctx.stroke();
  }
  ctx.strokeStyle='#23454b';
  for(let i=0;i<8;i++){
    ctx.beginPath();ctx.moveTo(width*i/7,0);ctx.lineTo(width*i/7,height);ctx.stroke();
  }
  const step=width/43;
  const startX=width-2-(cpuSamples.length-1)*step;
  ctx.beginPath();
  cpuSamples.forEach((value,index)=>{
    const x=startX+step*index,y=height-3-value/100*(height-6);
    if(index===0)ctx.moveTo(x,y);
    else ctx.lineTo(x,y);
    if(index===cpuSamples.length-1){ctx.lineTo(width,y);}
  });
  ctx.strokeStyle='#64edfe';ctx.lineWidth=1.25;ctx.stroke();
  ctx.lineTo(width+1,height);ctx.lineTo(startX,height);ctx.closePath();
  const fill=ctx.createLinearGradient(0,0,0,height);
  fill.addColorStop(0,'#6cdce65c');fill.addColorStop(1,'#21455308');
  ctx.fillStyle=fill;ctx.fill();
  if(cpuSamples.length){
    const last=cpuSamples.at(-1), y=height-3-last/100*(height-6);
    ctx.fillStyle='#b9fdff';ctx.shadowColor='#28e5ff';ctx.shadowBlur=7;
    ctx.beginPath();ctx.arc(width-2.5,y,1.8,0,Math.PI*2);ctx.fill();ctx.shadowBlur=0;
  }
}

let lastDraw=0,coreEnergy=0;
function updateCoreMotion(){
  const visible=detailVisible&&!document.hidden;
  document.body.toggleAttribute('data-dashboard-visible',visible);
  if(visible&&coreRaf===null)coreRaf=requestAnimationFrame(drawCore);
  if(!visible&&coreRaf!==null){cancelAnimationFrame(coreRaf);coreRaf=null;}
}
document.addEventListener('visibilitychange',updateCoreMotion);

function drawCore(milliseconds){
  coreRaf=null;
  if(!detailVisible||document.hidden)return;
  coreRaf=requestAnimationFrame(drawCore);
  const reduced=reducedMotion.matches;
  if(milliseconds-lastDraw<(reduced?180:32))return;
  lastDraw=milliseconds;
  const voice=document.body.dataset.voiceState;
  const active=voice==='live'||voice==='armed';
  const mode=speaking?'speaking':voice==='live'?'listening':voice==='armed'?'armed':
    (voice==='connecting'||voice==='arming')?'connecting':'standby';
  const level=speaking?outputLevel:active?inputLevel:0;
  coreEnergy+=(level-coreEnergy)*.22;
  WorkstationVisuals.paint(milliseconds,{active,mode,level:coreEnergy,reduced});
}
api.onEvent(e=>{
  if(e.type==='job'||e.type==='job-finished'){if(/余额|额度/.test(e.job.error||'')){$('#quota-notice').hidden=false;$('#quota-notice').textContent=e.job.error;$('#connection-label').textContent='OpenAI · API额度不足';}state.jobs??=[];const i=state.jobs.findIndex(j=>j.id===e.job.id);if(i>=0)state.jobs[i]=e.job;else state.jobs.push(e.job);renderActivity();publishCompanion();if(e.type==='job-finished')refreshDashboard();return;}
  if(e.type==='assistant-state'){state={...state,...e.state};refreshSettings();renderActivity();renderVoiceSurface();publishCompanion();return;}
  if(e.type==='credential-status'&&state){const changed=state.openaiConfigured!==e.configured;state.openaiConfigured=e.configured;if(changed)probe().catch(()=>{});return;}
  if(e.type==='live-state'){applyLiveState(e);return;}
  if(e.type==='live-transcript'){appendLiveTranscript(e);return;}
  if(e.type==='wake-detected'){toast('我在，正在接通实时语音…');return;}
  if(e.type==='started'){compactReply='';compactTranscript='';compactNotice='';busy=true;activeRun=e.runId;activeTab='jobs';suppressedVoiceRun=null;sentenceBuffer=new VoicePolicy.SentenceBuffer();addMessage(e.message);draft=addMessage({role:'assistant',content:'',at:Date.now()},true);setPhase('thinking');}
  if(e.type==='token'&&e.runId===activeRun&&draft){const body=draft.querySelector('.message-body');body.textContent+=e.text;compactReply=body.textContent;publishCompanion();scrollMessages();if(suppressedVoiceRun!==activeRun)for(const sentence of sentenceBuffer.push(e.text))enqueueSpeech(sentence);}
  if(e.type==='phase'&&e.runId===activeRun){agentPhase=e.phase;if(!speaking)setPhase(e.phase);}
  if(e.type==='task'){const i=state.tasks.findIndex(t=>t.id===e.task.id);if(i>=0)state.tasks[i]=e.task;else state.tasks.push(e.task);renderActivity();}
  if(e.type==='finished'){busy=false;if(draft){draft.classList.remove('pending');renderText(draft.querySelector('.message-body'),e.message.content);const actions=document.createElement('div');actions.className='message-actions';const copy=document.createElement('button');copy.textContent='复制';copy.onclick=()=>api.copyText(e.message.content).then(()=>toast('已复制。'));const replay=document.createElement('button');replay.textContent='朗读';replay.onclick=()=>speak(e.message.content,{preview:true});actions.append(copy,replay);draft.append(actions);}draft=null;scrollMessages();lastReply=e.message.content;compactReply=e.message.content;publishCompanion();if(suppressedVoiceRun!==activeRun)for(const sentence of sentenceBuffer.push('',true))enqueueSpeech(sentence);setPhase(speaking?'speaking':listening?'listening':'idle');}
  if(e.type==='error'||e.type==='cancelled'){compactReply=e.text;publishCompanion();stopSpeaking(false);busy=false;if(draft){draft.classList.remove('pending');draft.classList.add('error');draft.querySelector('.message-body').textContent=e.text;}draft=null;setPhase(e.type==='error'?'error':'idle');scheduleRearm();}
  if(e.type==='state'){state=e.state;busy=e.state.active;refreshSettings();renderActivity();publishCompanion();drainQueue();}
  if(e.type==='detail-visibility'){detailVisible=e.visible;updateCoreMotion();if(detailVisible){refreshTelemetry();refreshDashboard();}}
  if(e.type==='companion-command')companionCommand(e.command,e.text).catch(err=>toast(err.message));
  if(e.type==='notice')toast(e.text);
  if(e.type==='proactive-notice'){toast(e.text);if($('#butler-dialog').open)refreshButler().catch(()=>{});}
  if(e.type==='proactive-status'&&$('#butler-dialog').open)refreshButler().catch(()=>{});
  if(e.type==='dashboard-access')reloadDashboard();
  if(e.type==='window-hidden'){stopCamera();if($('#camera-dialog').open)$('#camera-dialog').close();}
  if(e.type==='reminder'&&!e.managed){toast('提醒：'+e.reminder.text);enqueueSpeech('提醒你，'+e.reminder.text);}
  if(e.type==='tool-output'&&selectedTask?.id===e.taskId&&$('#task-dialog').open){$('#task-detail-body').textContent+=e.text;}
  if(e.type==='overlay'){document.body.classList.toggle('overlay-mode',e.enabled);drawCPU();}
  if(e.type==='voice')voiceEvent(e.event);
  if(e.type==='toggle-mic')startListening('conversation');
  if(e.type==='approval'){const d=$('#approval-dialog');d.dataset.id=e.id;$('#approval-title').textContent=e.title;$('#approval-description').textContent=e.description;$('#approval-preview').textContent=e.preview;$('#approval-allow').textContent=e.confirmLabel||'确认覆盖';d.showModal();}
  if(e.type==='approval-closed')$('#approval-dialog').close();
});
$('#send').onclick=()=>submit();$('#prompt').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();submit();}});$('#prompt').oninput=()=>{const t=$('#prompt');t.style.height='23px';t.style.height=Math.min(90,t.scrollHeight)+'px';};
$('#stop').onclick=async()=>{pendingCommands=[];updateQueue();await stopSpeaking();await api.cancel();};$('#mic').onclick=()=>startListening('conversation');
$('#wake-toggle').onclick=()=>toggleWake().catch(e=>toast(e.message));
$('#queue-status').onclick=()=>{pendingCommands=[];updateQueue();toast('待执行队列已清空。');};
$('#voice-toggle').onclick=async()=>{if(state.settings.speechMode!=='local'){state=await api.settings({assistantMode:state.settings.assistantMode==='quiet'?'normal':'quiet'});if(state.settings.assistantMode==='quiet')await stopSpeaking();}else{state=await api.settings({voice:!state.settings.voice});if(!state.settings.voice)await stopSpeaking();}refreshSettings();};
$('#overlay').onclick=()=>api.overlay();$('#nav-files').onclick=()=>api.showWorkspace();$('#workspace-path').onclick=async()=>{try{state=await api.workspace();refreshSettings();refreshDashboard();}catch(e){toast(e.message);}};
for(const tab of ['jobs','tasks','memory','reminders']) $('#tab-'+tab).onclick=()=>{
  activeTab=tab;
  renderActivity();
  $('#task-view-menu').open=false;
  $('#task-view-menu summary').focus();
};
$('#screen-button').onclick=async()=>{try{toast('正在获取屏幕截图…');attachment=await api.screen();$('#attachment-image').src=attachment;$('#attachment').hidden=false;$('#prompt').value='请分析这张图片，告诉我你看到了什么。';$('#prompt').focus();}catch(e){toast(e.message);}};$('#remove-attachment').onclick=()=>{attachment=null;$('#attachment').hidden=true;};
$('#new-chat').onclick=async()=>{if(busy){toast('请先停止当前任务。');return;}await stopSpeaking();state=await api.clear();resetCompanionConversation();renderMessages();renderActivity();setPhase('idle');};$('#export').onclick=async()=>{if(await api.export())toast('对话已导出。');};
$('#reveal-output').onclick=()=>api.showOutput(selectedTask.args.file).catch(e=>toast(e.message));
for(const b of document.querySelectorAll('.close-dialog'))b.onclick=()=>b.closest('dialog').close();
$('#approval-allow').onclick=()=>api.approval($('#approval-dialog').dataset.id,true);$('#approval-deny').onclick=()=>api.approval($('#approval-dialog').dataset.id,false);$('#approval-dialog').addEventListener('cancel',()=>api.approval($('#approval-dialog').dataset.id,false));
function rateLabel(rate){return rate<.4?'舒缓':rate>.5?'较快':'自然';}
function selectedSpeechSettings() {
  const mode = $('#speech-mode').value;
  if (mode === 'local') return { speechMode: 'local' };
  return { speechMode: 'live', liveModel: liveState.model, liveVoice: 'cedar' };
}
function renderSpeechOptions() {
  const select = $('#live-voice-select');
  const mode = $('#speech-mode').value;
  const voices = [{ id: 'cedar', name: 'Cedar · OpenAI' }];
  select.replaceChildren();
  for (const voice of voices) {
    const option = document.createElement('option');
    option.value = voice.id;
    option.textContent = voice.name;
    select.append(option);
  }
  select.disabled = mode === 'local';
  select.value = 'cedar';
  if (!select.value && select.options.length) select.selectedIndex = 0;

  if (!voiceCapabilities) return;
  const capability = voiceCapabilities;
  if (!capability.inputDevices?.length) {
    $('#speech-status').textContent = '未检测到麦克风，请先连接输入设备';
  } else if (mode !== 'local') {
    $('#speech-status').textContent = capability.microphonePermission === 3 ? '麦克风已授权 · 实时语音' : '首次开启实时语音时需要麦克风授权';
  } else {
    $('#speech-status').textContent = capability.onDevice
      ? (capability.speechPermission === 3 ? '离线中文识别已授权' : '本地识别需要系统语音识别权限')
      : '中文离线识别资源待下载';
  }
}
$('#speech-mode').onchange = renderSpeechOptions;
async function openSettings(){
  const s=state.settings;$('#speech-mode').value=s.speechMode==='local'?'local':'realtime';$('#voice-daily-minutes').value=s.voiceDailyMinutes||30;$('#live-idle-seconds').value=s.liveIdleSeconds||90;const ls=await api.liveStatus();liveState=ls;renderSpeechOptions();$('#live-config-note').textContent=(state.openaiConfigured?'OpenAI 密钥已配置':'OpenAI 密钥未配置')+' · '+(ls.wake?.installed?'本地唤醒已安装':'本地唤醒未安装')+' · 今日语音 '+Math.ceil(ls.secondsToday/60)+' 分钟';$('#user-name').value=s.userName;$('#model-select').value=s.model;$('#voice-rate').value=s.voiceRate||.45;$('#rate-value').textContent=rateLabel(Number($('#voice-rate').value));$('#speech-pause').value=s.speechPause||1.15;$('#launch-view').value=s.launchView||'detail';$('#auto-wake').checked=s.autoWake===true;$('#duplex-enabled').checked=s.duplex!==false;const loginField=$('#login-enabled');loginField.defaultChecked=loginField.checked=Boolean((await api.state()).login);$('#api-key').value='';$('#api-key').placeholder=state.openaiConfigured?'已配置 · 留空保留密钥':'输入你的 OpenAI API 密钥';$('#settings-feedback').textContent='';$('#probe-result').textContent='';$('#settings-dialog').showModal();
  const result=await api.speechStatus();voices=result.voices||[];const select=$('#voice-select');select.replaceChildren();
  const natural=voices.filter(v=>!v.id.includes('eloquence')).sort((a,b)=>b.quality-a.quality||a.language.localeCompare(b.language));
  for(const v of natural){const option=document.createElement('option');option.value=v.id;option.textContent=`${({Tingting:'婷婷',Meijia:'美佳',Daniel:'Daniel'})[v.name]||v.name} · ${v.language==='zh-CN'?'普通话':v.language==='zh-TW'?'台湾中文':'英式英语'}${v.engine==='kokoro'?' · 本地神经语音':v.quality>=3?' · 高品质':v.quality===2?' · 增强版':''}`;select.append(option);}
  $('#neural-status').textContent=result.neural?.available?'中文男声已就绪 · 离线合成 · 内容不上传。首次开口需加载模型。':'本地男声组件未安装，请运行 npm run setup-voice 后重启。系统声音仍可使用。';
  select.value=s.voiceID;if(!select.value&&select.options.length)select.value=select.options[0].value;
  voiceCapabilities=result;renderSpeechOptions();
}
$('#settings').onclick=()=>openSettings().catch(e=>toast(e.message));
const butlerFields={enabled:'enabled',tasks:'tasks',speech:'speech',digestTime:'time',quietStart:'start',quietEnd:'end',staleHours:'stale'};
function renderButler(report){
  const sourceState={disabled:'未启用',waiting:'等待首次检查',ready:'正常',unavailable:'暂不可用'};
  $('#butler-sources').textContent='Apple 邮件 · '+(sourceState[report.sources?.mail?.state]||'等待检查');
  const details=$('#butler-source-details');
  details.textContent=[report.sources?.mail?.error].filter(Boolean).join(' ');
  details.hidden=!details.textContent;
  const history=$('#butler-history');history.replaceChildren();
  for(const event of report.history||[]){
    const item=document.createElement('li'),header=document.createElement('div'),title=document.createElement('b'),time=document.createElement('time'),body=document.createElement('p');
    title.textContent=event.title;
    const date=new Date(event.at);
    if(Number.isFinite(+date)){time.dateTime=date.toISOString();time.textContent=date.toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});}
    body.textContent=event.body;
    header.append(title,time);item.append(header,body);history.append(item);
  }
  if(!history.children.length){const item=document.createElement('li');item.textContent='还没有主动通知。';history.append(item);}
}
async function refreshButler(){renderButler(await api.butlerStatus());}
async function openButlerDialog(){
  const dialog=$('#butler-dialog');
  if(!dialog.open){
    const settings=state.settings.proactive;
    for(const [key,id] of Object.entries(butlerFields)){
      const field=$('#butler-'+id);
      if(field.type==='checkbox')field.checked=Boolean(settings[key]);else field.value=settings[key];
    }
    $('#butler-senders').value=settings.mailSenders.join('\n');
    $('#butler-feedback').textContent='';$('#butler-summary').hidden=true;
    dialog.showModal();
  }
  await refreshButler();
}
$('#butler').onclick=()=>openButlerDialog().catch(error=>toast(error.message));
let phoneState,phoneNetwork,pairExpiryTimer;
let relayPairTimer;
async function renderPhoneRelay({fill=false}={}){
  const status=await api.phoneRelayStatus();
  const labels={disabled:'尚未配置 iPhone 中继。',waiting:'正在连接 JARVIS 中继。',online:'Mac 已连接中继，可生成 iPhone 配对码。',offline:'Mac 与中继暂时断开。'};
  $('#phone-relay-state').textContent=status.error||labels[status.state];
  $('#phone-relay-pair').disabled=status.state!=='online';
  if(fill){$('#phone-relay-server').value=status.server;$('#phone-relay-token').value='';$('#phone-relay-memory').checked=status.shareMemory;}
  const list=$('#phone-relay-devices');list.replaceChildren();
  if(status.state!=='online')return;
  for(const device of await api.phoneRelayDevices()){
    const row=document.createElement('li'),name=document.createElement('span'),revoke=document.createElement('button');
    name.textContent=device.name;revoke.type='button';revoke.className='outline-button';revoke.textContent='移除';
    revoke.onclick=async()=>{
      try{await api.phoneRelayRevoke(device.id);await renderPhoneRelay();}
      catch(error){$('#phone-relay-feedback').textContent=error.message;}
    };
    row.append(name,revoke);list.append(row);
  }
}
async function updatePhoneRelay(options){
  try{await renderPhoneRelay(options);}
  catch(error){$('#phone-relay-feedback').textContent=error.message;}
}
$('#phone-relay-form').onsubmit=async event=>{
  event.preventDefault();const button=$('#phone-relay-save');button.disabled=true;
  try{
    const config={server:$('#phone-relay-server').value.trim(),token:$('#phone-relay-token').value.trim(),shareMemory:$('#phone-relay-memory').checked};
    await api.phoneRelayConfigure(config);
    $('#phone-relay-token').value='';$('#phone-relay-code-box').hidden=true;
    $('#phone-relay-feedback').textContent='连接设置已保存。';
    await updatePhoneRelay();
  }catch(error){$('#phone-relay-feedback').textContent=error.message;}
  finally{button.disabled=false;}
};
$('#phone-relay-refresh').onclick=()=>updatePhoneRelay();
$('#phone-relay-pair').onclick=async()=>{
  try{
    const [status,code]=await Promise.all([api.phoneRelayStatus(),api.phoneRelayPair()]);
    $('#phone-relay-code').textContent=code.code;$('#phone-relay-code-box').hidden=false;
    $('#phone-relay-code-note').textContent=`在 iPhone 的 Jarvis 输入 ${status.server} 和这个配对码。${new Date(code.expiresAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})} 到期。`;
    clearTimeout(relayPairTimer);
    relayPairTimer=setTimeout(()=>{$('#phone-relay-code-box').hidden=true;$('#phone-relay-code').textContent='';},Math.max(0,Date.parse(code.expiresAt)-Date.now()));
  }catch(error){$('#phone-relay-feedback').textContent=error.message;}
};
function renderMobile(){
  $('#mobile-state').textContent=phoneState.running?'Mac 已开启接单。Jarvis 保持运行时可接收手机指令。':'Mac 的手机接单已关闭。';
  $('#mobile-toggle').textContent=phoneState.running?'关闭手机接单':'开启手机接单';
  $('#mobile-pair').disabled=!phoneState.running;
  if(!phoneState.running)$('#mobile-code-box').hidden=true;
  const networkNotes={missing:'Mac 尚未安装 Tailscale。完成安装和登录后，在同一私有网络里连接 iPhone。',
    disconnected:'请先在 Mac 上打开 Tailscale 并登录。',
    'needs-dns':'请在 Tailscale 中启用设备域名。',
    'public-conflict':'这个地址已配置公开访问。请先在 Tailscale 中检查对应路由。',
    'port-conflict':'Tailscale 上的连接端口已被其他服务使用。',
    'needs-https':'请先在 Tailscale 管理台启用 HTTPS 证书，再重新连接。',
    'serve-failed':'Tailscale 暂时无法开启连接。查看设置后可以重试。',
    tailnet:'已登录 Tailscale。开启私有连接后，iPhone 可打开手机任务台。'};
  $('#mobile-network-state').textContent=phoneNetwork?.address?`手机任务台 ${phoneNetwork.address}`:networkNotes[phoneNetwork?.state]||'正在检查。';
  $('#mobile-copy-url').hidden=!phoneState.running||!phoneNetwork?.address;
  $('#mobile-enable-network').hidden=!phoneState.running||!['tailnet','needs-https','serve-failed'].includes(phoneNetwork?.state);
  const list=$('#mobile-devices');list.replaceChildren();
  for(const device of phoneState.devices){
    const row=document.createElement('li'),name=document.createElement('span'),revoke=document.createElement('button');
    name.textContent=device.name;revoke.type='button';revoke.className='outline-button';revoke.textContent='移除';
    revoke.onclick=async()=>{
      try{phoneState=await api.mobileRevoke(device.id);renderMobile();}
      catch(error){$('#mobile-feedback').textContent=error.message;}
    };
    row.append(name,revoke);list.append(row);
  }
  if(!list.children.length){const row=document.createElement('li');row.textContent='还没有配对设备。';list.append(row);}
}
async function openMobileDialog(){
  const dialog=$('#mobile-dialog');
  phoneState=await api.mobileStatus();
  renderMobile();
  if(!dialog.open){$('#mobile-feedback').textContent='';$('#phone-relay-feedback').textContent='';dialog.showModal();await updatePhoneRelay({fill:true});}
  phoneNetwork=await api.mobileNetwork();
  renderMobile();
}
$('#mobile-link').onclick=()=>openMobileDialog().catch(error=>toast(error.message));
$('#mobile-refresh').onclick=()=>openMobileDialog().catch(error=>{$('#mobile-feedback').textContent=error.message;});
$('#mobile-toggle').onclick=async()=>{
  const button=$('#mobile-toggle');button.disabled=true;
  try{phoneState=await api.mobileToggle(!phoneState.running);renderMobile();}
  catch(error){$('#mobile-feedback').textContent=error.message;}
  finally{button.disabled=false;}
};
$('#mobile-pair').onclick=async()=>{
  try{
    const pair=await api.mobilePair();
    $('#mobile-code-box').hidden=false;
    $('#mobile-code').textContent=pair.code;
    $('#mobile-code-note').textContent=`可使用一次，${new Date(pair.expiresAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})} 到期。`;
    clearTimeout(pairExpiryTimer);
    pairExpiryTimer=setTimeout(()=>{$('#mobile-code-box').hidden=true;$('#mobile-code').textContent='';},Math.max(0,pair.expiresAt-Date.now()));
  }catch(error){$('#mobile-feedback').textContent=error.message;}
};
$('#mobile-copy-url').onclick=()=>api.copyText(phoneNetwork.address).then(()=>{$('#mobile-feedback').textContent='手机地址已复制。';});
$('#mobile-enable-network').onclick=async()=>{
  const button=$('#mobile-enable-network');button.disabled=true;
  try{phoneNetwork=await api.mobileNetworkEnable();renderMobile();}
  catch(error){$('#mobile-feedback').textContent=error.message;}
  finally{button.disabled=false;}
};
$('#mobile-setup-help').onclick=()=>api.external('https://tailscale.com/docs/reference/tailscale-cli/serve').catch(error=>{$('#mobile-feedback').textContent=error.message;});
$('#butler-report').onclick=async()=>{
  const summary=$('#butler-summary'),button=$('#butler-report');
  button.disabled=true;summary.hidden=false;summary.textContent='正在读取任务…';
  try{const report=await api.butlerReport();summary.textContent=report.summary;renderButler(report);}
  catch(error){summary.textContent=error.message;}
  finally{button.disabled=false;}
};
$('#butler-form').onsubmit=async event=>{
  event.preventDefault();const feedback=$('#butler-feedback');
  const mailSenders=$('#butler-senders').value.split(/[\s,，]+/u).filter(Boolean);
  if(mailSenders.length>32||mailSenders.some(address=>! /^[a-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(address))){feedback.textContent='最多填写 32 个完整发件地址，每行一个。';return;}
  const proactive={mailSenders};
  for(const [key,id] of Object.entries(butlerFields)){
    const field=$('#butler-'+id);
    proactive[key]=field.type==='checkbox'?field.checked:field.type==='number'?field.valueAsNumber:field.value;
  }
  try{state={...state,...await api.settings({proactive})};feedback.textContent='已保存。';await refreshButler();}
  catch(error){feedback.textContent=error.message;}
};
if($('#voice-action'))$('#voice-action').onclick=()=>startListening();
$('#interrupt-voice').onclick=()=>stopSpeaking();
if($('#wake-action'))$('#wake-action').onclick=()=>toggleWake().catch(error=>toast(error.message));
$('#voice-rate').oninput=()=>$('#rate-value').textContent=rateLabel(Number($('#voice-rate').value));
$('#settings-form').onsubmit=async e=>{e.preventDefault();try{const key=$('#api-key').value.trim();if(key)await api.credential(key);const selected=voices.find(v=>v.id===$('#voice-select').value);const oldMode=listenMode,wasListening=listening;if(wasListening)await haltListening();state=await api.settings({userName:$('#user-name').value.trim(),model:$('#model-select').value,...selectedSpeechSettings(),voiceDailyMinutes:Number($('#voice-daily-minutes').value),liveIdleSeconds:Number($('#live-idle-seconds').value),voiceID:selected?.id,voiceName:selected?.name,voiceRate:Number($('#voice-rate').value),speechPause:Number($('#speech-pause').value),duplex:$('#duplex-enabled').checked,launchView:$('#launch-view').value,autoWake:$('#auto-wake').checked});const loginField=$('#login-enabled');if(loginField.checked!==loginField.defaultChecked){loginField.defaultChecked=await api.login(loginField.checked);}$('#api-key').value='';$('#api-key').placeholder=state.openaiConfigured?'已配置 · 留空保留密钥':'输入你的 OpenAI API 密钥';refreshSettings();$('#settings-dialog').close();setPhase(busy?agentPhase:'idle');toast('设置已保存。');probe();updateWake();if(state.settings.speechMode!=='local'&&wasListening&&oldMode==='conversation')await startListening();else if(state.settings.speechMode!=='local'&&state.settings.autoWake)await api.wakeArm();else await refreshVoiceCapabilities(true);}catch(error){$('#settings-feedback').textContent=error.message;}};
$('#probe').onclick=async()=>{$('#probe-result').textContent='正在验证…';const r=await probe();$('#probe-result').textContent=r.ok?'密钥验证通过（余额需实际调用确认）':`连接失败：${r.status}`;};
$('#stop-preview').onclick=()=>state.settings.speechMode==='local'?stopSpeaking(false):api.liveStop();
$('#test-voice').onclick=async()=>{
  try {
    if ($('#speech-mode').value==='local') {
      speak('你好，我在。今天想先处理哪件事？',{voiceID:$('#voice-select').value,voiceRate:Number($('#voice-rate').value)});
      return;
    }
    const selection=selectedSpeechSettings();
    if (liveState.connected && liveState.model!==selection.liveModel) await haltListening();
    state=await api.settings(selection);
    await api.livePreview();
  } catch (error) { toast(error.message); }
};
for(const b of document.querySelectorAll('[data-permission]'))b.onclick=()=>api.permissions(b.dataset.permission).catch(e=>toast(e.message));
document.addEventListener('keydown',async e=>{if(e.key==='Escape'&&!document.querySelector('dialog[open]')){if(speaking)await stopSpeaking();else if(busy)await api.cancel();else if(listening){if(state?.settings.speechMode!=='local')await api.liveEnd();else{await disableWake();await haltListening();}}setPhase(busy?agentPhase:listening?'listening':'idle');}});
function tick(){
  const now=new Date(), key=dayKey(now);
  $('#clock').textContent=time(now);
  if(key!==nowDayKey){
    const followToday=nowDayKey && dayKey(calendarDate)===nowDayKey;
    nowDayKey=key;$('#date-label').textContent=calendarDateLabel.format(now);
    if(followToday)selectCalendarDate(now);else renderCalendar();
  }
}
tick();setInterval(tick,1000);
(async()=>{state=await api.state();liveState=state.live||liveState;detailVisible=state.detailVisible===true;refreshSettings();renderMessages();renderActivity();updateWake();engineReady=true;setPhase('idle');updateCoreMotion();refreshDashboard();await refreshTelemetry();setInterval(refreshTelemetry,2500);setInterval(refreshDashboard,35000);lastReply=state.messages.filter(x=>x.role==='assistant'&&!x.error).at(-1)?.content||'';probe().then(()=>setPhase(phase)).catch(()=>{$('#connection-label').textContent='模型未连接';});await refreshVoiceCapabilities(true);})().catch(e=>toast('初始化失败：'+e.message));

setInterval(()=>{if(state?.settings.speechMode==='local'&&listening&&listenMode==='conversation'&&!busy&&!speaking&&Date.now()-lastInteractionAt>90000){haltListening().then(()=>{if(state.settings.autoWake)refreshVoiceCapabilities(true);});toast('通话已因静默结束。');}},5000);

$('#dismiss-caption').onclick=()=>showCaption('');
function openMemory(item){
  const dialog=$('#memory-dialog');
  dialog.dataset.id=item?.id||'';
  $('#memory-dialog-title').textContent=item?'编辑记忆':'添加记忆';
  $('#memory-edit').value=item?.text||'';
  $('#memory-feedback').textContent='';
  dialog.showModal();
  $('#memory-edit').focus();
}
$('#save-memory').onclick=async()=>{
  const dialog=$('#memory-dialog'),save=$('#save-memory'),text=$('#memory-edit').value.trim();
  const id=dialog.dataset.id;
  save.disabled=true;
  try{
    state=await (id?api.editMemory(id,text):api.addMemory(text));
    dialog.close();
    renderActivity();
  }catch(error){$('#memory-feedback').textContent=error.message;}
  finally{save.disabled=false;}
};
$('#reminder-form').onsubmit=async e=>{e.preventDefault();try{state=await api.createReminder({text:$('#reminder-text').value,dueAt:new Date($('#reminder-time').value).toISOString()});$('#reminder-dialog').close();renderActivity();toast('提醒已保存。');}catch(error){toast(error.message);}};
$('#history').onclick=async()=>{try{const history=await api.history();const list=$('#history-list');list.replaceChildren();if(!history.length){const p=document.createElement('p');p.textContent='尚无归档会话。点击“新对话”时会自动保存当前记录。';list.append(p);}for(const h of history){const b=document.createElement('button');b.className='history-row';const title=document.createElement('b'),meta=document.createElement('small');title.textContent=h.title;meta.textContent=new Date(h.at).toLocaleString('zh-CN')+' · '+h.count+' 条消息';b.append(title,meta);b.onclick=async()=>{try{await stopSpeaking();state=await api.restoreHistory(h.id);resetCompanionConversation();renderMessages();renderActivity();lastReply=state.messages.filter(x=>x.role==='assistant'&&!x.error).at(-1)?.content||'';$('#history-dialog').close();}catch(e){toast(e.message);}};list.append(b);}$('#history-dialog').showModal();}catch(e){toast(e.message);}};
function attachImage(data,name='图片'){attachment=data;$('#attachment-image').src=data;$('#attachment').hidden=false;$('#attachment span').textContent=name+' · 点击发送后交给当前模型';if(!$('#prompt').value)$('#prompt').value='请分析这张图片。';$('#prompt').focus();}
$('#attach-image').onclick=async()=>{try{const result=await api.pickImage();if(result)attachImage(result.data,result.name);}catch(e){toast(e.message);}};
function stopCamera(){if(cameraStream){for(const track of cameraStream.getTracks())track.stop();cameraStream=null;}$('#camera-preview').srcObject=null;}
$('#camera-button').onclick=async()=>{try{await api.cameraPermission();cameraStream=await navigator.mediaDevices.getUserMedia({video:{width:{ideal:1280},height:{ideal:720}},audio:false});$('#camera-preview').srcObject=cameraStream;$('#camera-dialog').showModal();}catch(e){stopCamera();toast('摄像头暂不可用：'+e.message);}};
$('#camera-dialog').addEventListener('close',stopCamera);
$('#take-photo').onclick=()=>{const video=$('#camera-preview');if(!video.videoWidth){toast('摄像头还在准备，请稍等。');return;}const canvas=document.createElement('canvas');canvas.width=video.videoWidth;canvas.height=video.videoHeight;canvas.getContext('2d').drawImage(video,0,0);attachImage(canvas.toDataURL('image/jpeg',.9),'摄像头照片');$('#camera-dialog').close();};
$('#prompt').addEventListener('paste',async e=>{const item=Array.from(e.clipboardData?.items||[]).find(i=>i.type.startsWith('image/'));if(!item)return;e.preventDefault();try{const file=item.getAsFile();if(file.size>20000000)throw new Error('图片不能超过20MB。');const image=await createImageBitmap(file);const ratio=Math.min(1,1800/Math.max(image.width,image.height));const canvas=document.createElement('canvas');canvas.width=Math.round(image.width*ratio);canvas.height=Math.round(image.height*ratio);canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);image.close();attachImage(canvas.toDataURL('image/png'),'粘贴的图片');}catch(error){toast(error.message);}});

function publishCompanion(){
  if(projectionTimer)return;
  projectionTimer=setTimeout(()=>{projectionTimer=null;
    let mic='checking';
    if(listening)mic=listenMode==='wake'&&Date.now()>followupUntil&&!speaking?'wake':'listening';
    else if(voiceCapabilities){
      if(!voiceCapabilities.inputDevices?.length)mic='missing';
      else if(voiceCapabilities.microphonePermission!==3||(state?.settings.speechMode==='local'&&(voiceCapabilities.speechPermission!==3||!voiceCapabilities.onDevice)))mic='permission';
      else mic='off';
    }
    const voiceView=describeVoice();
    const jobs=state?.jobs||[],running=jobs.filter(j=>['running','approval'].includes(j.status)).length;
    api.companionStatus({ready:engineReady,online:verified,busy:busy||running>0,speaking,phase:phase==='idle'&&running?'working':phase,mic,voiceState:voiceView.voiceState,voiceTitle:voiceView.title,voiceHint:voiceView.detail,voiceAction:voiceView.action,wakeAction:voiceView.wakeAction,awake:listening&&mic==='listening',wakeEnabled,autoWake:state?.settings.autoWake===true,voiceEnabled:state?.settings.voice===true,queue:pendingCommands.length+jobs.filter(j=>j.status==='queued').length,level:speaking?outputLevel:listening?inputLevel:0,status:$('#status-caption').textContent,turnId:activeRun||'',reply:compactReply,transcript:compactTranscript,notice:compactNotice}).catch(()=>{});
  },100);
}
async function refreshVoiceCapabilities(allowAuto=false){
  if(voiceCheckBusy)return;voiceCheckBusy=true;
  try{
    const s=await api.speechStatus();voiceCapabilities=s;
    if(state?.settings.speechMode!=='local'){const l=await api.liveStatus();applyLiveState(l);$('#voice-label').textContent=s.inputDevices?.length?(l.model+' · Cedar'):'未连接麦克风';return;}
    const ready=s.onDevice&&s.speechPermission===3&&s.microphonePermission===3&&s.inputDevices?.length>0;
    $('#voice-label').textContent=!s.inputDevices?.length?'普通话朗读 · 未连接麦克风':ready?'离线普通话 · 可语音打断':'中文语音 · 等待授权';$('#voice-indicator').classList.toggle('amber',!ready);
    if(allowAuto&&state?.settings.autoWake&&ready&&!listening&&!listenStarting&&!autoWakeBlocked){wakeEnabled=true;updateWake();await startListening('wake',true);}
  }catch{voiceCapabilities=null;}finally{voiceCheckBusy=false;publishCompanion();}
}
async function toggleWake(){
  const wanted=liveState.mode==='off'&&liveState.error&&state?.settings.autoWake?true:!state?.settings.autoWake;
  if(state?.settings.speechMode!=='local'){
    state=await api.wakePreference(Boolean(wanted));
    applyLiveState(state.live);
    return;
  }
  state=await api.settings({autoWake:wanted});wakeEnabled=wanted;autoWakeBlocked=false;updateWake();
  if(wanted){if(listening){listenMode='wake';followupUntil=0;showCaption('说“贾维斯”唤醒。');}else await startListening('wake');}
  else await haltListening();
  publishCompanion();
}
async function disableWake(){if(state?.settings.autoWake)state=await api.settings({autoWake:false});wakeEnabled=false;updateWake();}
async function companionCommand(command,text){
  if(command==='submit'){compactNotice='';showCaption('');await submit(text,{image:null,keepDraft:true});}
  if(command==='toggle-mic')await startListening('conversation');
  if(command==='toggle-wake')await toggleWake();
  if(command==='stop-speech')await stopSpeaking();
  if(command==='cancel-task')await handleIntent('cancel-task');
  if(command==='stop-all'){await handleIntent('cancel-all');await disableWake();await haltListening();}
  if(command==='open-settings')await openSettings();
  if(command==='proactive-history')await openButlerDialog();
  if(command==='mobile-connection')await openMobileDialog();
  if(command==='refresh-capabilities')await refreshVoiceCapabilities(true);
}

setInterval(()=>{if(state?.settings.speechMode==='local'&&state.settings.autoWake&&!listening&&!busy&&!listenStarting&&!autoWakeBlocked)refreshVoiceCapabilities(true);},30000);

function resetCompanionConversation(){compactReply='';compactTranscript='';compactNotice='';activeRun=null;publishCompanion();}

function jobLabel(status){return {queued:'排队中',running:'执行中',approval:'等待确认',succeeded:'已完成',failed:'未完成',cancelled:'已取消',interrupted:'已中断',blocked:'依赖受阻'}[status]||status;}
function renderJobs(){
  for(const id of ['tab-tasks','tab-memory','tab-reminders'])$('#'+id).classList.remove('active');$('#activity-mode').textContent='最多 3 项并行';const list=$('#activity-list');list.replaceChildren();
  if(state.queuePaused){const resume=document.createElement('button');resume.className='reminder-create';resume.textContent='恢复上次退出时的待执行队列';resume.onclick=async()=>{state=await api.jobsResume();renderActivity();};list.append(resume);}
  if(!(state.jobs||[]).length){const empty=document.createElement('div');empty.className='empty-activity';const text=document.createElement('p'), help=document.createElement('small');text.textContent='没有后台任务';help.textContent='让 JARVIS 整理文件或准备草稿，进度会显示在这里。';empty.append(text,help);list.append(empty);return;}
  const statusOrder={running:0,approval:1,queued:2};
  const jobs=[...state.jobs].reverse().sort((left,right)=>(statusOrder[left.status]??3)-(statusOrder[right.status]??3));
  for(const job of jobs){
    const row=document.createElement('div');row.className='job-row '+job.status;const marker=document.createElement('span');marker.className='job-marker';marker.setAttribute('aria-hidden','true');if(job.status==='succeeded')marker.append(icon('check'));const detail=document.createElement('button');detail.className='job-detail';const title=document.createElement('b');title.textContent=job.title;const progress=document.createElement('small');progress.textContent=job.error||job.progress?.message||jobLabel(job.status);detail.append(title,progress);detail.onclick=()=>{$('#task-detail-title').textContent=job.title;$('#task-detail-body').textContent=JSON.stringify({状态:jobLabel(job.status),任务编号:job.id,要求:job.instruction,结果:job.result,说明:job.error,依赖:job.dependsOn},null,2);$('#reveal-output').hidden=true;$('#task-dialog').showModal();};const status=document.createElement('span');status.className='job-status '+job.status;status.textContent=jobLabel(job.status);row.append(marker,detail,status);
    if(job.status==='running'&&job.progress?.percent>0){
      const bar=document.createElement('progress');bar.className='job-progress';bar.max=100;bar.value=job.progress.percent;
      bar.setAttribute('aria-label',job.title+'的执行进度');detail.append(bar);
    }
    if(['queued','running','approval'].includes(job.status)){const cancel=document.createElement('button');cancel.className='job-action';cancel.textContent='取消';cancel.setAttribute('aria-label','取消任务：'+job.title);cancel.onclick=()=>api.jobCancel(job.id).catch(e=>toast(e.message));row.append(cancel);}
    else if(['failed','cancelled','interrupted','blocked'].includes(job.status)){const retry=document.createElement('button');retry.className='job-action';retry.textContent='重试';retry.onclick=()=>api.jobRetry(job.id).catch(e=>toast(e.message));row.append(retry);}
    list.append(row);
  }
}
function applyLiveState(s){
  liveState={...liveState,...s};if(state?.settings.speechMode==='local')return;
  listening=['armed','arming','connecting','live'].includes(s.mode);listenMode=s.mode==='armed'?'wake':'conversation';wakeEnabled=s.mode==='armed';nativeAEC=s.aec===true;nativeDuplex=s.duplex===true; speaking=s.connected&&s.playbackActive===true;
  if(!speaking)outputLevel=0;
  if(s.mode==='armed')followupUntil=0;else if(s.connected)followupUntil=Infinity;
  setPhase(s.error?'error':speaking?'speaking':s.connected?'listening':busy?agentPhase:'idle');
  const view=describeVoice();
  $('#duplex-status').textContent=view.title;$('#status-caption').textContent=view.detail;$('#live-mode-label').textContent=view.title;const used=Math.max(0,Math.floor(s.secondsToday||0));$('#voice-cost').textContent='今日 '+Math.floor(used/60)+':'+String(used%60).padStart(2,'0')+' / '+(s.dailyMinutes||30)+' 分钟';
  $('#voice-indicator').classList.toggle('amber',!s.receivingAudio);
  if(s.error){if(compactNotice!==s.error)toast(s.error);if(/余额|额度/.test(s.error)){$('#quota-notice').hidden=false;$('#quota-notice').textContent=s.error;}}
  updateWake();publishCompanion();
}
function appendLiveTranscript(e){
  if(!liveBubble||liveBubbleRole!==e.role){liveBubble=addMessage({role:e.role,content:'',at:new Date().toISOString()});liveBubbleRole=e.role;}
  const body=liveBubble.querySelector('.message-body');body.textContent+=e.text;scrollMessages();
  if(e.role==='user'){compactTranscript=body.textContent;showCaption(compactTranscript);}else{lastReply=body.textContent;compactReply=body.textContent;}publishCompanion();
}
$('#assistant-mode').onchange=async()=>{state=await api.settings({assistantMode:$('#assistant-mode').value});if(state.settings.assistantMode==='quiet')await stopSpeaking();toast({normal:'日常模式：普通任务完成时桌面通知。',focus:'专注模式：减少普通完成提醒。',quiet:'静音模式：不主动语音播报，任务继续。'}[state.settings.assistantMode]);};
for(const b of document.querySelectorAll('[data-mac-access]'))b.onclick=async()=>{try{b.disabled=true;await api.macAccess(b.dataset.macAccess);$('#mac-permission-status').textContent=formatMacStatus(await api.macStatus());refreshDashboard();}catch(e){toast(e.message);}finally{b.disabled=false;}};
$('#refresh-mac-status').onclick=async()=>{try{const s=await api.macStatus();$('#mac-permission-status').textContent=formatMacStatus(s);}catch(e){toast(e.message);}};

function formatMacStatus(s){const names={calendar:'日历',reminders:'提醒事项',notes:'备忘录',mail:'邮件',microphone:'麦克风',camera:'摄像头',screen:'截图',accessibility:'辅助功能'},labels={notDetermined:'首次使用时需要授权',authorized:'已授权',fullAccess:'已授权',granted:'已授权',writeOnly:'仅允许添加',denied:'未允许，请到系统设置开启',restricted:'受到系统限制','needs-access':'等待系统授权',unavailable:'暂不可用'};return Object.entries(names).filter(([key])=>key in s).map(([key,name])=>name+'：'+(labels[typeof s[key]==='string'?s[key]:s[key]?.status]||'请检查系统授权')).join('\n');}

function icon(name) {
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg'), use=document.createElementNS(ns,'use');
  svg.setAttribute('aria-hidden','true');
  use.setAttribute('href','#ico-'+name);svg.append(use);return svg;
}
function updateGauge(gauge, output, percent) {
  $(gauge.startsWith('#')?gauge:'#'+gauge).style.setProperty('--progress', (percent??0)+'%');
  $('#'+output).textContent=percent==null?'—':percent+'%';
}
function dayKey(day) {
  return [day.getFullYear(), String(day.getMonth()+1).padStart(2,'0'), String(day.getDate()).padStart(2,'0')].join('-');
}
function monthDay(day, step=0) {
  return new Date(day.getFullYear(),day.getMonth(),day.getDate()+step);
}
function calendarItems(day) {
  const start=monthDay(day).getTime(), end=monthDay(day,1).getTime();
  const events=(dashboard.calendar?.events||[]).flatMap(e=>{
    const at=Date.parse(e.start), until=Date.parse(e.end);
    return at<end&&Math.max(at+1,until||0)>start?[{kind:'calendar',at,label:e.title,allDay:e.allDay,continues:at<start}]:[];
  });
  const reminders=(state?.reminders||[]).flatMap(r=>{
    const at=Date.parse(r.dueAt);
    return !r.done&&at>=start&&at<end?[{kind:'reminder',at,label:r.text}]:[];
  });
  return [...events,...reminders].sort((a,b)=>Number(Boolean(b.allDay))-Number(Boolean(a.allDay))||a.at-b.at);
}
function renderCalendar() {
  const days=$('#calendar-days'), month=visibleMonth, monthText=monthLabel.format(month);
  const focused=document.activeElement?.dataset.date;
  $('#calendar-month').textContent=monthText;
  $('#calendar-month').setAttribute('aria-live','polite');
  const chosen=dayKey(calendarDate);
  const startDate=monthDay(month,-((month.getDay()+6)%7));
  const fragment=document.createDocumentFragment();
  for(let i=0;i<42;i++){
    const d=monthDay(startDate,i), key=dayKey(d), day=document.createElement('button');
    day.textContent=String(d.getDate());day.dataset.date=key;
    day.dataset.outside=String(d.getMonth()!==month.getMonth());
    const items=calendarItems(d);
    day.dataset.events=String(items.length>0);
    day.setAttribute('aria-label',fullDateLabel.format(d)+(items.length?'，'+items.length+' 项安排':''));
    day.setAttribute('aria-pressed',String(key===chosen));
    if(key===nowDayKey)day.setAttribute('aria-current','date');
    day.onclick=()=>selectCalendarDate(d);
    fragment.append(day);
  }
  days.replaceChildren(fragment);
  if(focused)days.querySelector('[data-date="'+focused+'"]')?.focus({preventScroll:true});
  $('#agenda-date').textContent=calendarDateLabel.format(calendarDate);
  const list=$('#agenda-list'), status=agendaRequestDay!==chosen ? 'loading' : dashboard.calendar?.status;
  const items=calendarItems(calendarDate);
  list.replaceChildren();
  for(const item of items){
    const row=document.createElement('div'), timeLabel=document.createElement('time'), title=document.createElement('b');
    row.className='agenda-entry';row.dataset.kind=item.kind;
    timeLabel.textContent=item.allDay?'全天':item.continues?'进行中':time(item.at);
    title.textContent=item.label||'未命名';title.title=item.label||'未命名';
    row.append(timeLabel,title);list.append(row);
  }
  if(!items.length||status!=='granted'){
    const p=document.createElement('p');
    p.textContent=status==='loading'?'正在读取日程…':status==='needs-access'?'授权后显示 Mac 日历。':status==='unavailable'?'Mac 日历暂不可用。':'这一天没有日程或提醒。';
    list.append(p);
  }
  $('#calendar-access').hidden=status!=='needs-access';
}
function selectCalendarDate(day) {
  calendarDate=day;
  visibleMonth=new Date(day.getFullYear(),day.getMonth(),1);
  renderCalendar();
  refreshDashboard();
}
function openReminder(day=new Date()) {
  const d=dayKey(day)===dayKey(new Date())?new Date(Date.now()+5*60000):new Date(day.getFullYear(),day.getMonth(),day.getDate(),9);
  $('#reminder-time').value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  $('#reminder-text').value='';
  if(!$('#reminder-dialog').open)$('#reminder-dialog').showModal();
}
function renderFiles() {
  const list=$('#file-list'), filter=$('#file-filter').value.trim().toLocaleLowerCase();
  const focused=document.activeElement?.dataset.path, scrollLeft=list.scrollLeft;
  list.replaceChildren();
  const files=(dashboard.files||[]).filter(f=>!filter||(f.name||'').toLocaleLowerCase().includes(filter));
  if(!files.length){
    const p=document.createElement('p');p.className='files-empty';
    p.textContent=snapshotError?'无法读取工作目录，请重新选择。':!snapshotLoaded?'正在读取工作目录…':filter?'没有匹配的文件。':'所选工作目录暂无文件。';
    list.append(p);return;
  }
  for(const file of files){
    const button=document.createElement('button'), name=document.createElement('b'), meta=document.createElement('small');
    button.className='file-card';button.dataset.kind=file.kind;button.dataset.path=file.path;button.title='打开 '+file.name;
    name.textContent=file.name;
    const at=new Date(file.modifiedAt);
    const label={word:'Word',powerpoint:'PowerPoint',excel:'Excel',directory:'文件夹',image:'图片',file:'文件'}[file.kind]||'文件';
    meta.textContent=Number.isFinite(at.getTime())?label+' · '+new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric'}).format(at):label;
    button.append(icon(file.kind==='directory'?'folder':'file'),name,meta);
    button.onclick=async()=>{
      try {
        if(!api.openWorkspaceFile)throw new Error('当前版本还不能打开此文件，请在 Finder 中查看。');
        await api.openWorkspaceFile(file.path);
      } catch(e){toast(e.message);}
    };
    list.append(button);
    if(focused===file.path)button.focus({preventScroll:true});
  }
  list.scrollLeft=scrollLeft;
}
function renderCapabilities() {
  const list=$('#capability-list');
  list.replaceChildren();
  const labels={ready:'可用','needs-access':'待授权',unavailable:'不可用'};
  for(const capability of dashboard.capabilities||[]){
    const row=document.createElement('div'),label=document.createElement('span'),status=document.createElement('strong');
    row.className='capability';
    label.textContent=capability.label;status.dataset.status=capability.status;
    status.textContent=labels[capability.status]||'未检查';
    row.append(label,status);list.append(row);
  }
  if(!list.children.length)list.textContent=snapshotError?'无法读取本机能力。':'暂无本机能力数据。';
}
function refreshDashboard() {
  if(!detailVisible||document.hidden||fetchDashboard||typeof api.dashboard!=='function')return fetchDashboard;
  const day=dayKey(calendarDate);
  fetchDashboard=api.dashboard(day).then(result=>{
    dashboard=result;agendaRequestDay=day;snapshotLoaded=true;snapshotError=false;
    const storage=dashboard.storage;
    updateGauge('storage-gauge','storage-percent',storage?.total>0?Math.round(storage.used/storage.total*100):null);
    renderCalendar();renderFiles();renderCapabilities();
  }).catch(()=>{
    snapshotError=true;agendaRequestDay=day;
    dashboard={calendar:{status:'unavailable',events:[]},files:[],capabilities:[],storage:null};
    updateGauge('storage-gauge','storage-percent',null);
    renderCalendar();renderFiles();renderCapabilities();
  }).finally(()=>{fetchDashboard=null;if(dayKey(calendarDate)!==day)refreshDashboard();});
  return fetchDashboard;
}
async function reloadDashboard() {
  if(fetchDashboard)await fetchDashboard;
  return refreshDashboard();
}
function indicateRoute(route,destination,focus=true) {
  document.querySelectorAll('.top-nav button,.rail button,.orbital-controls button').forEach(button=>{
    if(button.dataset.route===route)button.setAttribute('aria-current','location');else button.removeAttribute('aria-current');
  });
  if(!destination)return;
  if(focus)destination.focus({preventScroll:true});
  destination.scrollIntoView({behavior:reducedMotion.matches?'instant':'smooth',block:'nearest'});
  const target=destination.closest('.panel')||destination;
  target.classList.remove('route-highlight');
  void target.offsetWidth;
  target.classList.add('route-highlight');
}
function openFileSearch(){
  $('#file-search').hidden=false;
  $('#file-filter').focus({preventScroll:true});
}
function closeFileSearch(){
  $('#file-search').hidden=true;
  $('#file-filter').value='';
  renderFiles();
}
const quickPrompts={
  document:'帮我起草一份文档。请先问我文档用途、目标读者和要包含的内容。',
  analyze:'帮我分析数据。请先确认要分析的文件以及我想回答的问题。',
  plan:'帮我制定一份计划。请先问我目标、时间范围和主要限制。'
};
function navigate(route) {
  const target={home:'#core-panel',chat:'#prompt',tasks:'#activity-panel',memory:'#activity-panel',calendar:'#calendar-panel',files:'#files-panel',systems:'#system-panel',actions:'#actions-panel',tools:'#capability-panel'}[route];
  if(target) {
    if(route==='tasks'||route==='memory'){activeTab=route==='tasks'?'jobs':'memory';renderActivity();}
    indicateRoute(route,$(target),route!=='home');
    return;
  }
  if(route==='voice'){startListening('conversation');return;}
  if(route==='reminder'){openReminder();return;}
  if(route==='settings'){$('#settings').click();return;}
  if(route==='find-files'){indicateRoute('files',$('#files-panel'));openFileSearch();return;}
  if(quickPrompts[route]){
    const prompt=$('#prompt');
    if(!prompt.value){prompt.value=quickPrompts[route];prompt.oninput();}
    else toast('已保留输入框里的草稿。');
    indicateRoute('chat',prompt);
  }
}
for(const button of document.querySelectorAll('[data-route]')) button.onclick=()=>navigate(button.dataset.route);
for(const button of document.querySelectorAll('[data-route=home]'))button.setAttribute('aria-current','location');
$('#find-files').onclick=()=>navigate('find-files');
$('#file-filter').oninput=renderFiles;
$('#file-filter').onkeydown=e=>{if(e.key==='Escape'&&!$('#file-search').hidden){e.stopPropagation();closeFileSearch();$('#find-files').focus();}};
$('#close-file-search').onclick=()=>{closeFileSearch();$('#find-files').focus();};
$('#calendar-today').onclick=()=>selectCalendarDate(new Date());
for(const [id,step] of [['calendar-prev',-1],['calendar-next',1]])$('#'+id).onclick=()=>selectCalendarDate(new Date(visibleMonth.getFullYear(),visibleMonth.getMonth()+step,1));
$('#calendar-reminder').onclick=()=>openReminder(calendarDate);
$('#calendar-access').onclick=async()=>{
  const button=$('#calendar-access');button.disabled=true;
  try{await api.macAccess('calendar');await reloadDashboard();if(dashboard.calendar.status==='needs-access')toast('请在 macOS 系统设置中允许 JARVIS 访问日历。');}
  catch(error){toast(error.message);}
  finally{button.disabled=false;}
};
$('#setup-mac-tools').onclick=async()=>{
  const button=$('#setup-mac-tools');
  if(typeof api.macSetup!=='function'){$('#settings').click();return;}
  button.disabled=true;
  try{const result=await api.macSetup();await reloadDashboard();toast(formatMacStatus(result));}catch(error){toast(error.message);}finally{button.disabled=false;}
};
new ResizeObserver(drawCPU).observe($('.cpu-series'));
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshTelemetry();refreshDashboard();}});
