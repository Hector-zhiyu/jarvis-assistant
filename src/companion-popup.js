const api=window.companion,$=s=>document.querySelector(s);let state={},sending=false,lastReply='',lastTurn='';const welcome=document.querySelector('#mini-reply').innerHTML;
function notice(text){$('#mini-notice').textContent=text;$('#mini-notice').hidden=!text;}
function update(s){
  state=s;
  document.body.dataset.voiceState=s.voiceState||'off';
  const title=$('#mini-status-title');
  const hint=$('#mini-status-hint');
  if(title&&title.textContent!==s.voiceTitle)title.textContent=s.voiceTitle||'语音已关闭';
  if(hint&&hint.textContent!==s.voiceHint)hint.textContent=s.voiceHint||'点「立即通话」直接交流。';
  const status=!s.ready?'正在启动…':s.needsApproval?'等待你确认操作':s.busy
    ? (s.speaking?'正在汇报 · 后台任务继续':'正在处理任务')+(s.queue?' · 待执行 '+s.queue+' 项':'')
    : s.online?'JARVIS 已就绪':'JARVIS';
  if($('#mini-status').textContent!==status)$('#mini-status').textContent=status;
  const mic=$('#mini-mic'), micLabel=mic.querySelector('.mini-mic-label');
  const action=s.voiceAction||'立即通话';
  mic.disabled=!s.ready||s.voiceState==='ending';
  mic.classList.toggle('active',s.voiceState==='live'||s.voiceState==='connecting');
  mic.setAttribute('aria-label',action);
  mic.title=action;
  if(micLabel&&micLabel.textContent!==action)micLabel.textContent=action;
  $('#mini-wake').disabled=!s.ready||s.voiceState==='ending';
  $('#mini-wake').setAttribute('aria-pressed',String(s.autoWake===true));
  const wakeLabel=$('#mini-wake [data-label]')||$('#mini-wake span');
  const wakeAction=s.wakeAction||'开启唤醒';
  if(wakeLabel&&wakeLabel.textContent!==wakeAction)wakeLabel.textContent=wakeAction;
  $('#mini-send').disabled=!s.ready||sending;$('#mini-send').firstChild.textContent='发送 ';
  $('#mini-stop').hidden=!s.busy;$('#mini-stop-speech').hidden=!s.speaking;
  $('#mini-settings').disabled=!s.ready;
  notice(s.needsApproval?'有一项操作等待确认，请打开工作台。':s.notice||'');
  if(!s.turnId&&lastTurn){lastTurn='';lastReply='';$('#mini-reply').innerHTML=welcome;}
  if(s.turnId&&s.turnId!==lastTurn){lastTurn=s.turnId;lastReply='';$('#mini-reply').textContent='正在处理你的指令…';}
  if(s.reply&&s.reply!==lastReply){
    lastReply=s.reply;$('#mini-reply').textContent=s.reply.replace(/\*\*([^*]+)\*\*/g,'$1').replace(/\`([^\`]+)\`/g,'$1');
    const body=$('.mini-body');body.scrollTop=body.scrollHeight;
  }
  $('#mini-transcript').hidden=!s.transcript;$('#mini-transcript').textContent=s.transcript;
}
api.onState(update);api.state().then(update);api.onFocus(({focus})=>{if(focus)$('#mini-input').focus();});
async function action(name,payload){try{return await api.action(name,payload);}catch(e){notice(e.message);}}
$('#collapse').onclick=()=>action('close-popup');$('#detail').onclick=()=>action('detail');$('#mini-settings').onclick=()=>action('settings');$('#mini-mic').onclick=()=>action('toggle-mic');$('#mini-wake').onclick=()=>action('toggle-wake');$('#mini-stop').onclick=()=>action('cancel-task');$('#mini-stop-speech').onclick=()=>action('stop-speech');
$('#mini-form').onsubmit=async e=>{e.preventDefault();const text=$('#mini-input').value.trim();if(!text||sending)return;sending=true;$('#mini-send').disabled=true;notice('');try{await api.action('submit',{text});$('#mini-input').value='';}catch(error){notice(error.message);}finally{sending=false;$('#mini-send').disabled=!state.ready;}};
$('#mini-input').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('#mini-form').requestSubmit();}});document.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();action(state.speaking?'stop-speech':'close-popup');}});
