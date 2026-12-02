const ORB={width:144,height:164};
const POPUP={width:376,height:400};
function validPoint(p){return p&&Number.isFinite(p.x)&&Number.isFinite(p.y)&&Math.abs(p.x)<1e6&&Math.abs(p.y)<1e6;}
function nearestArea(point,displays){
  if(!Array.isArray(displays)||!displays.length)throw new Error('没有可用显示器。');
  const distance=a=>{const dx=Math.max(a.x-point.x,0,point.x-(a.x+a.width));const dy=Math.max(a.y-point.y,0,point.y-(a.y+a.height));return dx*dx+dy*dy;};
  return displays.map(d=>d.workArea).reduce((best,a)=>distance(a)<distance(best)?a:best);
}
function fit(point,displays,size=ORB){
  const first=displays[0]?.workArea;
  if(!first)throw new Error('没有可用显示器。');
  const p=validPoint(point)?point:{x:first.x+first.width-size.width-24,y:first.y+first.height-size.height-28};
  const area=nearestArea(p,displays),width=Math.min(size.width,Math.max(1,area.width-16)),height=Math.min(size.height,Math.max(1,area.height-16));
  return {x:Math.round(Math.min(area.x+area.width-width-8,Math.max(area.x+8,p.x))),y:Math.round(Math.min(area.y+area.height-height-8,Math.max(area.y+8,p.y))),width,height};
}
function popupBounds(orb,displays){const area=nearestArea(orb,displays);let x=orb.x-POPUP.width-12;if(x<area.x+8)x=orb.x+orb.width+12;return fit({x,y:orb.y+orb.height-POPUP.height},[{workArea:area}],POPUP);}
const clean=(v,max)=>typeof v==='string'?v.replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g,'[密钥已隐藏]').slice(0,max):'';
function projection(value={}){value=value&&typeof value==='object'?value:{};return {
  ready:value.ready===true,online:value.online===true,busy:value.busy===true,speaking:value.speaking===true,awake:value.awake===true,
  wakeEnabled:value.wakeEnabled===true,autoWake:value.autoWake===true,voiceEnabled:value.voiceEnabled===true,
  phase:['idle','thinking','working','listening','speaking','error'].includes(value.phase)?value.phase:'idle',
  mic:['checking','missing','permission','off','wake','listening'].includes(value.mic)?value.mic:'checking',
  voiceState:['off','arming','armed','connecting','live','ending','ended','error'].includes(value.voiceState)?value.voiceState:'off',
  voiceTitle:clean(value.voiceTitle,64),voiceHint:clean(value.voiceHint,220),
  voiceAction:clean(value.voiceAction,24),wakeAction:clean(value.wakeAction,24),
  queue:Number.isInteger(value.queue)?Math.max(0,Math.min(100,value.queue)):0,
  level:typeof value.level==='number'&&Number.isFinite(value.level)?Math.max(0,Math.min(1,value.level)):0,
  turnId:clean(value.turnId,80),status:clean(value.status,160),reply:clean(value.reply,1800)+(typeof value.reply==='string'&&value.reply.length>1800?'\n…完整内容请打开详细界面。':''),transcript:clean(value.transcript,240),notice:clean(value.notice,300)
};}
module.exports={ORB,POPUP,validPoint,fit,popupBounds,projection};
