const api=window.companion,button=document.querySelector('#orb'),canvas=document.querySelector('#orb-canvas'),ctx=canvas.getContext('2d');
let state={phase:'idle',mic:'checking',level:0,ready:false},pressed=null,moved=false,suppressClick=0,moveFrame=null,lastPoint=null,lastFrame=0;
const motion=matchMedia('(prefers-reduced-motion: reduce)');
const caption=document.querySelector('#orb-caption');
const voiceLabels={off:'点击打开对话',arming:'正在开启唤醒',armed:'等待唤醒',connecting:'正在接通',live:'正在聆听',ending:'正在结束',ended:'通话已结束',error:'语音需要检查'};
function voiceMode(s){
  if(Object.hasOwn(voiceLabels,s.voiceState))return s.voiceState;
  if(s.mic==='wake')return 'armed';
  if(s.mic==='listening')return 'live';
  if(s.mic==='missing'||s.mic==='permission')return 'error';
  return 'off';
}
function update(s){
  state=s;
  const mode=voiceMode(s);
  const visual=visualMode(mode,s);
  const label=!s.ready?'正在启动':visual==='approval'?'等待确认':visual==='speaking'?'正在播报':
    mode!=='off'?voiceLabels[mode]:s.busy?'后台任务进行中':voiceLabels.off;
  if(document.body.dataset.voiceState!==mode)document.body.dataset.voiceState=mode;
  if(document.body.dataset.orbMode!==visual)document.body.dataset.orbMode=visual;
  if(caption.textContent!==label){
    caption.textContent=label;
    button.title=label+' · 点击打开对话 · 双击工作台 · 拖动移动 · 右键菜单';
    button.setAttribute('aria-label',label+'，点击打开 JARVIS 对话');
  }
  scheduleDraw();
}

function visualMode(mode,s) {
  if(s.needsApproval) return 'approval';
  if(mode==='arming'||mode==='connecting') return 'connecting';
  if(mode==='error'||mode==='ending') return mode;
  if(s.speaking) return 'speaking';
  if(mode==='live') return 'listening';
  if(mode==='armed') return 'armed';
  return s.busy?'working':'standby';
}
button.addEventListener('pointerdown',e=>{if(e.button!==0)return;pressed={x:e.screenX,y:e.screenY};moved=false;button.setPointerCapture(e.pointerId);api.drag('begin',pressed).catch(()=>{});});
function finishDrag(){if(!pressed)return;if(moveFrame){cancelAnimationFrame(moveFrame);moveFrame=null;if(moved&&lastPoint)api.drag('move',lastPoint).catch(()=>{});}if(moved)suppressClick=Date.now()+350;pressed=null;api.drag('end').catch(()=>{});}
button.addEventListener('pointermove',e=>{if(!pressed)return;if(!(e.buttons&1)){finishDrag();return;}const point={x:e.screenX,y:e.screenY};lastPoint=point;if(Math.hypot(point.x-pressed.x,point.y-pressed.y)>4)moved=true;if(moved){if(moveFrame)cancelAnimationFrame(moveFrame);moveFrame=requestAnimationFrame(()=>{moveFrame=null;api.drag('move',point).catch(()=>{});});}});
window.addEventListener('pointerup',finishDrag);
window.addEventListener('pointercancel',finishDrag);
window.addEventListener('blur',finishDrag);
button.addEventListener('lostpointercapture',finishDrag);
button.addEventListener('click',()=>{
  if(Date.now()<=suppressClick)return;
  activatedAt=performance.now();
  scheduleDraw();
  api.action('open-popup').catch(()=>{});
});
button.addEventListener('dblclick',()=>{if(Date.now()>suppressClick)api.action('detail').catch(()=>{});});
button.addEventListener('contextmenu',e=>{e.preventDefault();api.action('context-menu').catch(()=>{});});
const palette={
  standby:[55,218,234],armed:[67,243,255],connecting:[255,172,83],listening:[72,245,255],
  speaking:[113,255,192],working:[72,222,230],approval:[255,180,97],ending:[169,202,223],error:[255,139,126]
};
const TAU=Math.PI*2, W=144, H=137;
let energy=0,hue=palette.standby,phaseTime=0,spin=0,focusStrength=0,drawFrame=null,activatedAt=-Infinity;
function scheduleDraw() {
  if(document.hidden||state.orbVisible===false){
    if(drawFrame!==null)cancelAnimationFrame(drawFrame);
    drawFrame=null;
    lastFrame=0;
    return;
  }
  if(drawFrame===null)drawFrame=requestAnimationFrame(draw);
}

function draw(now){
  drawFrame=null;
  const reduced=motion.matches;
  if(!reduced)scheduleDraw();
  if(document.hidden||state.orbVisible===false)return;
  const mode=document.body.dataset.orbMode;
  const dpr=Math.min(devicePixelRatio||1,2);
  const focus=button.matches(':hover, :focus-visible')?1:0;
  const hasVoice=mode==='listening'||mode==='speaking';
  if(!reduced&&lastFrame&&now-lastFrame<(hasVoice||focus?31:43))return;
  const dt=lastFrame?Math.min(.07,(now-lastFrame)/1000):0;
  lastFrame=now;
  if(!reduced){
    phaseTime+=dt;
    const velocity=mode==='connecting'?1.9:hasVoice?.95:mode==='armed'?.68:.49;
    spin=(spin+dt*(velocity+focusStrength*.55))%TAU;
  }
  const t=reduced?0:phaseTime, rotation=reduced?0:spin;
  focusStrength=reduced?focus:focusStrength+(focus-focusStrength)*.22;
  if(canvas.width!==Math.round(W*dpr)||canvas.height!==Math.round(H*dpr)){
    canvas.width=Math.round(W*dpr);canvas.height=Math.round(H*dpr);
  }
  ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,W,H);ctx.translate(72,68);
  const target=palette[mode];
  hue=reduced?target:hue.map((v,i)=>v+(target[i]-v)*.28);
  const rgb=hue.map(Math.round).join(',');
  const ink=(alpha,color=rgb)=>`rgba(${color},${alpha})`;
  const peak=hasVoice&&!reduced?(state.level||0):0;
  energy=reduced?0:energy+(peak-energy)*(peak>energy?.45:.18);
  const strength=Math.min(.98,.65+energy*.24+focusStrength*.24);
  const warm='255,181,94',white='216,255,255';
  function circle(r,fill){ctx.beginPath();ctx.arc(0,0,r,0,TAU);ctx.fillStyle=fill;ctx.fill();}
  function arc(r,a,b,alpha,width=1,color=rgb){
    ctx.beginPath();ctx.arc(0,0,r,a,b);
    ctx.lineWidth=width;ctx.lineCap='round';ctx.strokeStyle=ink(alpha,color);ctx.stroke();
  }
  function trace(r,a,length,alpha,width,color=rgb){
    arc(r,a,a+length,alpha*.16,width*5,color);
    arc(r,a,a+length,alpha,width,color);
  }
  function dot(a,d,r,alpha,color=rgb){
    ctx.beginPath();ctx.arc(Math.cos(a)*d,Math.sin(a)*d,r,0,TAU);
    ctx.fillStyle=ink(alpha,color);ctx.fill();
  }
  const halo=ctx.createRadialGradient(0,0,47,0,0,67.5);
  halo.addColorStop(0,ink(.18));halo.addColorStop(.73,ink(strength*.30));halo.addColorStop(1,ink(0));
  circle(67.5,halo);
  circle(56,'#061720');
  const lightX=Math.cos(t*.75-2.2)*24, lightY=Math.sin(t*.75-2.2)*24;
  const disc=ctx.createRadialGradient(lightX,lightY,1,0,0,54);
  disc.addColorStop(0,ink(.38+energy*.15));disc.addColorStop(.63,ink(.13));disc.addColorStop(1,ink(.015));
  circle(54,disc);
  arc(55,0,TAU,.56,1.1);
  arc(63,0,TAU,.34,.8);
  arc(47,0,TAU,.28,.65);

  for(let i=0;i<48;i++){
    const angle=i*TAU/48;
    arc(50.8,angle,angle+(i%6===0?.046:.023),i%6===0?.58:.25,i%6===0?1.25:.7);
  }
  for(let i=0;i<44;i++){
    const core=i>=29;
    const angle=i*2.399963+t*(i%2?.49:-.33);
    const distance=core?21+(i*13%23):55+(i*7%11);
    const opacity=strength*(.22+.78*(.5+.5*Math.sin(t*2.5+i)));
    const color=i%11===0?warm:rgb;
    dot(angle,distance,i%7===0?1.4:.64,opacity*(core?.62:1),color);
    if(!core&&i%7===0)arc(distance,angle-.11,angle-.015,opacity*.68,.8,color);
  }

  const head=rotation-1.45;
  trace(58,head,1.03+energy*.38,strength,2.15);
  dot(head+1.03+energy*.38,58,1.7,strength,white);
  trace(53,1.15-rotation*.81,.94,strength*.8,1.35);
  trace(63,2.55-rotation*.63,.50,strength*.91,1.45,warm);
  trace(60,head+Math.PI,.51,strength*.64,.96);
  if(mode==='armed'){
    const p=t%3.8/3.8;
    arc(41+p*11,0,TAU,.44*Math.sin(Math.PI*p),1);
  } else if(hasVoice){
    arc(44+energy*5,0,TAU,.28+energy*.44,.9+energy*.65);
  }
  const ripple=(now-activatedAt)/530;
  if(!reduced&&ripple>=0&&ripple<1){
    const radius=47+19*(1-(1-ripple)**3);
    trace(radius,0,TAU,(1-ripple)*.8,1.35,white);
  }
  if(hasVoice){
    const voiceY=16;
    ctx.beginPath();
    for(let i=-6;i<=6;i++){
      const x=i*3.15;
      const h=1.8+energy*(3+6*Math.cos(i*.2))*(.68+.32*Math.cos(t*11+i*.7));
      ctx.moveTo(x,voiceY-h/2);ctx.lineTo(x,voiceY+h/2);
    }
    ctx.lineCap='round';ctx.strokeStyle=ink(.91);ctx.lineWidth=1.2;ctx.stroke();
  }
}
for(const event of ['pointerenter','pointerleave','focus','blur'])button.addEventListener(event,scheduleDraw);
document.addEventListener('visibilitychange',scheduleDraw);
window.addEventListener('resize',scheduleDraw);
motion.addEventListener('change',scheduleDraw);
api.onState(update);
api.state().then(update);
scheduleDraw();
