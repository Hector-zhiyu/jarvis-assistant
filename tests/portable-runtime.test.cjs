'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_MODEL, REALTIME_MODEL } = require('../src/config.cjs');
const { AssistantService } = require('../src/assistant-service.cjs');
const { safePath } = require('../src/core.cjs');
const { resolvePublic, routable } = require('../src/public-web.cjs');
const { openAIKey, loadKey, saveKey } = require('../src/credentials.cjs');
const { MacTools } = require('../src/mac-tools.cjs');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-test-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('a new profile opens the dashboard with a private empty workspace and the microphone off', t=>{
  const dir=directory(t);
  const service = new AssistantService({dir,emit(){},keyProvider:()=>'',neuralAvailable:false});
  t.after(()=>service.shutdown());
  const {configured, settings, messages, memories, jobs} = service.state();
  assert.equal(configured,false);
  assert.equal(settings.model,DEFAULT_MODEL);
  assert.equal(settings.liveModel,REALTIME_MODEL);
  assert.equal(settings.launchView,'detail');
  assert.equal(settings.autoWake,false);
  assert.equal(settings.workspace,path.join(dir,'Workspace'));
  for (const items of [messages,memories,jobs,fs.readdirSync(settings.workspace)]) assert.equal(items.length,0);
});

test('text is submitted to the public Responses endpoint with the selected model',async t=>{
  const key = 'test-transport-value';
  const events = [{type:'response.output_text.delta',delta:'ok'}, {type:'response.completed',response:{
    status:'completed',usage:{total_tokens:7},output:[{type:'message',content:[{type:'output_text',text:'ok'}]}]
  }}];
  let calls=0;
  const service = new AssistantService({dir:directory(t),emit(){},keyProvider:()=>key,neuralAvailable:false,
    fetcher:async (url, options)=>{
      calls++;
      assert.equal(url,'https://api.openai.com/v1/responses');
      assert.equal(options.headers.Authorization,'Bearer '+key);
      const body=JSON.parse(options.body);
      assert.equal(body.model,DEFAULT_MODEL);
      assert.equal(body.store,false);
      assert.ok(body.input.some(item=>item.role==='user'));
      return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''));
    }});
  t.after(()=>service.shutdown());
  const result=await service.chat('Say ok.');
  assert.equal(result.content,'ok');
  assert.equal(calls,1);
  assert.equal(service.state().tokens,7);
});

test('credential file uses only the application encoder and configured environment', t=>{
  const dir=directory(t);
  const value='sk-'+'example'.repeat(3);
  const vault={isEncryptionAvailable:()=>true,encryptString:()=>Buffer.from([34,12,15]),
    decryptString:bytes=>{assert.deepEqual([...bytes],[34,12,15]);return value;}};
  const prior=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY='fixture-environment-value';
  t.after(()=>{loadKey(vault,path.join(dir,'empty'));if(prior===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=prior;});
  loadKey(vault,dir);
  assert.equal(openAIKey(),'fixture-environment-value');
  saveKey(value,vault,dir);
  assert.equal(openAIKey(),value);
  const file=path.join(dir,'openai-key.enc');
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal(fs.readFileSync(file).includes(value),false);
  loadKey(vault,dir);
  assert.equal(openAIKey(),value);
});

test('workspace aliases cannot reveal a credential file or leave the selected folder', async t=>{
  const root=directory(t), work=path.join(root,'workspace');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work,'.env'),'example');
  fs.symlinkSync('.env',path.join(work,'readme'));
  fs.symlinkSync(root,path.join(work,'outside'));
  await assert.rejects(safePath(work,'readme'),/凭据/);
  await assert.rejects(safePath(work,'outside'),/工作目录/);
});

test('public-web resolution rejects local, mixed and special networks and returns a validated address',async()=>{
  for(const address of ['127.0.0.1','100.64.0.1','169.254.1.1','192.168.1.2','10.0.0.1','::1','fc00::1','::ffff:7f00:1','2002:7f00::']) {
    assert.equal(routable(address),false);
  }
  const mixed=async()=>[{address:'1.1.1.1',family:4},{address:'127.0.0.1',family:4}];
  await assert.rejects(resolvePublic('https://outside.example',mixed));
  await assert.rejects(resolvePublic('https://[::1]'));
  await assert.rejects(resolvePublic('http://outside.example',mixed));
  await assert.rejects(resolvePublic('https://outside.example:8080',mixed));
  const address={address:'1.1.1.1',family:4};
  assert.deepEqual((await resolvePublic('https://outside.example',async()=>[address])).address,address);
});

test('reading the current WeChat window needs approval on the Mac', async()=>{
  let seen, executions=0;
  const mac=new MacTools({approve:async proposal=>{seen=proposal;return false;},invoke:()=>{executions++;}});
  await assert.rejects(mac.execute('mac_wechat_files',{day:'今天'}), error=>error.code==='USER_CANCELLED');
  assert.equal(seen.localOnly,true);
  assert.equal(executions,0);
});
