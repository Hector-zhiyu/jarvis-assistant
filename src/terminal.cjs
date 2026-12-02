const {spawn}=require('node:child_process');
const os=require('node:os');
function runTerminal(command,cwd,{signal,timeoutSeconds=30,onOutput=()=>{},redact=s=>s}={}){
  if(typeof command!=='string'||!command.trim()||command.length>16000)throw new Error('命令为空或超过长度限制。');
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    let stdout='',stderr='',truncated=false,timedOut=false,killTimer;
    const child=spawn('/bin/zsh',['-f','-c',command],{cwd,detached:true,env:{PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:os.homedir(),LANG:'zh_CN.UTF-8',TMPDIR:os.tmpdir()},stdio:['ignore','pipe','pipe']});
    const kill=()=>{try{process.kill(-child.pid,'SIGTERM');}catch{}killTimer=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}},500);killTimer.unref();};
    const timeout=setTimeout(()=>{timedOut=true;kill();},Math.min(120,Math.max(1,Number(timeoutSeconds)||30))*1000);
    signal.addEventListener('abort',kill,{once:true});
    const append=(kind,bytes)=>{const text=redact(bytes.toString());if(stdout.length+stderr.length+text.length>64000){truncated=true;return;}if(kind==='stdout')stdout+=text;else stderr+=text;onOutput({kind,text});};
    child.stdout.on('data',b=>append('stdout',b));child.stderr.on('data',b=>append('stderr',b));
    const cleanup=()=>{clearTimeout(timeout);signal.removeEventListener('abort',kill);};
    child.on('error',e=>{cleanup();reject(e);});child.on('close',(code,term)=>{cleanup();if(signal.aborted)reject(new DOMException('已取消终端任务','AbortError'));else resolve({exitCode:code,signal:term,stdout,stderr,timedOut,truncated});});
  });
}
module.exports={runTerminal};
