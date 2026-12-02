const {contextBridge,ipcRenderer}=require('electron');
const invoke=(name,...args)=>ipcRenderer.invoke('jarvis:'+name,...args);
contextBridge.exposeInMainWorld('jarvis',{
  liveStart:()=>invoke('live-start'),liveStop:()=>invoke('live-stop'),wakeArm:()=>invoke('wake-arm'),liveStatus:()=>invoke('live-status'),jobs:()=>invoke('jobs'),jobCancel:id=>invoke('job-cancel',id),jobRetry:id=>invoke('job-retry',id),jobsResume:()=>invoke('jobs-resume'),jobSubmit:task=>invoke('job-submit',task),macStatus:()=>invoke('mac-status'),macAccess:resource=>invoke('mac-access',resource),
  livePreview:()=>invoke('live-preview'),liveEnd:()=>invoke('live-end'),wakePreference:enabled=>invoke('wake-preference',enabled),
  state:()=>invoke('state'),companionStatus:state=>invoke('companion-status',state),desktop:()=>invoke('desktop'),showDetail:()=>invoke('show-detail'),telemetry:()=>invoke('telemetry'),chat:(text,image)=>invoke('chat',text,image),cancel:()=>invoke('cancel'),
  dashboard:day=>invoke('dashboard',day),macSetup:()=>invoke('mac-setup'),openWorkspaceFile:file=>invoke('open-workspace-file',file),
  butlerStatus:()=>invoke('butler-status'),butlerReport:()=>invoke('butler-report'),
  mobileStatus:()=>invoke('mobile-status'),mobileNetwork:()=>invoke('mobile-network'),mobileNetworkEnable:()=>invoke('mobile-network-enable'),mobileToggle:value=>invoke('mobile-toggle',value),mobilePair:()=>invoke('mobile-pair'),mobileRevoke:id=>invoke('mobile-revoke',id),
  phoneRelayStatus:()=>invoke('phone-relay-status'),phoneRelayConfigure:config=>invoke('phone-relay-configure',config),phoneRelayPair:()=>invoke('phone-relay-pair'),phoneRelayDevices:()=>invoke('phone-relay-devices'),phoneRelayRevoke:id=>invoke('phone-relay-revoke',id),
  settings:update=>invoke('settings',update),credential:key=>invoke('credential',key),probe:()=>invoke('probe'),
  listen:()=>invoke('listen'),stopListening:()=>invoke('stop-listening'),speechStatus:()=>invoke('speech-status'),speak:(text,options)=>invoke('speak-native',text,options),prepareSpeech:(text,options)=>invoke('prepare-speech',text,options),tts:(text,voice)=>invoke('tts',text,voice),stopTTS:()=>invoke('stop-tts'),resetRecognition:()=>invoke('reset-recognition'),
  workspace:()=>invoke('workspace'),showWorkspace:()=>invoke('show-workspace'),showOutput:file=>invoke('show-output',file),addMemory:text=>invoke('add-memory',text),forget:id=>invoke('forget',id),editMemory:(id,text)=>invoke('edit-memory',id,text),clear:()=>invoke('clear'),
  history:()=>invoke('history'),restoreHistory:id=>invoke('restore-history',id),cancelReminder:id=>invoke('cancel-reminder',id),createReminder:args=>invoke('create-reminder',args),
  approval:(id,allowed)=>invoke('approval',id,allowed),overlay:()=>invoke('overlay'),window:action=>invoke('window',action),external:url=>invoke('external',url),screen:()=>invoke('screen'),export:()=>invoke('export'),
  copyText:text=>invoke('copy-text',text),permissions:kind=>invoke('permissions',kind),login:enabled=>invoke('login',enabled),pickImage:()=>invoke('pick-image'),cameraPermission:()=>invoke('camera-permission'),
  onEvent:fn=>{const handler=(_,event)=>fn(event);ipcRenderer.on('jarvis:event',handler);return()=>ipcRenderer.removeListener('jarvis:event',handler);}
});
