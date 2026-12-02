const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('companion',{
  state:()=>ipcRenderer.invoke('companion:state'),
  action:(name,payload)=>ipcRenderer.invoke('companion:action',name,payload),
  drag:(phase,point)=>ipcRenderer.invoke('companion:drag',phase,point),
  onState:fn=>{const cb=(_,state)=>fn(state);ipcRenderer.on('companion:state',cb);return()=>ipcRenderer.removeListener('companion:state',cb);},
  onFocus:fn=>{const cb=(_,value)=>fn(value);ipcRenderer.on('companion:focus',cb);return()=>ipcRenderer.removeListener('companion:focus',cb);}
});
