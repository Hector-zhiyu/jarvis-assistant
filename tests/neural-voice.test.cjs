const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {NativeVoice}=require('../src/voice.cjs');const {NeuralVoice,voiceFor}=require('../src/neural-voice.cjs');
const settings={voiceID:'kokoro:59',voiceRate:.45};
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
test('cancelled neural synthesis never starts delayed playback and disposes its audio',async()=>{
  const synthesis=deferred(),events=[],commands=[];let disposed=0;
  const v=new NativeVoice(x=>events.push(x),{neural:{synthesize:()=>synthesis.promise,cancel(){}}});v.command=c=>commands.push(c);
  const result=v.speak('先生，我在。',settings);v.stopSpeaking();assert.equal((await result).cancelled,true);
  synthesis.resolve({file:'/private/generated.wav',dispose:async()=>{disposed++;}});await new Promise(setImmediate);
  assert.equal(commands.filter(c=>c.action==='play-file').length,0);assert.equal(disposed,1);assert.equal(v.pending.size,0);
});
test('one-sentence lookahead is reused, bounded and cleared on stop',async()=>{
  let calls=0,disposed=0;const commands=[];
  const neural={synthesize:async()=>{calls++;return {file:'/private/generated.wav',dispose:async()=>{disposed++;}};},cancel(){}};
  const v=new NativeVoice(()=>{},{neural});v.command=c=>commands.push(c);
  assert(v.prepare('第一句话。',settings));assert(!v.prepare('第一句话。',settings));assert(v.prepare('第二句话。',settings));assert(!v.prepare('第三句话。',settings));
  const spoken=v.speak('第一句话。',settings);await new Promise(setImmediate);
  const play=commands.find(c=>c.action==='play-file');assert(play);assert.equal(calls,2);v.finish(play.id,{cancelled:false});await spoken;
  v.stopSpeaking();await new Promise(setImmediate);assert.equal(disposed,2);assert.equal(v.prepared.size,0);
});
test('uninstalled neural voices fail explicitly and unrecognized speaker IDs are rejected',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'jarvis-no-model-'));const v=new NeuralVoice({root});
  try{assert.equal(v.status().available,false);await assert.rejects(v.synthesize('你好','kokoro:59'),/未安装/);await assert.rejects(v.synthesize('你好','kokoro:999'),/未知/);assert.equal(voiceFor('kokoro:59').gender,'male');assert.equal(voiceFor('kokoro:999'),undefined);}finally{v.quit();await fs.rm(root,{recursive:true,force:true});}
});
