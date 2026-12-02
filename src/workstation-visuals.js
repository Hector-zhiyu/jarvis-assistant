'use strict';

const WorkstationVisuals = (() => {
  const tau = Math.PI * 2;
  const ns = 'http://www.w3.org/2000/svg';
  const orbital = document.querySelector('#orbit-drawing');
  const face = makeCanvas('#core-canvas');
  const projection = makeCanvas('#projection-canvas');
  const waveform = makeCanvas('#voice-wave');
  const levels = [];
  const maxSamples = 160;
  const referenceLayout = matchMedia('(min-width: 951px)');
  const cyan = '59,242,255';
  const mint = '99,255,200';
  const amber = '255,176,76';
  let hovered, activation;

  for (const button of document.querySelectorAll('.orbit-button, .core-talk')) {
    button.addEventListener('pointerenter', () => { hovered = button; });
    button.addEventListener('pointerleave', () => { if (hovered === button) hovered = null; });
    button.addEventListener('click', () => { activation = { button, at: performance.now() }; });
  }

  function makeCanvas(selector) {
    const canvas = document.querySelector(selector);
    return {canvas,ctx:canvas.getContext('2d')};
  }

  function reset(surface) {
    const {canvas, ctx} = surface;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const pw = Math.round(width*dpr), ph = Math.round(height*dpr);
    if (!pw || !ph) return null;
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return [width,height];
  }

  function node(tag, attributes, parent=orbital) {
    const el = document.createElementNS(ns, tag);
    for (const [key,value] of Object.entries(attributes)) el.setAttribute(key, String(value));
    parent.append(el);
    return el;
  }

  function point(radius, angle) {
    const a = angle*Math.PI/180;
    return [260+Math.cos(a)*radius, 260+Math.sin(a)*radius];
  }

  function arc(radius, start, end) {
    const [ax,ay] = point(radius,start), [bx,by] = point(radius,end);
    return 'M'+ax+' '+ay+'A'+radius+' '+radius+' 0 '+(end-start>180?1:0)+' 1 '+bx+' '+by;
  }

  function svgCircle(r, color, opacity, weight=1, fill='none') {
    return node('circle',{cx:260,cy:260,r,fill,stroke:color,'stroke-opacity':opacity,'stroke-width':weight});
  }

  function svgArc(r, start, end, color, weight, opacity, glow=false) {
    const d=arc(r,start,end);
    if(glow) node('path',{d,stroke:color,'stroke-width':weight*3.2,'stroke-opacity':opacity*.24,fill:'none',class:'ring-glow'});
    node('path',{d,stroke:color,'stroke-width':weight,'stroke-opacity':opacity,fill:'none'});
  }

  // Outer scales stay behind the controls; the inner scale frames the live voice surface.
  svgCircle(254,'none',0,0,'url(#core-aura)');
  for (const [r,color,opacity] of [[254,'#5feaff',.32],[249,'#2ba9ba',.52],[241,'#337987',.48],[225,'#37c1c8',.28],[207,'#3dadb6',.54],[177,'#2e6a78',.32],[155,'#5aeaff',.42],[148,'#23dbe7',.62],[141,'#40838e',.61],[132,'#1feaf8',.60],[123,'#41f7ff',.40],[116,'#43f4ff',.45]]) svgCircle(r,color,opacity);
  for(let i=0;i<8;i++){
    const a=i*45;
    svgArc(250,a+19,a+30,i%2?'#ffae50':'#56efff',i%2?2.7:3,.94,true);
    svgArc(217,a+14,a+38,'#47c7db',1,.43);
    svgArc(149,a+5,a+29,'#59f8ff',i%2?1.6:3,.85,true);
    svgArc(138,a+10,a+18,i%2?'#ffac48':'#6bffff',2.4,.85,true);
    if(i%2===0)svgArc(131,a-11,a+6,'#61f6ff',4.2,.96,true);
    const [x1,y1]=point(110,a), [x2,y2]=point(154,a);
    node('path',{d:'M'+x1+' '+y1+'L'+x2+' '+y2,stroke:i%2?'#269296':'#80f4ff','stroke-width':.7,'stroke-opacity':i%2?.53:.9});
  }
  for (let i=0;i<128;i++) {
    const a=i/128*360, large=i%8===0;
    const [x1,y1]=point(121,a), [x2,y2]=point(large?128:124.3,a);
    node('path',{d:'M'+x1+' '+y1+'L'+x2+' '+y2,stroke:large?'#ecffff':'#2de2ed','stroke-width':large?1.1:.7,'stroke-opacity':large?.81:.5});
  }
  svgCircle(106,'#2de6f7',.81,1.2,'url(#core-fill)');
  svgCircle(103.5,'#4fb8c6',.64,.7);
  svgArc(105,-142,-45,'#a7ffff',2,.93,true);
  svgArc(105,24,151,'#1fe8f7',1.5,.76,true);
  svgArc(98,15,75,'#fbad53',1,.55);
  for(const a of [0,90,180,270]){
    const [x,y]=point(131,a);
    node('circle',{cx:x,cy:y,r:2.7,fill:'#c8ffff',stroke:'#64f7ff','stroke-width':.8,class:'orbital-spark'});
  }

  function strokePath(ctx, points, color, width, glow=0) {
    ctx.beginPath();
    for(let i=0;i<points.length;i++) {
      const [x,y]=points[i];
      if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
    }
    ctx.strokeStyle=color;ctx.lineWidth=width;
    ctx.shadowBlur=glow;ctx.shadowColor=color;
    ctx.stroke();ctx.shadowBlur=0;
  }

  function sphere(ctx,cx,cy,r,rotate,opacity,detail,energy=0) {
    const tilt=-.23, ct=Math.cos(tilt), st=Math.sin(tilt);
    const project=(latitude,longitude)=>{
      const cl=Math.cos(latitude), a=longitude+rotate;
      const x=cl*Math.sin(a), y=Math.sin(latitude), z=cl*Math.cos(a);
      return [cx+x*r,cy-(y*ct-z*st)*r,z*ct+y*st];
    };
    const glow=ctx.createRadialGradient(cx-r*.24,cy-r*.4,r*.1,cx,cy,r*1.12);
    glow.addColorStop(0,'rgba(49,227,245,'+opacity*.19+')');
    glow.addColorStop(.7,'rgba(0,161,197,'+opacity*.12+')');
    glow.addColorStop(.91,'rgba(0,202,231,'+opacity*.35+')');
    glow.addColorStop(1,'rgba(0,164,194,0)');
    ctx.fillStyle=glow;ctx.fillRect(cx-r*1.13,cy-r*1.13,r*2.26,r*2.26);
    ctx.beginPath();ctx.arc(cx,cy,r,0,tau);ctx.strokeStyle='rgba(111,248,255,'+opacity*.82+')';ctx.lineWidth=1.05;ctx.shadowColor='#30edff';ctx.shadowBlur=13;ctx.stroke();ctx.shadowBlur=0;
    const emit=(curve, front, weight)=>{
      ctx.beginPath();
      let on=false;
      for(const [x,y,z] of curve){
        if((z>=0)===front){if(on)ctx.lineTo(x,y);else ctx.moveTo(x,y);on=true;}
        else on=false;
      }
      ctx.strokeStyle='rgba(66,224,242,'+opacity*(front?.56:.15)+')';
      ctx.lineWidth=weight;ctx.stroke();
    };
    const curves=[];
    for(let i=1;i<10;i++){
      const latitude=(i/10-.5)*Math.PI;
      curves.push(Array.from({length:65},(_,j)=>project(latitude,j/64*tau)));
    }
    for(let i=0;i<12;i++){
      const longitude=i/12*tau;
      curves.push(Array.from({length:36},(_,j)=>project((j/35-.5)*Math.PI,longitude)));
    }
    for(const curve of curves)emit(curve,false,.53);
    for(const curve of curves)emit(curve,true,.64);
    ctx.beginPath();ctx.ellipse(cx,cy,r*1.18,r*.25,-.32,0,tau);ctx.strokeStyle='rgba(75,239,255,'+opacity*.42+')';ctx.lineWidth=.8;ctx.stroke();
    const count=detail?450:166;
    for(let i=0;i<count;i++){
      const lat=Math.asin((i/Math.max(count-1,1))*2-1), lon=(i*2.399963)%tau;
      const [x,y,z]=project(lat,lon);
      if(z<.05)continue;
      const strip=Math.cos(lon*4+Math.sin(lat*7)*2)+Math.cos(lat*14+lon*3);
      if(strip<-.22 && i%12!==0)continue;
      const power=opacity*(.22+z*.62)*(.52+((i*37)%100)/182);
      ctx.fillStyle='rgba(91,241,255,'+power+')';
      const size=i%23===0?2.2:detail?1.15:.85;
      ctx.fillRect(x,y,size,size);
    }
    if(energy>.02){
      ctx.beginPath();ctx.arc(cx,cy,r*(1-energy*.12),-.35*Math.PI,1.15*Math.PI);
      ctx.strokeStyle='rgba(122,255,222,'+Math.min(.75,energy)+')';ctx.lineWidth=1.25;ctx.stroke();
    }
  }

  function renderFace(t, level) {
    const size=reset(face);if(!size)return;
    const [width,height]=size, ctx=face.ctx;
    sphere(ctx,width*.5,height*.5,Math.min(width,height)*.462,t*.15,.65,true,level);
  }

  function ringTrace(ctx, x, y, radius, angle, length, color, opacity, width, depth = 1) {
    ctx.beginPath();
    ctx.ellipse(x, y, radius, radius * depth, 0, angle, angle + length);
    ctx.strokeStyle = 'rgba(' + color + ',' + opacity * .23 + ')';
    ctx.lineWidth = width * 5;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(' + color + ',' + opacity + ')';
    ctx.lineWidth = width;
    ctx.stroke();
  }

  function renderReferenceCore(t, elapsed, mode, level, reduced) {
    const size = reset(face);
    if (!size) return;
    const ctx = face.ctx;
    ctx.scale(size[0] / 539, size[1] / 496);
    const x = 270, y = 259;
    const isConnecting = mode === 'connecting', isSpeaking = mode === 'speaking';
    const color = isSpeaking ? mint : isConnecting ? amber : cyan;
    const speed = isConnecting ? 1.26 : mode === 'armed' ? .66 : .86;
    const presence = mode === 'standby' ? .58 : .82;

    sphere(ctx, x, y, 89, t * .29, .60 + level * .19, true, level);
    const breath = (.5 + Math.sin(t * 1.8) * .5) * .22;
    const lead = t * speed - 1.8;
    const sweepLength = .93 + level * .58;
    ringTrace(ctx, x, y, 132 + level * 4, lead, sweepLength, color, presence + level * .13, 2.4);
    ringTrace(ctx, x, y, 132 + level * 4, lead + sweepLength - .095, .095, '212,255,255', .95, 2.9);
    ringTrace(ctx, x, y, 121, 1.4 - t * speed * .78, .45, cyan, .49 + breath, 1.35);
    ringTrace(ctx, x, y, 145, 2.7 + t * speed * .43, .72, isSpeaking ? mint : amber, .64 + breath, 1.4);
    ringTrace(ctx, x, y, 159, 4.4 - t * speed * .53, 1.21, color, .34 + level * .28, .82);
    for (let i = 0; i < 56; i++) {
      const lane = i % 4;
      const radius = 128 + lane * 23 + (i * 37 % 17);
      const drift = t * (.22 + lane * .035) * (lane % 2 ? 1 : -1);
      const angle = i * 2.399963 + drift;
      const pulse = .28 + (.5 + .5 * Math.sin(t * 2.7 + i * 1.8)) * .72;
      const brightness = (presence + level * .12) * pulse;
      const sx = x + Math.cos(angle) * radius, sy = y + Math.sin(angle) * radius;
      ctx.fillStyle = 'rgba(' + (i % 9 === 0 ? amber : color) + ',' + brightness + ')';
      const spark = i % 7 === 0;
      const size = spark ? 2.65 + level : 1.35;
      ctx.fillRect(sx, sy, size, size);
      if (spark) ringTrace(ctx, x, y, radius, angle - .066, .063, color, brightness * .83, .85);
    }

    const focused = document.activeElement;
    const target = hovered || (focused?.matches('.orbit-button:focus-visible, .core-talk:focus-visible') ? focused : null);
    if (target && !target.disabled) {
      const angle = Number(target.dataset.orbitIndex) * Math.PI / 4 - Math.PI / 2;
      if (Number.isFinite(angle)) {
        ringTrace(ctx, x, y, 153, angle - .29, .58, cyan, .92, 1.9);
        const pointAt = radius => [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
        strokePath(ctx, [pointAt(155), pointAt(179)], 'rgba(181,255,255,.62)', 1, 3);
      } else {
        ringTrace(ctx, x, y, 139, t * .52, tau, cyan, .38, .9);
      }
    }
    const ripple = activation ? (elapsed - activation.at) / 680 : 1;
    if (!reduced && ripple >= 0 && ripple < 1) {
      const radius = 133 + 63 * (1 - (1 - ripple) ** 3);
      const angle = Number(activation.button.dataset.orbitIndex) * Math.PI / 4 - Math.PI / 2;
      const hasDirection = Number.isFinite(angle);
      ringTrace(ctx, x, y, radius, hasDirection ? angle - .46 : 0, hasDirection ? .92 : tau,
        color, (1 - ripple) * .82, 1.3);
    }
  }

  function renderReferenceProjection(t, level, reduced) {
    const size = reset(projection);
    if (!size) return;
    const ctx = projection.ctx;
    ctx.scale(size[0] / 640, size[1] / 298);
    const x = 320, globe = 94, radius = 83, deck = 225;
    const sweep = globe - radius + ((t * 32 + 38) % (2 * radius));
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(x, globe, radius, radius * 1.06, 0, 0, tau);
    ctx.clip();
    const light = ctx.createLinearGradient(0, sweep - 18, 0, sweep + 10);
    light.addColorStop(0, 'rgba(60,222,255,0)');
    light.addColorStop(.66, 'rgba(44,215,247,.10)');
    light.addColorStop(.79, 'rgba(126,247,255,' + (reduced ? .10 : .39 + level * .12) + ')');
    light.addColorStop(1, 'rgba(45,227,255,0)');
    ctx.fillStyle = light;
    ctx.fillRect(x - radius, sweep - 18, radius * 2, 28);
    ctx.restore();
    ringTrace(ctx, x, deck, 245, -1.3 + t * .77, .51, cyan, .64 + level * .24, 1.65, .165);
    ringTrace(ctx, x, deck + 7, 208, 1.3 - t * .59, .36, amber, .62, 1.6, .147);
    for (let i = 0; i < 30; i++) {
      const progress = (t * (.16 + i % 3 * .028) + i * .618034) % 1;
      const dx = Math.sin(i * 5.112 + progress) * (19 + (1 - progress) * 88);
      const y = deck - 12 - progress * 201;
      const alpha = Math.sin(progress * Math.PI) * (.32 + i % 4 * .14);
      ctx.fillStyle = 'rgba(' + (i % 11 === 0 ? amber : cyan) + ',' + alpha + ')';
      ctx.fillRect(x + dx, y, i % 7 === 0 ? 2 : 1.1, i % 7 === 0 ? 4 : 1.6);
    }
  }

  function renderProjection(t, energy) {
    const size=reset(projection);if(!size)return;
    const [width,height]=size, ctx=projection.ctx;
    const x=width*.5,y=height*.37,r=Math.min(width*.138,height*.247);
    const base=height*.79;
    const teal=(alpha)=>'rgba(58,237,255,'+alpha+')';
    const ice=(alpha)=>'rgba(186,253,255,'+alpha+')';
    const amber=(alpha)=>'rgba(255,174,72,'+alpha+')';
    const gradient=ctx.createLinearGradient(x,base-5,x,y+r*.3);
    gradient.addColorStop(0,teal(.5));gradient.addColorStop(.43,teal(.14));gradient.addColorStop(1,teal(0));
    ctx.fillStyle=gradient;
    ctx.beginPath();ctx.moveTo(x-r*.25,base+2);ctx.lineTo(x-r*1.02,y+r*.46);ctx.lineTo(x+r*1.02,y+r*.46);ctx.lineTo(x+r*.25,base+2);ctx.closePath();ctx.fill();
    const reflection=ctx.createRadialGradient(x,base+12,2,x,base+12,width*.47);
    reflection.addColorStop(0,teal(.46));reflection.addColorStop(.36,teal(.12));reflection.addColorStop(1,teal(0));
    ctx.save();ctx.translate(x,base+12);ctx.scale(1,.35);ctx.translate(-x,-(base+12));ctx.fillStyle=reflection;
    ctx.fillRect(0,base-width*.48,width,width);ctx.restore();

    for(const [rx,ry,dy,colour,line] of [[.49,.087,19,'#07131c',4],[.47,.080,12,'#174655',3],[.45,.077,8,teal(.75),1.4],[.43,.067,3,teal(.9),1.15],[.31,.043,0,teal(.77),1.4],[.26,.035,-5,teal(.8),1.3],[.19,.029,-9,ice(.92),2],[.105,.015,-11,ice(.9),1.2]]){
      ctx.beginPath();ctx.ellipse(x,base+dy,width*rx,width*ry,0,0,tau);
      ctx.strokeStyle=colour;ctx.lineWidth=line;ctx.shadowBlur=6;ctx.shadowColor=colour;ctx.stroke();ctx.shadowBlur=0;
    }
    for (let i=0;i<70;i++){
      const a=i/70*tau, rx=width*.44, ry=width*.072;
      ctx.beginPath();ctx.moveTo(x+Math.cos(a)*rx,base+5+Math.sin(a)*ry);ctx.lineTo(x+Math.cos(a)*rx*.95,base+5+Math.sin(a)*ry*.95);
      ctx.strokeStyle=i%9===0?ice(.8):teal(.45);ctx.lineWidth=i%9===0?1.4:.6;ctx.stroke();
    }
    for (const [start,end] of [[23,53],[72,108],[127,154],[207,232],[304,332]]){
      ctx.beginPath();ctx.ellipse(x,base+3,width*.34,width*.055,0,start*Math.PI/180,end*Math.PI/180);
      ctx.shadowColor=amber(1);ctx.shadowBlur=10;ctx.strokeStyle=amber(.91);ctx.lineWidth=2.4;ctx.stroke();ctx.shadowBlur=0;
    }
    sphere(ctx,x,y,r,t*.24,.99,false,energy);
    for(const direction of [-1,1]){
      strokePath(ctx,[[x+direction*r*.85,y+r*.42],[x+direction*r*.3,base-10],[x+direction*r*.08,base-10]],teal(.72),.8,6);
      strokePath(ctx,[[x+direction*r*1.7,base+20],[x+direction*r*1.3,base-23],[x+direction*r*1.16,base-30]],teal(.36),.7);
    }
    strokePath(ctx,[[x,y+r],[x,base-7]],ice(.63),.8,9);
  }

  function recordLevel(level, channel) {
    levels.push({level: Math.max(0,Math.min(1,Number(level)||0)), channel});
    if(levels.length>maxSamples) levels.shift();
  }

  function renderWave(active) {
    const size=reset(waveform);
    if(!size)return;
    const [width,height]=size, ctx=waveform.ctx;
    const center=height*.53, left=3, right=width-3;
    strokePath(ctx,[[left,center],[right,center]],'rgba(86,220,236,.28)',.6);
    const count=Math.max(1,Math.min(maxSamples,Math.floor((right-left)/3.7)));
    const drawn=levels.slice(-count), step=(right-left)/count;
    const faded=active?1:.48;
    for(let i=0;i<drawn.length;i++){
      const {level,channel}=drawn[i];
      const x=right-(drawn.length-i-.5)*step;
      const amplitude=Math.max(.7,Math.pow(level,.56)*height*.46);
      const color=channel==='output'?'134,255,215':'31,250,255';
      const alpha=(.32+Math.pow(level,.42)*.68)*faded;
      strokePath(ctx,[[x,center-amplitude],[x,center+amplitude]],'rgba('+color+','+alpha+')',Math.max(1,step*.62),level>.04?9:0);
    }
  }

  function paint(t, {active=false,mode='standby',level=0,reduced=false}={}) {
    const seconds=reduced?0:t/1000;
    if (referenceLayout.matches) {
      renderReferenceCore(seconds, t, mode, reduced ? 0 : level, reduced);
      renderReferenceProjection(seconds, reduced ? 0 : level, reduced);
    } else {
      renderFace(seconds, reduced ? 0 : level);
      renderProjection(seconds, reduced ? 0 : level);
    }
    renderWave(active);
  }
  return {paint,recordLevel};
})();
