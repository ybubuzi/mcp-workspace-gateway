import express from 'express';
import { z } from 'zod';
import { events } from './events.js';
import { projectId, result } from './shared.js';
import {activeChannel} from './active-channel.js';

const day = 86400000;
const taskId = z.string().uuid();
export function relay({ db, app, cfg, online, matches, call, pluginAccess }) {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT,device TEXT,project TEXT,revision TEXT,status TEXT,claimant TEXT,expires INTEGER);
    CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner,status)`);
  const hooks = events(db,cfg.eventKey);
  const active = new Set();
  const channel=activeChannel({db,app,cfg,exchange,enqueue:hooks.enqueue});
  const find = (id, owner) => db.prepare('SELECT * FROM jobs WHERE id=? AND owner=? AND expires>?').get(id,owner,Date.now());
  setInterval(() => {
    db.prepare('DELETE FROM jobs WHERE expires<=?').run(Date.now());
    db.exec('DELETE FROM task_sessions WHERE task NOT IN (SELECT id FROM jobs); DELETE FROM active_receipts WHERE task NOT IN (SELECT id FROM jobs); DELETE FROM active_owner WHERE run NOT IN (SELECT run FROM active_pilot)');
  },60000).unref();
  app.post('/dispatch/:device', (req,res,next) => {
    const d = cfg.devices.find(d => d.device === req.params.device)??pluginAccess?.device(req.params.device,req.headers.authorization);
    if (!d || (!d.keyId&&!matches(req.headers.authorization ?? '',`Bearer ${d.token}`))) return res.sendStatus(401);
    req.entry=d; next();
  }, express.json({limit:'2kb'}), (req,res) => {
    const parsed = z.strictObject({taskId,project:projectId,sessionId:z.string().regex(/^[a-f0-9]{64}$/).optional()}).safeParse(req.body);
    if (!parsed.success) return res.sendStatus(400);
    const {device,owner}=req.entry;
    const {taskId:id,project}=parsed.data;
    const key=pluginAccess?.verify(req.get('x-bridge-key'),device,project,req.headers.authorization);
    if(pluginAccess&&!key)return res.status(403).json({error:'请提供与设备及项目匹配的有效插件 Key'});
    const target=online.get(device)?.projects.find(p=>p.project===project);
    if (!target) return res.status(409).json({error:'设备未上线或未授权该项目'});
    if(key&&target.writable)return res.status(403).json({error:'仅允许只读项目'});
    const old=find(id,owner);
    if (old) return res.json({taskId:id,status:old.status});
    if (db.prepare('SELECT count(*) n FROM jobs WHERE owner=?').get(owner).n>=1000) return res.sendStatus(429);
    db.prepare(`INSERT INTO jobs VALUES(?,?,?,?,?,'ready',NULL,?)`).run(id,owner,device,project,target.revision,Date.now()+day);
    if(parsed.data.sessionId)db.prepare('INSERT INTO task_sessions VALUES(?,?)').run(id,parsed.data.sessionId);
    if(key)pluginAccess.used(key);
    const direct=channel.notify(find(id,owner));
    res.json({taskId:id,status:'ready',delivery:direct?'active':'event',subscriptions:direct?0:hooks.enqueue(owner,id)});
  });
  function task(user,key,id) {
    const j=find(id,user.sub);
    if (!j || j.status!=='running' || j.claimant!==key) throw Error('请在领取该任务的对话中操作');
    return {device:j.device,project:j.project,revision:j.revision,binding:id};
  }
  async function exchange(user,allowed,name,args,extra){
    const claim=name==='claim_task',done=name==='complete_task';
    const session=extra._meta?.['openai/session'];
    if(typeof session!=='string'||!session.trim()||session.length>512)throw Error('缺少 openai/session');
    const key=cfg.sessionKey(user,session),id=args.taskId,j=find(id,user.sub);
    if(!j||active.has(id)||(j.claimant&&j.claimant!==key))throw Error('任务不可用');
    if(j.status==='done'&&done)return result({delivered:true});
    if(j.status==='done'||(!claim&&j.status!=='running'))throw Error('任务状态不允许');
    const link=allowed(j.device);
    if(!link?.projects.some(p=>p.project===j.project&&p.revision===j.revision))throw Error('任务设备离线或项目版本变化');
    if(claim)channel.reserve(j,key);
    active.add(id);
    // Reserve before the asynchronous device exchange, so another callback cannot claim it.
    if(claim)db.prepare("UPDATE jobs SET status='running',claimant=? WHERE id=?").run(key,id);
    try{
      const data=await call(link,'task_exchange',{...args,project:j.project,action:name});
      db.prepare('UPDATE jobs SET status=?,claimant=? WHERE id=?').run(done?'done':'running',key,id);
      if(claim)db.prepare('DELETE FROM outbox WHERE task=?').run(id);
      return result({...data,...(claim?channel.metadata(find(id,user.sub)):{})});
    }catch(e){
      if(claim&&j.status==='ready')db.prepare('UPDATE jobs SET status=?,claimant=? WHERE id=?').run(j.status,j.claimant,id);
      throw e;
    }finally{active.delete(id)}
  }
  function attach(server,user,allowed) {
    hooks.attach(server.server,user);
    hooks.probe.tools(server,user);
    channel.attach(server,user,allowed);
    for(const [name,internal,input,description] of [
      ['call_local_tool','local_tool_request',{requestId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),name:z.string().min(1).max(128),args:z.record(z.string(),z.unknown())},'调用领取结果中 localTools 列出的真实客户端工具。由请求方本地 Agent 执行并遵守其权限审批，不是 Dot 云端 exec。requestId 标识一次操作；重试必须复用同一值和参数。返回 callId 后用 get_local_tool_result 取得结果；不能假定已执行。'],
      ['get_local_tool_result','local_tool_result',{callId:z.string().regex(/^call_[a-f0-9]{32}$/)},'取得本地 Agent 工具实际结果，最多等待40秒。completed 才表示收到结果（其中可能是权限拒绝或工具错误）；queued/issued 表示仍在等待，不要重新提交原操作。']
    ])server.registerTool(name,{description,inputSchema:z.strictObject({taskId,...input}),annotations:{readOnlyHint:name==='get_local_tool_result',destructiveHint:name==='call_local_tool',openWorldHint:name==='call_local_tool'}}, async(args,extra)=>{
      const session=extra._meta?.['openai/session'];if(typeof session!=='string'||!session.trim()||session.length>512)throw Error('缺少 openai/session');
      const b=task(user,cfg.sessionKey(user,session),args.taskId),link=allowed(b.device);
      if(!link?.projects.some(p=>p.project===b.project&&p.revision===b.revision))throw Error('设备或任务版本不可用');
      return result(await call(link,internal,{...args,project:b.project,revision:b.revision},{timeout:internal==='local_tool_result'?45000:15000}));
    });
    server.registerTool('get_pending_tasks',{description:'列出本人尚未领取的在线任务编号。',inputSchema:{},annotations:{readOnlyHint:true,openWorldHint:false}},()=>result(db.prepare(`SELECT id AS taskId,device,project,revision FROM jobs WHERE owner=? AND status='ready' AND expires>?`).all(user.sub,Date.now()).filter(j=>allowed(j.device)?.projects.some(p=>p.revision===j.revision)).slice(0,30).map(({revision,...rest})=>({...rest,...channel.metadata(find(rest.taskId,user.sub))}))));
    for (const [name,desc] of Object.entries({claim_task:'领取指定任务，后续文件工具必须传入相同 taskId。',report_progress:'汇报公开的执行步骤和可核验结论，不传内部推理。',complete_task:'提交最终答复，等设备确认保存。'})) {
      const claim=name==='claim_task', done=name==='complete_task';
      server.registerTool(name,{description:desc,inputSchema:z.strictObject(claim?{taskId}:{taskId,text:z.string().min(1).max(done?24000:1000)}),annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},async (args,extra)=>{
        return exchange(user,allowed,name,args,extra);
      });
    }
  }
  return {attach,task,active,probe:hooks.probe,channel};
}
