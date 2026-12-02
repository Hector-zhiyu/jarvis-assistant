const { app,BrowserWindow,ipcMain,globalShortcut,dialog,shell,net,desktopCapturer,systemPreferences,Menu,Tray,nativeImage,screen,Notification,clipboard,powerMonitor,safeStorage }=require('electron');
const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawn,execFile}=require('node:child_process');const {promisify}=require('node:util');
const {Jarvis,CONFIG_DIR,writeJSON,redact,safePath}=require('./core.cjs');
const {DesktopCompanion}=require('./companion.cjs');
const {DashboardStatus}=require('./dashboard-status.cjs');
const {openSupportedApplication,openWorkspaceItem}=require('./workspace-capabilities.cjs');
const {AssistantService}=require('./assistant-service.cjs');const {LiveVoice}=require('./live-voice.cjs');const {MacTools}=require('./mac-tools.cjs');const {openAIKey,saveKey,loadKey}=require('./credentials.cjs');
const {ProactiveCoordinator}=require('./proactive-coordinator.cjs');
const {ProactiveSources}=require('./proactive-sources.cjs');
const {MobileLink,MOBILE_ORIGIN}=require('./mobile-link.cjs');
const {PhoneRelay}=require('./phone-relay.cjs');
const {generatedArtifacts}=require('./phone-artifacts.cjs');
const {resolvePublic}=require('./public-web.cjs');
const {nativeDesktop}=require('./desktop-control.cjs');
const {setTimeout:delay}=require('node:timers/promises');
const {NativeVoice}=require('./voice.cjs');const {runTerminal}=require('./terminal.cjs');const run=promisify(execFile);
let win,jarvis,assistant,live,voice,companion,dashboard,tray,mobile,phoneRelay,reminderTimer,butlerTimer,butlerSpeaking=false,cameraGrantUntil=0,startupComplete=false,desktopLocked=false;const launchedAt=Date.now();
const approvals=new Map(),entry=path.join(__dirname,'index.html');
function send(event){
  if(event.type==='state'&&assistant)event.state={...event.state,jobs:assistant.jobs.list(),queuePaused:assistant.queuePaused,openaiConfigured:Boolean(openAIKey())};
  if(event.type==='wake-detected'&&butlerSpeaking)voice.stopSpeaking();
  if(event.type==='reminder'&&assistant?.proactive?.settings().enabled){
    const {id,text,dueAt}=event.reminder;
    try {
      assistant.proactive.publish({id:`reminder:${id}`,kind:'reminder',title:'JARVIS · 到期提醒',body:text,
        at:dueAt,urgent:true,speak:'你安排的一项提醒到时间了，内容在通知里。'});
      event={...event,managed:true};
    } catch { /* Keep the original reminder if the proactive store is unavailable. */ }
  }
  if(win&&!win.isDestroyed())win.webContents.send('jarvis:event',event);
  if(event.type==='reminder'&&!event.managed&&Notification.isSupported())new Notification({title:event.overdue?'JARVIS · 到期提醒':'JARVIS · 提醒',body:event.reminder.text,silent:false}).show();

}
function trust(event){if(!win||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame||event.senderFrame.url!==require('node:url').pathToFileURL(entry).href)throw new Error('未授权的窗口请求。');}
function handle(name,fn){ipcMain.handle('jarvis:'+name,async(event,...args)=>{trust(event);return fn(...args);});}
function show(){if(!win)return;if(win.isMinimized())win.restore();companion?.setDetailVisible(true);win.show();win.focus();send({type:'detail-visibility',visible:true});}
function toDesktop(){if(!win)return;win.hide();companion?.setDetailVisible(false);send({type:'detail-visibility',visible:false});}
function toggleHUD(){if(win.isVisible())toDesktop();else show();return !win.isVisible();}
function companionCommand(command,payload={}){send({type:'companion-command',command,...payload});}
function openButler(){show();companionCommand('proactive-history');}
function openMobile(){show();companionCommand('mobile-connection');}
async function mobileNetwork(enable=false){
  const binaries=['/Applications/Tailscale.app/Contents/MacOS/Tailscale','/Applications/Tailscale.app/Contents/MacOS/tailscale','/opt/homebrew/bin/tailscale','/usr/local/bin/tailscale'];
  const cli=binaries.find(file=>fs.existsSync(file));
  if(!cli)return {state:'missing'};
  try{
    const {stdout}=await run(cli,['status','--json'],{timeout:4000,maxBuffer:2_000_000});
    const data=JSON.parse(stdout);
    if(data.BackendState!=='Running'||!data.Self?.DNSName)return {state:'disconnected'};
    const host=data.Self.DNSName.replace(/\.$/,'');
    const authority=`${host}:8443`;
    const address=`https://${authority}`;
    if(!MOBILE_ORIGIN.test(address))return {state:'needs-dns'};
    const configResult=await run(cli,['serve','status','--json'],{timeout:4000,maxBuffer:512_000});
    const config=JSON.parse(configResult.stdout||'{}')||{};
    const configs=[config,...Object.values(config.Foreground||{})];
    if(configs.some(item=>item.AllowFunnel?.[authority]))return {state:'public-conflict'};
    const target=mobile.address;
    if(config.Web?.[authority]?.Handlers?.['/']?.Proxy?.replace(/\/$/,'')===target)return {state:'ready',address};
    if(configs.some(item=>item.TCP?.[8443]||Object.keys(item.Web||{}).some(name=>name.endsWith(':8443'))))return {state:'port-conflict'};
    if(!enable)return {state:'tailnet'};
    if(!mobile.status().running)throw new Error('请先开启 Mac 手机接单。');
    try{
      await run(cli,['serve','--bg','--https=8443',target],{timeout:12_000,maxBuffer:512_000});
    }catch(cause){
      if(/https.*enabled|certificates|https:\/\/login\.tailscale\.com/i.test(String(cause.stderr||'')+' '+String(cause.stdout||'')))return {state:'needs-https'};
      return {state:'serve-failed'};
    }
    return mobileNetwork();
  }catch{return {state:'disconnected'};}
}
function tickButler(){
  if(!assistant?.proactive)return;
  return assistant.proactive.tick().catch(()=>{}).finally(()=>send({type:'proactive-status'}));
}
function proactiveNotification(event){
  if(Notification.isSupported()){
    const notification=new Notification({title:event.title,body:event.body,silent:true});
    notification.on('click',openButler);
    notification.show();
  }
  queueMicrotask(()=>send({type:'proactive-notice',text:event.title}));
  if(!event.speak||butlerSpeaking||voice.listening||voice.pending.size||approvals.size||!['off','armed'].includes(live?.mode))return;
  butlerSpeaking=true;
  voice.speak(event.speak,jarvis.settings).catch(()=>{}).finally(()=>{butlerSpeaking=false;});
}
let displayedApproval=null;
function nextApproval(){if(displayedApproval||!approvals.size)return;const [id,p]=approvals.entries().next().value;displayedApproval=id;show();send({type:'approval',id,...p.proposal,preview:redact(p.proposal.preview||'')});companion?.broadcast();}
function ask(proposal,signal){return new Promise(resolve=>{if(signal?.aborted)return resolve(false);const id=crypto.randomUUID();const done=value=>{const p=approvals.get(id);if(!p)return;clearTimeout(p.timer);approvals.delete(id);signal?.removeEventListener('abort',abort);if(displayedApproval===id){displayedApproval=null;send({type:'approval-closed',id});}resolve(value);nextApproval();companion?.broadcast();};const abort=()=>done(false);const timer=setTimeout(()=>done(false),300000);approvals.set(id,{done,timer,proposal});signal?.addEventListener('abort',abort,{once:true});nextApproval();});}
function approvalForJob(jobId){
  for(const [id,pending] of approvals)if(pending.proposal.jobId===jobId && pending.proposal.localOnly!==true)return {id,...pending.proposal};
  return null;
}
function decidePhoneApproval(jobId,id,allowed){
  const pending=approvals.get(id);
  if(!pending||pending.proposal.localOnly===true||pending.proposal.jobId!==jobId)return false;
  pending.done(allowed===true);
  return true;
}
function stopSpeech(){if(live?.ready)live.interrupt();else voice?.stopSpeaking();}
async function openFile(filename){
  const error=await shell.openPath(filename);
  if(error)throw new Error('无法打开文件：'+error);
}
async function readDocument(file){if(path.extname(file).toLowerCase()==='.pdf'){const {stdout}=await run(path.join(__dirname,'../native/jarvis-speech'),['--extract-pdf',file],{timeout:20000,maxBuffer:2_000_000});const d=JSON.parse(stdout);if(d.error)throw new Error(d.error);return d.text||'此 PDF 没有可提取的文字，可能是扫描件。';}const {stdout}=await run('/usr/bin/textutil',['-convert','txt','-stdout',file],{timeout:20000,maxBuffer:2_000_000});return stdout;}
const desktopControl={
  isLocked:()=>desktopLocked,
  async status(signal){
    return {...await nativeDesktop({action:'status'},signal),detailVisible:win?.isVisible()===true,locked:desktopLocked};
  },
  waitForUnlock(signal){
    if(!desktopLocked)return Promise.resolve();
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{powerMonitor.removeListener('unlock-screen',unlocked);signal?.removeEventListener('abort',aborted);};
      const unlocked=()=>{cleanup();resolve();};
      const aborted=()=>{cleanup();reject(signal.reason);};
      if(signal?.aborted){aborted();return;}
      powerMonitor.once('unlock-screen',unlocked);
      signal?.addEventListener('abort',aborted,{once:true});
    });
  },
  async begin(previous,signal){
    const restoreCompanion=companion?.suspend();
    const restore=()=>{
      if(app.isQuitting)return;
      app.show();
      restoreCompanion?.();
      if(previous.detailVisible)show();
      else toDesktop();
    };
    if(win?.isVisible())win.hide();
    app.hide();
    try{await delay(260,undefined,{signal});return restore;}
    catch(error){restore();throw error;}
  },
  async resumeTarget(signal){
    if(win?.isVisible())win.hide();
    app.hide();
    await delay(260,undefined,{signal});
  },
  async capture(signal){
    if(desktopLocked)throw new Error('Mac 已锁定。解锁后可重新启动桌面操作。');
    const before=await nativeDesktop({action:'status'},signal);
    if(!before.screen||!before.accessibility||before.postEvents===false||!before.frontmost?.pid)throw new Error('当前桌面需要屏幕录制和辅助功能权限。');
    if(before.frontmost.bundleId==='org.jarvisassistant.mac')throw new Error('请先把要操作的应用切到前面，再交给 Jarvis。');
    const candidate=before.frontmost.location;
    const near=candidate&&Number.isFinite(candidate.x)&&Number.isFinite(candidate.y)?candidate:screen.getCursorScreenPoint();
    const active=screen.getDisplayNearestPoint(near);
    const sources=await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:1600,height:1200}});
    signal?.throwIfAborted();
    const image=sources.find(source=>source.display_id===String(active.id))?.thumbnail;
    if(!image||image.isEmpty())throw new Error('无法读取当前显示器。请检查屏幕录制权限。');
    const after=await nativeDesktop({action:'status'},signal);
    if(after.frontmost?.pid!==before.frontmost.pid)throw new Error('截图时前台应用变了，请重新下达指令。');
    const {width,height}=image.getSize();
    return {image:'data:image/png;base64,'+image.toPNG().toString('base64'),width,height,bounds:active.bounds,pid:before.frontmost.pid};
  },
  perform(frame,steps,signal){
    if(desktopLocked)throw new Error('Mac 已锁定，鼠标和键盘操作已暂停。');
    return nativeDesktop({action:'perform',expectedPid:frame.pid,steps},signal);
  }
};
function setupIPC(){
  handle('state',()=>({...assistant.state(),live:live.status(),version:app.getVersion(),login:app.getLoginItemSettings().openAtLogin,detailVisible:win?.isVisible()||false}));
  handle('companion-status',value=>{companion?.publish(value);return true;});
  handle('desktop',()=>{toDesktop();return true;});
  handle('show-detail',()=>{show();return true;});
  handle('telemetry',()=>jarvis.telemetry());
  handle('dashboard',day=>dashboard.snapshot(day));
  handle('mac-setup',()=>dashboard.setup());
  handle('open-workspace-file',file=>openWorkspaceItem(jarvis.settings.workspace,file,{safePath,openFile}));
  handle('chat',(text,image)=>{if(image!==undefined&&image!==null&&(!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(image)||image.length>12_000_000))throw new Error('无效的图片附件。');return assistant.chat(text,image);});
  handle('cancel',()=>{assistant.cancelAll();stopSpeech();return true;});
  handle('settings',async update=>{if(update?.voiceID){const info=await voice.status();if(!info.voices.some(v=>v.id===update.voiceID))throw new Error('此声音尚未安装，请选择列表中的声音。');}jarvis.setSettings(update||{});if(update?.proactive||update?.assistantMode)void tickButler();return assistant.state();});
  handle('butler-status',()=>assistant.proactive.status());
  handle('butler-report',()=>assistant.butlerReport());
  handle('mobile-status',()=>mobile.status());
  handle('mobile-network',()=>mobileNetwork());
  handle('mobile-network-enable',()=>mobileNetwork(true));
  handle('mobile-toggle',async enabled=>{
    if(typeof enabled!=='boolean')throw new Error('手机连接设置无效。');
    const status=enabled?await mobile.start():await mobile.stop();
    jarvis.setSettings({mobileConnection:enabled});
    return status;
  });
  handle('mobile-pair',()=>mobile.makePairing());
  handle('mobile-revoke',id=>mobile.revoke(id));
  handle('phone-relay-status',()=>phoneRelay.status());
  handle('phone-relay-configure',input=>phoneRelay.configure(input));
  handle('phone-relay-pair',()=>phoneRelay.makePairing());
  handle('phone-relay-devices',()=>phoneRelay.devices());
  handle('phone-relay-revoke',id=>phoneRelay.revoke(id));
  handle('credential',key=>{saveKey(key,safeStorage);return {configured:true};});
  handle('probe',async()=>{
    const key=openAIKey();
    if(!key)return {ok:false,status:'请先配置 OpenAI 密钥',provider:'OpenAI'};
    try{
      const url='https://api.openai.com/v1/models/'+encodeURIComponent(jarvis.settings.model);
      const response=await net.fetch(url,{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(15000)});
      await response.body?.cancel();
      return {ok:response.ok,status:response.status,provider:'OpenAI'};
    }catch{return {ok:false,status:'无法连接 OpenAI',provider:'OpenAI'};}
  });
  handle('live-start',()=>{if(butlerSpeaking)voice.stopSpeaking();return live.start(false,{greet:true});});
  handle('live-end',()=>live.endConversation());
  handle('live-stop',()=>live.off());
  handle('wake-arm',()=>live.arm());
  handle('live-status',()=>live.status());
  handle('wake-preference',async enabled=>{
    if(typeof enabled!=='boolean')throw new Error('无效的唤醒设置。');
    jarvis.setSettings({autoWake:enabled});
    send({type:'assistant-state',state:assistant.state()});
    if(enabled&&live.mode==='off')await live.arm();
    if(!enabled&&['armed','arming'].includes(live.mode))await live.off();
    return {...assistant.state(),live:live.status()};
  });
  handle('live-preview',()=>live.announce('你好，我是贾维斯。今天想先处理哪件事？'));
  handle('jobs',()=>assistant.jobs.list());handle('job-cancel',id=>assistant.cancelJob(String(id)));handle('job-retry',id=>assistant.jobs.retry(String(id)));handle('jobs-resume',()=>assistant.resume());
  handle('job-submit',task=>{if(assistant.queuePaused)throw new Error('请先恢复或取消旧队列。');return assistant.jobs.submit(task);});
  handle('mac-status',async()=>{
    const [mac,desktop]=await Promise.all([new MacTools({approve:ask}).status(),desktopControl.status().catch(()=>null)]);
    return {...mac,accessibility:desktop?.accessibility&&desktop.postEvents!==false?'granted':'needs-access',screen:desktop?.screen?'granted':'needs-access'};
  });
  handle('mac-access',resource=>new MacTools({approve:ask}).execute('mac_request_access',{resource}));
  handle('listen',()=>voice.listen(jarvis.settings));handle('stop-listening',()=>voice.stopListening());handle('stop-tts',stopSpeech);handle('reset-recognition',()=>voice.resetRecognition());
  handle('speech-status',()=>voice.status());
  handle('speak-native',(text,overrides={})=>voice.speak(redact(text),jarvis.settings,{voiceID:overrides.voiceID,voiceRate:Math.min(.58,Math.max(.32,Number(overrides.voiceRate)||jarvis.settings.voiceRate))}));
  handle('prepare-speech',(text,overrides={})=>voice.prepare(redact(text),jarvis.settings,{voiceID:overrides.voiceID,voiceRate:overrides.voiceRate}));
  handle('tts',async(text,previewVoice)=>new Uint8Array(await voice.render(redact(text),jarvis.settings,previewVoice)));
  handle('workspace',async()=>{if(jarvis.active)throw new Error('请在当前任务结束后切换目录。');const r=await dialog.showOpenDialog(win,{properties:['openDirectory','createDirectory'],title:'选择 JARVIS 的工作目录',defaultPath:jarvis.settings.workspace});return r.canceled?jarvis.state():jarvis.setWorkspace(r.filePaths[0]);});
  handle('show-workspace',()=>shell.openPath(jarvis.settings.workspace));
  handle('show-output',async relative=>{const {safePath}=require('./core.cjs');shell.showItemInFolder(await safePath(jarvis.settings.workspace,relative));});
  handle('add-memory',text=>{jarvis.remember(text);return assistant.state();});
  handle('forget',id=>{jarvis.forget(String(id));return assistant.state();});
  handle('edit-memory',(id,text)=>{jarvis.editMemory(String(id),text);return assistant.state();});
  handle('clear',()=>jarvis.clearConversation());
  handle('history',()=>jarvis.listHistory());handle('restore-history',id=>jarvis.restoreHistory(String(id)));handle('cancel-reminder',id=>jarvis.cancelReminder(String(id)));handle('create-reminder',async args=>{await jarvis.execute('set_reminder',{text:args.text,due_at:args.dueAt},new AbortController().signal,'local-reminder');return jarvis.state();});
  handle('approval',(id,allowed)=>{approvals.get(id)?.done(allowed===true);return true;});
  handle('overlay',toggleHUD);handle('window',action=>{if(action==='minimize')win.minimize();if(action==='close')toDesktop();if(action==='fullscreen')win.setFullScreen(!win.isFullScreen());return true;});
  handle('external',async url=>{const {url:valid}=await resolvePublic(url);await shell.openExternal(valid.href);return true;});
  handle('copy-text',text=>{if(typeof text!=='string'||text.length>200000)throw new Error('复制内容过长。');clipboard.writeText(redact(text));return true;});
  handle('permissions',kind=>{const targets={microphone:'Privacy_Microphone',speech:'Privacy_SpeechRecognition',screen:'Privacy_ScreenCapture',camera:'Privacy_Camera',voices:'com.apple.preference.universalaccess?SpokenContent',automation:'Privacy_Automation',calendar:'Privacy_Calendars',reminders:'Privacy_Reminders',accessibility:'Privacy_Accessibility'};if(!targets[kind])throw new Error('未知设置项。');return shell.openExternal(kind==='voices'?'x-apple.systempreferences:'+targets[kind]:'x-apple.systempreferences:com.apple.preference.security?'+targets[kind]);});
  handle('login',enabled=>{if(typeof enabled!=='boolean')throw new Error('无效设置。');if(enabled!==app.getLoginItemSettings().openAtLogin)app.setLoginItemSettings({openAtLogin:enabled});return app.getLoginItemSettings().openAtLogin;});
  handle('pick-image',async()=>{const r=await dialog.showOpenDialog(win,{title:'选择要分析的图片',properties:['openFile'],filters:[{name:'图片',extensions:['png','jpg','jpeg','webp']}]});if(r.canceled)return null;const p=r.filePaths[0];if((await fsp.stat(p)).size>20_000_000)throw new Error('图片不能超过20MB。');const image=nativeImage.createFromPath(p);if(image.isEmpty())throw new Error('图片无法读取。');const size=image.getSize();const scale=Math.min(1,1800/Math.max(size.width,size.height));return {data:image.resize({width:Math.round(size.width*scale),height:Math.round(size.height*scale)}).toDataURL(),name:path.basename(p)};});
  handle('camera-permission',async()=>{const info=await voice.status();if(!info.cameraAvailable)throw new Error('未检测到可用摄像头，请连接设备并检查系统权限。');const allowed=systemPreferences.getMediaAccessStatus('camera')==='granted'||await systemPreferences.askForMediaAccess('camera');if(!allowed)throw new Error('请在系统设置中允许 JARVIS 使用摄像头。');cameraGrantUntil=Date.now()+30000;return true;});
  handle('screen',async()=>{const wasVisible=win.isVisible();const restoreCompanion=companion?.suspend();const display=screen.getDisplayMatching(win.getBounds());try{if(wasVisible){win.hide();await new Promise(r=>setTimeout(r,250));}const sources=await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:1800,height:1200}});const source=sources.find(x=>x.display_id===String(display.id))||sources[0];if(!source||source.thumbnail.isEmpty())throw new Error('请在系统设置 → 隐私与安全性 → 屏幕与系统音频录制中允许 JARVIS，再重启应用。');return source.thumbnail.toDataURL();}finally{restoreCompanion?.();if(wasVisible)show();}});
  handle('export',async()=>{const r=await dialog.showSaveDialog(win,{title:'导出当前对话',defaultPath:path.join(jarvis.settings.workspace,'JARVIS-对话-'+new Date().toISOString().slice(0,10)+'.txt'),filters:[{name:'文本',extensions:['txt']}]});if(r.canceled)return false;await fsp.writeFile(r.filePath,jarvis.data.messages.map(x=>`${x.role==='user'?'你':'JARVIS'} · ${x.at}\n${x.content}`).join('\n\n'),{mode:0o600});return true;});
}
app.setName('Jarvis Assistant');
app.setPath('userData',path.join(CONFIG_DIR,'electron'));
if(!app.requestSingleInstanceLock())app.quit();
else{

  app.on('second-instance',()=>{if(win?.isVisible())show();else companion?.openPopup(true);});
  app.whenReady().then(()=>{
    let credentialError;
    try { loadKey(safeStorage); } catch (error) { credentialError=error.message; }
    voice=new NativeVoice(send);
    const appStatus=async()=>{
      const audio=await voice.status();
      return {version:app.getVersion(),currentView:win?.isVisible()?'详细控制台':'桌面悬浮核心',
        floatingCore:true,microphoneCount:audio.inputDevices?.length||0,live:live?.status(),
        backgroundJobs:assistant?.jobs.list().slice(-20)};
    };
    assistant=new AssistantService({fetcher:(url,opts)=>net.fetch(url,{...opts,redirect:'error'}),emit:send,approve:ask,desktop:desktopControl,
      openApp:(name,signal)=>openSupportedApplication(name,bundle=>run('/usr/bin/open',['-b',bundle],{timeout:10000,signal})),
      openFile,decodeImage:filename=>nativeImage.createFromPath(filename),runCommand:runTerminal,trashFile:file=>shell.trashItem(file),
      readDocument,appStatus,foreground:()=>Boolean(win?.isFocused()||companion?.popup?.isFocused()),
      notify:text=>{if(Notification.isSupported())new Notification({title:'JARVIS · 任务管家',body:text,silent:true}).show();}});
    jarvis=assistant.jarvis;
    mobile=new MobileLink({dir:CONFIG_DIR,jobs:assistant.jobs,paused:()=>assistant.queuePaused});
    phoneRelay=new PhoneRelay({dir:CONFIG_DIR,jobs:assistant.jobs,paused:()=>assistant.queuePaused,
      approvalFor:approvalForJob,decide:decidePhoneApproval,memories:()=>jarvis.recall(),
      artifacts:job=>generatedArtifacts(job,job.result?.workspace||jarvis.settings.workspace)});
    assistant.sharedMemory=query=>phoneRelay.memoryContext(query);
    assistant.proactive=new ProactiveCoordinator({dir:CONFIG_DIR,
      sources:new ProactiveSources({macTools:new MacTools({timeoutMs:8000}),dir:CONFIG_DIR}),
      state:()=>({settings:jarvis.settings,get jobs(){return assistant.jobs.list();}}),
      notify:proactiveNotification});
    jarvis.settings.proactive=assistant.proactive.settings();
    dashboard=new DashboardStatus({
      mac:new MacTools({timeoutMs:4500}),requestMac:new MacTools(),workspace:()=>jarvis.settings.workspace,
      mediaStatus:kind=>systemPreferences.getMediaAccessStatus(kind),
      requestMedia:async kind=>systemPreferences.getMediaAccessStatus(kind)==='granted'||await systemPreferences.askForMediaAccess(kind),
      requestScreen:async()=>{
        const {stdout}=await run(path.join(__dirname,'../native/jarvis-speech'),['--request-screen-access'],{timeout:45000});
        return JSON.parse(stdout).granted===true;
      },
      officeReady:()=>true
    });
    live=new LiveVoice({voice,emit:send,delegate:history=>assistant.delegate(history),settings:()=>jarvis.settings,dir:CONFIG_DIR,
      getConversationContext:()=>assistant.voiceContext(),
      configureWake:autoWake=>{jarvis.setSettings({autoWake});send({type:'assistant-state',state:assistant.state()});}});
    assistant.live=live;
    setupIPC();
    const workArea=screen.getPrimaryDisplay().workAreaSize;
    const referenceRatio=1672/941;
    const detailWidth=Math.max(1040,Math.min(1672,workArea.width-24,Math.floor((workArea.height-24)*referenceRatio)));
    const detailHeight=Math.max(740,Math.round(detailWidth/referenceRatio));
    win=new BrowserWindow({width:detailWidth,height:detailHeight,minWidth:1040,minHeight:740,title:'JARVIS',titleBarStyle:'hidden',trafficLightPosition:{x:20,y:22},backgroundColor:'#071015',transparent:true,show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true,backgroundThrottling:false}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());
    const cameraAllowed=(wc,permission,details={})=>wc===win.webContents&&permission==='media'&&Date.now()<cameraGrantUntil&&(!details.mediaTypes||details.mediaTypes.every(x=>x==='video'));
    win.webContents.session.setPermissionRequestHandler((wc,permission,callback,details)=>callback(cameraAllowed(wc,permission,details)));
    win.webContents.session.setPermissionCheckHandler((wc,permission,_origin,details)=>cameraAllowed(wc,permission,details));
    companion=new DesktopCompanion({settings:jarvis.settings,showDetail:show,command:companionCommand,hasApproval:()=>approvals.size>0,savePosition:point=>{jarvis.settings.companionPosition=point;writeJSON(path.join(CONFIG_DIR,'settings.json'),jarvis.settings);}});
    win.loadFile(entry);win.once('ready-to-show',()=>{
      startupComplete=true;
      if(credentialError)send({type:'notice',text:credentialError});
      const setupAccess=app.commandLine.hasSwitch('setup-mac-tools');
      if(jarvis.settings.launchView==='detail'||setupAccess)show();else toDesktop();
      jarvis.pollReminders();
      phoneRelay.start();
      if(jarvis.settings.mobileConnection)mobile.start().catch(e=>send({type:'notice',text:e.message}));
      void tickButler();
      if(jarvis.settings.speechMode!=='local'&&jarvis.settings.autoWake)live.arm().catch(()=>{});
      if(setupAccess)dashboard.setup().then(result=>{
        writeJSON(path.join(CONFIG_DIR,'dashboard-access.json'),{result,at:new Date().toISOString()});
        send({type:'dashboard-access',result});
      }).catch(error=>send({type:'notice',text:error.message}));
    });
    win.on('hide',()=>{send({type:'window-hidden'});send({type:'detail-visibility',visible:false});if(!app.isQuitting)companion?.setDetailVisible(false);});
    win.on('show',()=>{companion?.setDetailVisible(true);send({type:'detail-visibility',visible:true});});
    win.on('minimize',()=>send({type:'detail-visibility',visible:false}));
    win.on('restore',()=>send({type:'detail-visibility',visible:win.isVisible()}));
    win.on('close',e=>{if(!app.isQuitting){e.preventDefault();toDesktop();}});
    const iconPath=path.join(__dirname,'../assets/tray.png');
    if(fs.existsSync(iconPath)){const image=nativeImage.createFromPath(iconPath).resize({width:18,height:18});image.setTemplateImage(true);tray=new Tray(image);tray.setToolTip('JARVIS');tray.setContextMenu(Menu.buildFromTemplate([
      {label:'快速交流',click:()=>{toDesktop();companion.openPopup(true);}},{label:'打开详细界面',click:show},{label:'主动管家',click:openButler},{label:'iPhone 连接',click:openMobile},{label:'回到桌面核心',click:toDesktop},
      {label:'开启 / 暂停语音唤醒',click:()=>{if(!win.isVisible())companion.openPopup(true);companionCommand('toggle-wake');}},{label:'重置桌面核心位置',click:()=>companion.reset()},
      {label:'停止任务与语音',click:()=>companionCommand('stop-all')},{type:'separator'},{label:'退出',click:()=>app.quit()}
    ]));tray.on('click',()=>{if(win.isVisible())show();else companion.openPopup(true);});}
    globalShortcut.register('CommandOrControl+Shift+J',()=>{if(win.isVisible()){if(win.isFocused())toDesktop();else show();}else companion.togglePopup();});
    globalShortcut.register('CommandOrControl+Shift+Space',()=>{if(win.isVisible())show();else companion.openPopup(true);send({type:'toggle-mic'});});
    Menu.setApplicationMenu(Menu.buildFromTemplate([{label:'JARVIS',submenu:[{label:'关于 JARVIS',role:'about'},{label:'打开详细界面',click:show},{label:'回到桌面核心',click:toDesktop},{type:'separator'},{role:'quit'}]},{label:'编辑',submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]},{label:'视图',submenu:[{role:'togglefullscreen'},{label:'切换详细界面 / 桌面核心',accelerator:'CommandOrControl+Shift+H',click:toggleHUD}]}]));
    reminderTimer=setInterval(()=>jarvis.pollReminders(),1000);
    butlerTimer=setInterval(tickButler,60_000);
    powerMonitor.on('resume',()=>void tickButler());
    powerMonitor.on('lock-screen',()=>{desktopLocked=true;});
    powerMonitor.on('unlock-screen',()=>{desktopLocked=false;});
  });
  app.on('activate',()=>{if(!startupComplete)return;if(win.isVisible())show();else if(!companion.popup.isVisible()){if(Date.now()-launchedAt<1500)companion.show();else companion.openPopup(true);}});app.on('before-quit',e=>{if(app.isQuitting)return;e.preventDefault();app.isQuitting=true;clearInterval(reminderTimer);clearInterval(butlerTimer);phoneRelay?.stop();assistant?.shutdown();globalShortcut.unregisterAll();Promise.allSettled([live?.quit(),mobile?.stop()]).finally(async()=>{await voice?.quit();app.exit(0);});});
}
