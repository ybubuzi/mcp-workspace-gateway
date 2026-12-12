import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { projectId, result } from './shared.js';
import {nativeTools} from '../magpie-dot-bridge/native-tools.mjs';
const native=nativeTools();

const dir='.local/tasks';
export async function submit(cfg,project,prompt,session=randomUUID(),model='auto',taskDir=dir,{key=process.env.DOT_BRIDGE_KEY,taskId=randomUUID(),sessionId}={}) {
  if (!cfg.projects.some(p=>p.project===project)||!prompt?.trim()||prompt.length>24000) throw Error('项目未配置或任务为空、过长');
  z.string().uuid().parse(taskId);
  fs.mkdirSync(taskDir,{recursive:true,mode:0o700});
  fs.writeFileSync(`${taskDir}/${taskId}.json`,JSON.stringify({project,prompt,session,model,device:cfg.device,revision:cfg.projects.find(p=>p.project===project)?.revision}),{flag:'wx',mode:0o600});
  const url=new URL(cfg.gateway);
  if (!(url.protocol==='wss:' || (url.protocol==='ws:' && url.hostname==='127.0.0.1'))) throw Error('需要安全连接');
  url.protocol=url.protocol==='wss:'?'https:':'http:';
  url.pathname=`/dispatch/${cfg.device}`;url.search='';url.hash='';
  const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',Authorization:`Bearer ${cfg.token}`,...(key?{'X-Bridge-Key':key}:{})},body:JSON.stringify({taskId,project,...(sessionId?{sessionId}:{})})});
  if (!res.ok) throw Error(`提交失败 ${res.status}，请检查设备是否在线、服务端是否启用任务中继`);
  return res.json();
}
export function attachLocal(server,cfg,projects,taskDir=dir) {
  const last=new Map();
  server.registerTool('task_exchange',{inputSchema:z.strictObject({taskId:z.string().uuid(),project:projectId,action:z.enum(['claim_task','report_progress','complete_task']),text:z.string().min(1).max(24000).optional()})},({taskId,project,action,text})=>{
    const base=`${taskDir}/${taskId}`;
    const t=JSON.parse(fs.readFileSync(base+'.json','utf8'));
    if (t.device!==cfg.device || t.project!==project || !projects.has(project)) throw Error('Unknown task');
    const done=fs.existsSync(base+'.result');
    if(action==='claim_task'&&!done){
      const {localTools,executionContext,...summary}=native.exists(taskDir,taskId)?native.catalog(taskDir,taskId):{};
      // Put routing and capability facts before large prompts/schemas so delegated workers see them first.
      return result({taskId,project,preferredModel:t.model,...summary,prompt:t.prompt,...(localTools?{executionContext,localTools}:{})});
    }
    if (!text) throw Error('Missing text');
    if (action==='complete_task') {
      if(!done&&native.exists(taskDir,taskId)&&native.outstanding(taskDir,taskId))throw Error('本地工具调用尚未回传结果，不能提前完成任务');
      if (!done) {
        const temp=base+'.'+randomUUID();
        fs.writeFileSync(temp,text,{flag:'wx',mode:0o600});
        fs.renameSync(temp,base+'.result');
      } else if (fs.readFileSync(base+'.result','utf8')!==text) throw Error('Already delivered');
      last.delete(taskId);
      if(!cfg.dynamic)console.log('任务已交付',taskId,base+'.result');
      return result({delivered:true});
    }
    if (done || text.length>1000) throw Error('Invalid progress');
    if (Date.now()-(last.get(taskId)??0)<1000) return result({throttled:true});
    last.set(taskId,Date.now());
    if (last.size>1000) last.delete(last.keys().next().value);
    if (!fs.existsSync(base+'.jsonl') || fs.statSync(base+'.jsonl').size<262144) fs.appendFileSync(base+'.jsonl',JSON.stringify({time:Date.now(),text})+'\n',{mode:0o600});
    if(!cfg.dynamic)console.log('进度',taskId,JSON.stringify(text).replace(/[\p{Cf}\u007f-\u009f]/gu,''));
    return result({received:true});
  });
}
