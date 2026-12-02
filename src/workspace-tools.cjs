const fs=require('node:fs/promises');
const path=require('node:path');
async function searchFiles(root,query){
  const found=[];let visited=0;const q=String(query||'').toLowerCase();if(!q)throw new Error('搜索词不能为空。');
  async function walk(directory,depth){if(depth>8||visited>=4000||found.length>=100)return;for(const item of await fs.readdir(directory,{withFileTypes:true})){if(item.name.startsWith('.')||item.name==='node_modules'||item.isSymbolicLink())continue;visited++;const full=path.join(directory,item.name),relative=path.relative(root,full);if(relative.toLowerCase().includes(q))found.push({file:relative,type:item.isDirectory()?'directory':'file'});if(visited>=4000||found.length>=100)break;if(item.isDirectory())await walk(full,depth+1);}}
  await walk(root,0);return {matches:found,visited,limited:visited>=4000||found.length>=100};
}
async function createDirectory(root,relative,safePath){
  const parts=String(relative||'').split('/').filter(Boolean);if(!parts.length||parts.some(p=>p==='..'||p==='.'||p.startsWith('.')))throw new Error('请提供工作目录内的非隐藏子目录。');let current='';
  for(const part of parts){current=current?current+'/'+part:part;const target=await safePath(root,current,true);try{await fs.mkdir(target,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;if(!(await fs.stat(target)).isDirectory())throw new Error('同名文件已存在。');}}
  return {created:true,directory:relative};
}
async function manageFile(root,{source,destination,operation},safePath,approve,trash,signal){
  if(!['copy','move','trash'].includes(operation))throw new Error('不支持的文件操作。');
  const from=await safePath(root,source,true);if(!(await fs.lstat(from)).isFile())throw new Error('只支持普通文件，不移动目录或符号链接。');
  let to;if(operation!=='trash'){to=await safePath(root,destination,true);try{await fs.lstat(to);throw new Error('目标已存在，请使用另一个名称。');}catch(e){if(e.code!=='ENOENT')throw e;}}
  if(operation!=='copy'){
    const allowed=await approve({title:operation==='trash'?'移到废纸篓':'移动或重命名文件',description:source,preview:operation==='trash'?'文件将移到 macOS 废纸篓，可在 Finder 中恢复。':`${source}\n→ ${destination}`,confirmLabel:operation==='trash'?'移到废纸篓':'确认移动'},signal);
    if(!allowed)throw Object.assign(new Error('用户取消操作，文件未修改。'),{code:'USER_CANCELLED'});
  }
  signal.throwIfAborted();await safePath(root,source,true);
  if(operation==='copy')await fs.copyFile(from,to,require('node:fs').constants.COPYFILE_EXCL);
  else if(operation==='move'){await safePath(root,destination,true);try{await fs.lstat(to);throw new Error('目标已存在，已停止。');}catch(e){if(e.code!=='ENOENT')throw e;}await fs.link(from,to);await fs.unlink(from);}
  else if(operation==='trash')await trash(from);
  else throw new Error('不支持的文件操作。');
  return {operation,source,...(destination?{destination}:{}),completed:true};
}
module.exports={searchFiles,createDirectory,manageFile};
