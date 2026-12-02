const {BrowserWindow,ipcMain,screen,Menu,app}=require('electron');
const path=require('node:path');const {pathToFileURL}=require('node:url');
const {ORB,fit,popupBounds,validPoint,projection}=require('./companion-policy.cjs');
class DesktopCompanion {
  constructor({settings,savePosition,showDetail,command,hasApproval=()=>false}){
    this.settings=settings;this.savePosition=savePosition;this.showDetail=showDetail;this.command=command;this.hasApproval=hasApproval;
    this.state=projection();this.anchor=fit(settings.companionPosition,screen.getAllDisplays());this.dragging=null;this.suspended=false;this.manuallyHidden=false;this.detailVisible=false;
    const base={frame:false,transparent:true,backgroundColor:'#00000000',show:false,resizable:false,maximizable:false,minimizable:false,fullscreenable:false,skipTaskbar:true,acceptFirstMouse:true,hasShadow:false};
    const preferences={preload:path.join(__dirname,'companion-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true};
    this.orb=new BrowserWindow({...base,...this.anchor,focusable:false,title:'JARVIS · 桌面核心',webPreferences:preferences});
    this.popup=new BrowserWindow({...base,...popupBounds(this.anchor,screen.getAllDisplays()),focusable:true,title:'JARVIS · 对话',webPreferences:preferences});
    this.entries=new Map([[this.orb.webContents.id,'companion-orb.html'],[this.popup.webContents.id,'companion-popup.html']]);
    for(const window of [this.orb,this.popup]){
      window.setAlwaysOnTop(true,'floating');window.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true});window.setHiddenInMissionControl(true);
      window.webContents.setWindowOpenHandler(()=>({action:'deny'}));window.webContents.on('will-navigate',e=>e.preventDefault());
      window.webContents.on('did-finish-load',()=>this.send(window));
      window.loadFile(path.join(__dirname,this.entries.get(window.webContents.id)));
      window.on('close',e=>{if(!app.isQuitting){e.preventDefault();window.hide();}});
    }
    this.popup.on('blur',()=>{if(!this.dragging)this.hidePopup();});
    this.orb.once('ready-to-show',()=>{if(!this.detailVisible&&!this.manuallyHidden)this.show();});
    const recover=()=>this.recoverPosition();for(const event of ['display-added','display-removed','display-metrics-changed'])screen.on(event,recover);
    this.handlers=[['companion:state',(e)=>{this.trust(e);return this.snapshot();}],['companion:action',(e,action,payload)=>{this.trust(e);return this.action(action,payload);}],['companion:drag',(e,phase,point)=>{this.trust(e,this.orb);return this.drag(phase,point);}]];
    for(const [name,handler] of this.handlers)ipcMain.handle(name,handler);
  }
  trust(event,only){const window=only||[this.orb,this.popup].find(w=>w.webContents===event.sender);if(!window||event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||event.senderFrame.url!==pathToFileURL(path.join(__dirname,this.entries.get(window.webContents.id))).href)throw new Error('未授权的悬浮界面请求。');}
  snapshot(){return {...this.state,needsApproval:this.hasApproval(),popupOpen:!this.popup.isDestroyed()&&this.popup.isVisible(),orbVisible:!this.orb.isDestroyed()&&this.orb.isVisible(),detailVisible:this.detailVisible,position:{x:this.anchor.x,y:this.anchor.y}};}
  send(window){if(!window.isDestroyed()&&!window.webContents.isLoadingMainFrame())window.webContents.send('companion:state',this.snapshot());}
  broadcast(){this.send(this.orb);this.send(this.popup);}
  publish(value){const previous=this.state;this.state=projection(value);if(!this.detailVisible&&this.state.awake&&!previous.awake&&this.state.mic==='listening')this.openPopup(false);this.broadcast();}
  show(){if(this.suspended||this.detailVisible)return;this.manuallyHidden=false;this.orb.showInactive();this.broadcast();}
  hide(){this.manuallyHidden=true;this.orb.hide();this.hidePopup();}
  setDetailVisible(visible){this.detailVisible=visible;if(visible){this.orb.hide();this.hidePopup();}else if(!this.suspended)this.show();this.broadcast();}
  openPopup(focus=true){if(this.suspended)return;if(this.detailVisible){this.showDetail();return;}this.detailVisible=false;this.manuallyHidden=false;this.orb.showInactive();this.popup.setBounds(popupBounds(this.anchor,screen.getAllDisplays()),false);focus?this.popup.show():this.popup.showInactive();this.command('refresh-capabilities');this.send(this.popup);this.popup.webContents.send('companion:focus',{focus});}
  hidePopup(){this.popup.hide();this.broadcast();}
  togglePopup(){if(this.popup.isVisible()){this.hidePopup();}else this.openPopup(true);}
  suspend(){this.suspended=true;const saved={orb:this.orb.isVisible(),popup:this.popup.isVisible()};this.orb.hide();this.popup.hide();return()=>{this.suspended=false;if(saved.orb&&!this.detailVisible)this.orb.showInactive();if(saved.popup&&!this.detailVisible)this.popup.showInactive();this.broadcast();};}
  recoverPosition(){if(this.orb.isDestroyed()||this.popup.isDestroyed())return;this.anchor=fit(this.anchor,screen.getAllDisplays());this.orb.setBounds(this.anchor,false);if(this.popup.isVisible())this.popup.setBounds(popupBounds(this.anchor,screen.getAllDisplays()),false);this.savePosition({x:this.anchor.x,y:this.anchor.y});this.broadcast();}
  reset(){this.anchor=fit(null,screen.getAllDisplays());this.recoverPosition();this.show();}
  drag(phase,point){
    if(phase==='begin'){if(!validPoint(point))throw new Error('无效坐标。');this.dragging={point,anchor:{...this.anchor}};return true;}
    if(phase==='move'&&this.dragging){if(!validPoint(point))throw new Error('无效坐标。');const d=this.dragging;this.anchor=fit({x:d.anchor.x+point.x-d.point.x,y:d.anchor.y+point.y-d.point.y},screen.getAllDisplays());this.orb.setBounds(this.anchor,false);if(this.popup.isVisible())this.popup.setBounds(popupBounds(this.anchor,screen.getAllDisplays()),false);return true;}
    if(phase==='end'){this.dragging=null;this.savePosition({x:this.anchor.x,y:this.anchor.y});this.broadcast();return true;}
    throw new Error('无效的拖动状态。');
  }
  action(action,payload){
    if(action==='open-popup'){this.openPopup(true);return true;}
    if(action==='close-popup'){this.hidePopup();return true;}
    if(action==='detail'){this.showDetail();return true;}
    if(action==='settings'){if(!this.state.ready)throw new Error('系统正在启动，请稍候。');this.showDetail();this.command('open-settings');return true;}
    if(action==='reset-position'){this.reset();return true;}
    if(action==='context-menu'){this.contextMenu();return true;}
    if(action==='submit'){
      if(!this.state.ready)throw new Error('系统正在启动，请稍候。');
      if(typeof payload?.text!=='string'||!payload.text.trim()||payload.text.length>16000)throw new Error('请输入1到16000字。');
      this.command('submit',{text:payload.text.trim()});return {accepted:true};
    }
    if(['toggle-mic','toggle-wake','stop-speech','cancel-task'].includes(action)){if(!this.state.ready)throw new Error('系统正在启动，请稍候。');this.command(action);return true;}
    throw new Error('此悬浮界面不支持该操作。');
  }
  contextMenu(){Menu.buildFromTemplate([
    {label:'文字交流',click:()=>this.openPopup(true)},
    {label:this.state.wakeEnabled?'暂停语音唤醒':this.state.autoWake?'取消自动语音唤醒':'开启语音唤醒',enabled:this.state.ready,click:()=>{this.openPopup(true);this.command('toggle-wake');}},
    {label:'打开详细界面',click:()=>this.showDetail()},
    {type:'separator'},
    {label:'重置桌面位置',click:()=>this.reset()},
    {label:'暂时隐藏桌面核心',click:()=>this.hide()},
    {label:'退出 JARVIS',click:()=>app.quit()}
  ]).popup({window:this.orb});}
}
module.exports={DesktopCompanion};
