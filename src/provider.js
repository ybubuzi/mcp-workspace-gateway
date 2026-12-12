// Optional local OpenAI Chat Completions adapter. One explicit model per registered project.
import express from 'express';
import fs from 'node:fs';
import { randomUUID,timingSafeEqual } from 'node:crypto';
import { submit } from './local-tasks.js';
import { hash, secret } from './shared.js';
const cfg=JSON.parse(fs.readFileSync(process.argv[2]??'.local/cloud-device.json','utf8').replace(/^\uFEFF/,''));
const token=secret.parse(fs.readFileSync('.local/provider.key','utf8').trim());
const models=new Map();
for(const p of cfg.projects) for(const preference of ['auto','astra-6.3']) models.set(`dot-${p.project}-${preference}`,{project:p.project,preference});
const app=express();
app.disable('x-powered-by');
app.use((req,res,next)=>{
  if (!['localhost','127.0.0.1'].includes(req.hostname)||req.headers.origin||!timingSafeEqual(Buffer.from(hash(req.headers.authorization??'')),Buffer.from(hash('Bearer '+token)))) return res.sendStatus(401);
  next();
});
app.get('/v1/models',(_,res)=>res.json({object:'list',data:[...models.keys()].map(id=>({id,object:'model',owned_by:'workspace'}))}));
let active=0;
app.post('/v1/chat/completions',express.json({limit:'2mb'}),async(req,res)=>{
  const {model,messages,stream}=req.body??{};
  const target=models.get(model), turn=Array.isArray(messages)?messages.at(-1):null;
  const error=(status,message)=>res.status(status).json({error:{message,type:'workspace'}});
  if (!target||turn?.role!=='user') return error(400,'请选择一个项目模型并发送用户消息');
  const text=Array.isArray(turn.content)?turn.content.filter(c=>c?.type==='text').map(c=>c.text).join('\n'):turn.content;
  if (typeof text!=='string'||!text.trim().startsWith('/dot ')) return error(400,'只有以 /dot 加空格开头的请求会派单。');
  if (active>=4) return error(429,'本机已有四个在途任务');
  active++;
  let timer,ended=false;
  function release(){if(!ended){ended=true;active--;clearInterval(timer);}}
  res.once('close',release);
  const id='chatcmpl-'+randomUUID(),created=Math.floor(Date.now()/1000);
  function show(content,finish=false){
    const meta={id,model,created};
    if(stream){
      const delta=finish?{}:{content};
      res.write('data: '+JSON.stringify({...meta,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:finish?'stop':null}]})+'\n\n');
      if(finish)res.end('data: [DONE]\n\n');
    }else if(finish)res.json({...meta,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}]});
    if(finish)release();
  }
  try {
    const {taskId,subscriptions}=await submit(cfg,target.project,text.trim().slice(5),req.headers['x-session-id']??id,target.preference);
    if(ended)return;
    if(stream){res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache'});show(`已派单 ${taskId}，项目 ${target.project}。${subscriptions?'':'还没有订阅，请在 Dot 领取待办。'}\n`);}
    const base=`.local/tasks/${taskId}`;
    let count=0,ticks=0;
    timer=setInterval(()=>{
      try{
        if(stream&&fs.existsSync(base+'.jsonl')){
          const lines=fs.readFileSync(base+'.jsonl','utf8').split('\n').slice(0,-1);
          for(;count<lines.length;count++)show('进度：'+JSON.parse(lines[count]).text+'\n');
        }
        if(fs.existsSync(base+'.result')||++ticks>=300){
          const answer=fs.existsSync(base+'.result')?fs.readFileSync(base+'.result','utf8'):`暂未收到结果。任务 ${taskId} 的最终回复将保存在 ${base}.result。`;
          if(stream)show(answer);
          show(answer,true);
        }else if(stream&&ticks%10===0)res.write(': waiting\n\n');
      }catch{release();res.end();}
    },1000);
  }catch{release();if(!res.headersSent)error(502,'派单失败，请检查设备进程和网络');}
});
app.listen(18788,'127.0.0.1',()=>console.log('本机 Magpie 接入地址 http://127.0.0.1:18788/v1'));
