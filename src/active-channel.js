import {randomUUID} from 'node:crypto';
import express from 'express';
import {z} from 'zod';
import {hash,result} from './shared.js';
export function activeChannel({db,app,cfg,exchange,enqueue}){
  db.exec(`CREATE TABLE IF NOT EXISTS task_sessions(task TEXT PRIMARY KEY,session TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS active_pilot(owner TEXT PRIMARY KEY,run TEXT,device TEXT,project TEXT,session TEXT,expires INTEGER,maxTurns INTEGER);
    CREATE TABLE IF NOT EXISTS active_owner(run TEXT PRIMARY KEY,claimant TEXT);
    CREATE TABLE IF NOT EXISTS active_receipts(task TEXT PRIMARY KEY,run TEXT,claimant TEXT,digest TEXT,status TEXT,nextTask TEXT,created INTEGER,ended INTEGER);
    UPDATE active_receipts SET status='interrupted',ended=unixepoch()*1000 WHERE status='waiting';`);
  if(!db.prepare('PRAGMA table_info(active_pilot)').all().some(c=>c.name==='waitMs'))db.exec('ALTER TABLE active_pilot ADD COLUMN waitMs INTEGER NOT NULL DEFAULT 60000');
  const waitDuration=p=>Math.min(60000,Math.max(15000,p.waitMs??60000));
  const waiters=new Map(),inflight=new Map();
  const pilot=j=>{
    if(!j)return null;
    const sid=db.prepare('SELECT session FROM task_sessions WHERE task=?').get(j.id)?.session;
    return sid?db.prepare('SELECT * FROM active_pilot WHERE owner=? AND device=? AND project=? AND session=? AND expires>?').get(j.owner,j.device,j.project,sid,Date.now()):null;
  };
  function metadata(j){const p=pilot(j);return p?{sessionId:p.session,activeChannel:{enabled:true,waitMs:waitDuration(p),maxTurns:p.maxTurns,run:p.run,instruction:'仅在领取本会话任务的同一执行线程中执行；使用 complete_and_wait 交付回答并按 waitMs 等待下一条，默认60秒、最多60秒。收到 next.task 后直接处理，不再次查询待办；idle/limit/cancelled 时结束，不循环空等。'}}:{}}
  function reserve(j,key){
    const p=pilot(j);if(!p)return;
    db.prepare('INSERT OR IGNORE INTO active_owner VALUES(?,?)').run(p.run,key);
    if(db.prepare('SELECT claimant FROM active_owner WHERE run=?').get(p.run)?.claimant!==key)throw Error('该试运行会话已绑定另一执行线程，请复用原子代理或在管理台停用后重新开启。');
  }
  function notify(j){const p=pilot(j),w=p&&waiters.get(p.run);if(!w||w.closed||w.revision!==j.revision)return false;w.wake();return true}
  const getJob=id=>db.prepare('SELECT * FROM jobs WHERE id=? AND expires>?').get(id,Date.now());
  function attach(server,user,allowed){
    server.registerTool('complete_and_wait',{description:'仅对管理员开启的单会话试运行使用。先向本机交付当前回答，再按管理员配置等待15至60秒（默认60秒）领取同一会话下一任务。返回 next 后直接处理；idle/limit/cancelled 时结束，不循环空等。最多3轮，不处理其他会话。',inputSchema:z.strictObject({taskId:z.string().uuid(),text:z.string().min(1).max(24000)}),annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},async(args,extra)=>{
      const raw=extra._meta?.['openai/session'];if(typeof raw!=='string'||!raw.trim()||raw.length>512)throw Error('缺少 openai/session');
      const key=cfg.sessionKey(user,raw),j=getJob(args.taskId),p=pilot(j);
      if(!j||j.owner!==user.sub||j.claimant!==key)throw Error('请在领取任务的线程中交付。');
      const saved=db.prepare('SELECT * FROM active_receipts WHERE task=?').get(j.id),digest=hash(args.text);
      if(saved){
        if(saved.claimant!==key||saved.digest!==digest)throw Error('同一任务的交付内容或执行线程不一致');
        if(inflight.has(j.id))return inflight.get(j.id);
        return result({delivered:j.status==='done',status:saved.status,nextTaskId:saved.nextTask,instruction:saved.nextTask?'先用 claim_task 重新取得 nextTaskId；不要重复交付。':'本次调用已结束，不重新等待。'});
      }
      if(!p)throw Error('此会话未开启活跃试运行；请改用 complete_task 正常交付。');
      reserve(j,key);
      db.prepare("INSERT INTO active_receipts(task,run,claimant,digest,status,created) VALUES(?,?,?,?,'delivering',?)").run(j.id,p.run,key,digest,Date.now());
      const run=async()=>{
        try{await exchange(user,allowed,'complete_task',args,extra)}catch(e){db.prepare('DELETE FROM active_receipts WHERE task=?').run(j.id);throw e}
        const end=Date.now()+waitDuration(p),used=db.prepare('SELECT count(*) n FROM active_receipts WHERE run=?').get(p.run).n;
        let status='idle',nextTask=null;
        const valid=()=>pilot(j)?.run===p.run;
        if(used>=p.maxTurns)status='limit';
        else if(!valid()||extra.signal?.aborted)status='cancelled';
        else{
          if(waiters.has(p.run))throw Error('已有等待者');
          let wake;
          const w={closed:false,revision:j.revision,wake:()=>wake?.()};waiters.set(p.run,w);
          db.prepare("UPDATE active_receipts SET status='waiting' WHERE task=?").run(j.id);
          try{
            while(Date.now()<end&&valid()&&!extra.signal?.aborted){
              const next=db.prepare(`SELECT j.* FROM jobs j JOIN task_sessions t ON t.task=j.id WHERE j.owner=? AND j.device=? AND j.project=? AND j.revision=? AND t.session=? AND j.status='ready' AND j.expires>? ORDER BY j.rowid LIMIT 1`).get(j.owner,j.device,j.project,j.revision,p.session,Date.now());
              if(next){
                try{
                  const data=await exchange(user,allowed,'claim_task',{taskId:next.id},extra);
                  nextTask=next.id;status='next';
                  db.prepare('DELETE FROM outbox WHERE task=?').run(next.id);
                  db.prepare('UPDATE active_receipts SET status=?,nextTask=?,ended=? WHERE task=?').run(status,nextTask,Date.now(),j.id);
                  return result({delivered:true,status,next:{task:JSON.parse(data.content[0].text),...metadata(getJob(nextTask))}});
                }catch(e){
                  // A device failure must not strand a ready task with its wake event suppressed.
                  const pending=getJob(next.id);if(pending?.status==='ready')enqueue(j.owner,next.id);
                  status='unavailable';break;
                }
              }
              await new Promise(resolve=>{
                const done=()=>{clearTimeout(timer);extra.signal?.removeEventListener('abort',done);wake=null;resolve()};
                const timer=setTimeout(done,Math.min(250,Math.max(1,end-Date.now())));wake=done;extra.signal?.addEventListener('abort',done,{once:true});
              });
            }
            if(!valid()||extra.signal?.aborted)status='cancelled';
          }finally{
            w.closed=true;waiters.delete(p.run);
            // Anything arriving at the timeout boundary retains the cold-event fallback.
            for(const row of db.prepare(`SELECT j.id FROM jobs j JOIN task_sessions t ON t.task=j.id WHERE j.owner=? AND j.device=? AND j.project=? AND t.session=? AND j.status='ready' AND j.expires>?`).all(j.owner,j.device,j.project,p.session,Date.now()))enqueue(j.owner,row.id);
          }
        }
        db.prepare('UPDATE active_receipts SET status=?,ended=? WHERE task=?').run(status,Date.now(),j.id);
        return result({delivered:true,status,instruction:'结束本轮。不要继续等待或自行创建消息；新消息将走正常唤醒。'});
      };
      const promise=run().finally(()=>inflight.delete(j.id));inflight.set(j.id,promise);return promise;
    });
  }
  function admin(guard){
    const owner=cfg.auth.subject;
    app.use('/admin/active-channel',guard);
    app.get('/admin/active-channel',(_,res)=>{
      const p=db.prepare('SELECT * FROM active_pilot WHERE owner=?').get(owner);
      const sessions=db.prepare('SELECT t.session,j.device,j.project,j.id AS taskId,max(j.rowid) latest FROM task_sessions t JOIN jobs j ON j.id=t.task WHERE j.owner=? AND j.expires>? GROUP BY t.session,j.device,j.project ORDER BY latest DESC LIMIT 20').all(owner,Date.now());
      const receipts=p?db.prepare('SELECT task,status,nextTask,created,ended FROM active_receipts WHERE run=? ORDER BY created').all(p.run):[];
      res.json({pilot:p?{...p,enabled:p.expires>Date.now(),waiting:waiters.has(p.run)}:null,sessions,receipts});
    });
    app.post('/admin/active-channel',express.json({limit:'1kb'}),(req,res)=>{
      const parsed=z.strictObject({taskId:z.string().uuid(),waitSeconds:z.union([z.literal(15),z.literal(30),z.literal(60)]).default(60)}).safeParse(req.body);if(!parsed.success)return res.sendStatus(400);
      const j=getJob(parsed.data.taskId),sid=j&&db.prepare('SELECT session FROM task_sessions WHERE task=?').get(j.id)?.session;
      if(!j||j.owner!==owner||!sid)return res.status(409).json({error:'先从具有稳定 Magpie 会话 ID 的客户端发送一条普通消息。'});
      const old=db.prepare('SELECT * FROM active_pilot WHERE owner=?').get(owner);
      if(old&&waiters.has(old.run)||db.prepare("SELECT 1 FROM jobs WHERE owner=? AND device=? AND project=? AND status='running' AND expires>?").get(owner,j.device,j.project,Date.now()))return res.status(409).json({error:'请等待当前任务和活跃等待结束再开启。'});
      db.prepare('INSERT OR REPLACE INTO active_pilot(owner,run,device,project,session,expires,maxTurns,waitMs) VALUES(?,?,?,?,?,?,?,?)').run(owner,randomUUID(),j.device,j.project,sid,Date.now()+20*60000,3,parsed.data.waitSeconds*1000);res.sendStatus(204);
    });
    app.delete('/admin/active-channel',(_,res)=>{const p=db.prepare('SELECT run FROM active_pilot WHERE owner=?').get(owner);db.prepare('UPDATE active_pilot SET expires=0 WHERE owner=?').run(owner);if(p)waiters.get(p.run)?.wake();res.sendStatus(204)});
  }
  return {metadata,reserve,notify,attach,admin};
}
