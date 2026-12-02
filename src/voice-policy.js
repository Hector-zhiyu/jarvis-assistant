(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.VoicePolicy=factory();})(typeof globalThis!=='undefined'?globalThis:this,()=>{
  function normalize(s){return String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');}
  function cleanSpeech(s){return String(s||'').replace(/```[\s\S]*?```/g,'代码已显示在屏幕上。').replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g,'$1').replace(/https?:\/\/\S+/g,'链接已显示在屏幕上').replace(/^\s{0,3}(?:#{1,6}\s*|[-*+]\s+|\d+[.)、]\s*)/gm,'').replace(/[|*_`>#]/g,' ').replace(/J\.?A\.?R\.?V\.?I\.?S\.?/gi,'贾维斯').replace(/\bCPU\b/gi,'处理器').replace(/\bGPU\b/gi,'图形处理器').replace(/\bAPI\b/gi,'接口').replace(/\bmacOS\b/gi,'苹果系统').replace(/\bGB\b/gi,'G B').replace(/\bMB\b/gi,'M B').replace(/\n{2,}/g,'。\n').replace(/。{2,}/g,'。').replace(/[ \t]{2,}/g,' ').trim();}
  function isEcho(heard,spoken){const h=normalize(heard),s=normalize(cleanSpeech(spoken));if(h.length<2||s.length<2)return false;if(s.includes(h)||h.includes(s))return true;if(h.length<5)return false;let matches=0,total=0;for(let i=0;i<h.length-2;i++){total++;if(s.includes(h.slice(i,i+3)))matches++;}return matches/total>=0.78;}
  function stripWake(text){return String(text).replace(/^(?:嘿|嗨|你好|hey|hi)?[，,\s]*(?:贾维斯|加维斯|佳维斯|贾维思|乔尔维斯|乔维斯|jarvis)[，,。!！\s]*/i,'').trim();}
  function conversationIntent(text){
    const spoken=normalize(stripWake(text));
    if(/^(?:关闭麦克风|关掉麦克风|别听了|turnoffthemicrophone)$/.test(spoken))return 'mic-off';
    if(/^(?:(?:好的?|那|好那)?(?:可以了|[挂掛][断斷]|[挂掛][电電][话話]|[结結]束(?:[对對]|通|[会會])[话話]|先到这里|到此为止|进入待机|再见|拜拜)(?:吧|了|谢谢)?|(?:好[了啦]?|先)?(?:挂了|就这样(?:吧|啦)?|结束好了)|handoff|hangup|endthecall|endconversation|goodbye)$/.test(spoken))return 'end-conversation';
    return null;
  }
  function hasWake(text){return stripWake(text)!==String(text).trim();}
  function intent(text){const n=normalize(stripWake(text));if(/^(停止说话|别说了|停一下|安静|停止朗读|暂停朗读|闭嘴|stoptalking)$/.test(n))return 'stop-speech';if(/^(全部停止|停止全部任务|取消全部任务)$/.test(n))return 'cancel-all';if(/^(取消|取消覆盖|取消任务|停止任务|取消当前任务|停止执行)$/.test(n))return 'cancel-task';if(/^(继续说|继续朗读|再说一遍|重新朗读)$/.test(n))return 'repeat';if(/^(休眠|睡眠|进入待机|先去忙吧)$/.test(n))return 'standby';if(/^(关闭麦克风|别听了)$/.test(n))return 'sleep';if(/^(进度怎么样|任务怎么样了|当前进度|汇报进度|任务进度)$/.test(n))return 'progress';if(/^(打开设置|显示设置)$/.test(n))return 'settings';if(/^(打开工作目录|打开文件夹)$/.test(n))return 'workspace';if(/^(显示任务|显示进度|显示任务面板)$/.test(n))return 'tasks';if(/^(查看记忆|显示记忆)$/.test(n))return 'memory';if(/^(说慢一点|慢一点|说慢点)$/.test(n))return 'slower';if(/^(说快一点|快一点|说快点)$/.test(n))return 'faster';if(/^(打开详细界面|展开控制台|打开控制台|显示主界面)$/.test(n))return 'open-detail';if(/^(收起|收起界面|收起窗口|回到桌面|返回桌面|桌面待机)$/.test(n))return 'desktop';return null;}
  class SentenceBuffer {
    constructor(){this.buffer='';this.inCode=false;}
    push(text,flush=false){this.buffer+=text;const result=[];let cut=0,inCode=false;
      for(let i=0;i<this.buffer.length;i++){
        if(this.buffer.slice(i,i+3)==='```'){inCode=!inCode;i+=2;continue;}
        if(!inCode&&/[。！？!?；\n]/.test(this.buffer[i])&&i-cut>=7){const line=cleanSpeech(this.buffer.slice(cut,i+1));if(line)result.push(line);cut=i+1;}
        else if(!inCode&&((i-cut>=150&&/[，,、\s]/.test(this.buffer[i]))||(i-cut>=220&&!/[\uD800-\uDBFF]/.test(this.buffer[i])))){const line=cleanSpeech(this.buffer.slice(cut,i+1));if(line)result.push(line);cut=i+1;}
      }
      this.buffer=this.buffer.slice(cut);if(flush&&this.buffer.trim()){const fences=(this.buffer.match(/```/g)||[]).length;const tail=fences%2?this.buffer.slice(0,this.buffer.lastIndexOf('```'))+'代码已显示在屏幕上。':this.buffer;const final=cleanSpeech(tail);if(final)result.push(final);this.buffer='';}return result;
    }
  }
  return {normalize,cleanSpeech,isEcho,stripWake,hasWake,intent,conversationIntent,SentenceBuffer};
});
