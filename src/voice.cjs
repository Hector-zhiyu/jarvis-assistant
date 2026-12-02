const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const path=require('node:path'),crypto=require('node:crypto'),fs=require('node:fs/promises'),os=require('node:os');
const {NeuralVoice,voiceFor}=require('./neural-voice.cjs');
const run=promisify(execFile);
class NativeVoice {
  constructor(emit,{neural=new NeuralVoice()}={}){this.emit=emit;this.neural=neural;this.child=null;this.pending=new Map();this.prepared=new Map();this.renders=new Set();this.listening=false;this.aec=false;this.stopping=false;this.epoch=0;this.binary=path.join(__dirname,'../native/jarvis-speech');}
  ensure(){
    if(this.child)return this.child;this.stopping=false;
    const child=spawn(this.binary,[],{stdio:['pipe','pipe','pipe']});this.child=child;let pending='';
    child.stdout.on('data',chunk=>{pending+=chunk.toString();let i;while((i=pending.indexOf('\n'))>=0){const line=pending.slice(0,i);pending=pending.slice(i+1);let event;try{event=JSON.parse(line);}catch{continue;}
      if(event.type==='pcm'){this.onPCM?.(event.audio);continue;}
      this.onNativeEvent?.(event);
      if(event.type==='listening'){this.listening=true;this.aec=event.aec;}
      if(event.type==='stopped'||event.type==='error')this.listening=false;
      if(event.type==='speech-ended'&&!this.finish(event.id,event))continue;
      this.emit({type:'voice',event});
    }});
    child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});
    child.on('error',()=>this.emit({type:'voice',event:{type:'error',text:'无法启动本机语音引擎。'}}));
    child.on('close',()=>{if(this.child!==child)return;this.child=null;this.listening=false;for(const id of this.pending.keys())this.finish(id,{error:'语音引擎已结束。'});this.emit({type:'voice',event:{type:'closed',expected:this.stopping}});});return child;
  }
  finish(id,event){const p=this.pending.get(id);if(!p)return false;clearTimeout(p.timer);this.pending.delete(id);p.audio?.dispose().catch(()=>{});event.error?p.reject(new Error(event.error)):p.resolve(event);return true;}
  command(command){this.ensure().stdin.write(JSON.stringify(command)+'\n');}
  listen(settings){this.command({action:'listen',duplex:settings.duplex!==false,headphones:settings.headphoneMode===true,pauseSeconds:settings.speechPause||1.15});return {requested:true};}
  stopListening(){this.stopSpeaking();if(this.child)this.command({action:'stop-listening'});this.listening=false;}
  stopSpeaking(){
    this.epoch++;this.neural.cancel();for(const child of this.renders)child.kill();
    for(const p of this.prepared.values())p.then(a=>a?.dispose?.()).catch(()=>{});this.prepared.clear();
    if(this.child)this.command({action:'stop-speech'});
    for(const id of this.pending.keys()){const event={type:'speech-ended',id,cancelled:true};this.finish(id,event);this.emit({type:'voice',event});}
  }
  resetRecognition(){if(this.child&&this.listening)this.command({action:'reset-recognition'});}
  selection(settings,override={}){const voiceID=override.voiceID||settings.voiceID;if(voiceID?.startsWith('kokoro:')&&!voiceFor(voiceID))throw new Error('未知的本地音色。');return {voiceID,rate:Math.min(.58,Math.max(.32,Number(override.voiceRate||settings.voiceRate)||.45))};}
  key(text,selection){return JSON.stringify([text,selection.voiceID,selection.rate]);}
  prepare(text,settings,override={}){
    if(typeof text!=='string'||!text.trim()||text.length>4000)return false;
    const s=this.selection(settings,override),key=this.key(text,s);
    if(!voiceFor(s.voiceID)||this.prepared.has(key)||this.prepared.size>=2)return false;
    const promise=this.neural.synthesize(text,s.voiceID,s.rate);promise.catch(()=>{});this.prepared.set(key,promise);return true;
  }
  audio(text,selection){const key=this.key(text,selection),ready=this.prepared.get(key);this.prepared.delete(key);return ready||this.neural.synthesize(text,selection.voiceID,selection.rate);}
  speak(text,settings,override={}){
    if(typeof text!=='string'||!text.trim()||text.length>4000)return Promise.reject(new Error('每段朗读必须在4000字以内。'));
    const id=crypto.randomUUID(),epoch=this.epoch,s=this.selection(settings,override);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.finish(id,{error:'朗读超时，请重试。'});this.stopSpeaking();},Math.max(120000,text.length*250));
      this.pending.set(id,{resolve,reject,timer});
      if(!voiceFor(s.voiceID)){this.command({action:'speak',id,text,voiceID:s.voiceID,rate:s.rate});return;}
      this.emit({type:'voice',event:{type:'synthesizing',id,voice:voiceFor(s.voiceID).name,engine:'kokoro'}});
      this.audio(text,s).then(audio=>{
        if(epoch!==this.epoch||!this.pending.has(id)||audio.cancelled){audio.dispose?.().catch(()=>{});this.finish(id,{cancelled:true});return;}
        this.pending.get(id).audio=audio;this.command({action:'play-file',id,text,file:audio.file});
      }).catch(error=>this.finish(id,{error:error.message}));
    });
  }
  async render(text,settings,voiceID){
    if(typeof text!=='string'||!text.trim()||text.length>4000)throw new Error('朗读内容为空或过长。');
    const selection=this.selection(settings,{voiceID});
    if(voiceFor(selection.voiceID)){const audio=await this.neural.synthesize(text,selection.voiceID,selection.rate);if(audio.cancelled)throw new Error('语音导出已取消。');try{return await fs.readFile(audio.file);}finally{await audio.dispose();}}
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'jarvis-voice-')),file=path.join(dir,'speech.wav');
    try{await new Promise((resolve,reject)=>{const child=spawn(this.binary,['--render',file,'--voice',selection.voiceID],{stdio:['pipe','ignore','ignore']});this.renders.add(child);const timer=setTimeout(()=>child.kill(),90000);child.on('error',e=>{clearTimeout(timer);this.renders.delete(child);reject(e);});child.on('close',code=>{clearTimeout(timer);this.renders.delete(child);code===0?resolve():reject(new Error('语音导出失败。'));});child.stdin.on('error',()=>{});child.stdin.end(text);});return await fs.readFile(file);}finally{await fs.rm(dir,{recursive:true,force:true});}
  }
  async status(){const {stdout}=await run(this.binary,['--status'],{timeout:7000,maxBuffer:256000});const status=JSON.parse(stdout),neural=this.neural.status();return {...status,voices:[...neural.voices,...status.voices],neural:{available:neural.available,engine:neural.engine},listening:this.listening,aec:this.aec};}
  async quit(){this.stopping=true;this.stopSpeaking();this.neural.quit();const child=this.child;if(child){child.stdin.write(JSON.stringify({action:'quit'})+'\n');setTimeout(()=>{if(this.child===child)child.kill();},800).unref();}}
}
module.exports={NativeVoice};
