const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const { CONFIG_DIR: ROOT } = require('./config.cjs');
const VOICES=[{id:'kokoro:59',name:'男声 · 01',sid:59},{id:'kokoro:65',name:'男声 · 02',sid:65},{id:'kokoro:58',name:'男声 · 03',sid:58}].map(v=>({...v,language:'zh-CN',quality:4,engine:'kokoro',gender:'male'}));
const voiceFor=id=>VOICES.find(v=>v.id===id);
class NeuralVoice {
  constructor({root=ROOT,spawnWorker=spawn}={}){this.root=root;this.spawnWorker=spawnWorker;this.pending=new Map();this.child=null;this.idle=null;this.epoch=0;}
  status(){const model=path.join(this.root,'voice-models/kokoro-multi-lang-v1_1'),python=path.join(this.root,'voice-runtime/bin/python');const available=[python,...['model.onnx','voices.bin','tokens.txt','lexicon-zh.txt','lexicon-us-en.txt','espeak-ng-data','dict'].map(p=>path.join(model,p))].every(p=>fs.existsSync(p));return {available,engine:'Kokoro v1.1 中文 · 本地',voices:available?VOICES:[],model,python};}
  ensure(){
    clearTimeout(this.idle);if(this.child)return this.child;
    const info=this.status();if(!info.available)throw new Error('本地男声组件未安装，请运行项目中的 npm run setup-voice，或选择系统声音。');
    const child=this.spawnWorker(info.python,['-u',path.join(__dirname,'../native/neural_voice.py'),info.model],{stdio:['pipe','pipe','pipe'],env:{HOME:os.homedir(),PATH:'/usr/bin:/bin',PYTHONUNBUFFERED:'1',PYTHONNOUSERSITE:'1',OMP_NUM_THREADS:'2'}});
    this.child=child;let buffer='';
    child.stdout.on('data',data=>{buffer+=data.toString();let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);let event;try{event=JSON.parse(line);}catch{continue;}if(event.type==='fatal'){this.fail(new Error(event.error));continue;}const job=this.pending.get(event.id);if(job){this.pending.delete(event.id);clearTimeout(job.timer);event.error?job.reject(new Error(event.error)):job.resolve(event);this.releaseLater();}}});
    child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});
    child.on('error',()=>{if(this.child===child)this.fail(new Error('本地男声引擎无法启动。'));});
    child.on('close',()=>{if(this.child===child){this.child=null;this.fail(new Error('本地男声引擎已结束，请重试。'));}});return child;
  }
  fail(error){for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(error);}this.pending.clear();}
  releaseLater(){clearTimeout(this.idle);if(!this.pending.size)this.idle=setTimeout(()=>{const child=this.child;this.child=null;child?.stdin.end();},180000).unref();}
  async synthesize(text,voiceID,rate=.45){
    const voice=voiceFor(voiceID);if(!voice)throw new Error('未知的本地音色。');
    const epoch=this.epoch,child=this.ensure(),dir=await fsp.mkdtemp(path.join(os.tmpdir(),'jarvis-neural-')),file=path.join(dir,'speech.wav'),id=crypto.randomUUID();
    try{
      if(epoch!==this.epoch){await fsp.rm(dir,{recursive:true,force:true});return {cancelled:true};}
      const result=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('本地男声合成超时。'));this.cancel();},90000);this.pending.set(id,{resolve,reject,timer});if(child!==this.child||child.exitCode!==null){clearTimeout(timer);this.pending.delete(id);reject(new Error('本地男声引擎已结束。'));return;}child.stdin.write(JSON.stringify({action:'synthesize',id,file,text,sid:voice.sid,speed:Math.min(1.4,Math.max(.7,rate/.45))})+'\n');});
      if(result.cancelled){await fsp.rm(dir,{recursive:true,force:true});return result;}
      if(result.file!==file)throw new Error('语音引擎返回了无效的音频。');
      return {...result,dispose:()=>fsp.rm(dir,{recursive:true,force:true})};
    }catch(error){await fsp.rm(dir,{recursive:true,force:true});throw error;}
  }
  cancel(){this.epoch++;this.child?.stdin.write(JSON.stringify({action:'cancel'})+'\n');for(const p of this.pending.values()){clearTimeout(p.timer);p.resolve({cancelled:true});}this.pending.clear();this.releaseLater();}
  quit(){clearTimeout(this.idle);this.cancel();clearTimeout(this.idle);const child=this.child;this.child=null;child?.kill();}
}
module.exports={NeuralVoice,VOICES,voiceFor,ROOT};
