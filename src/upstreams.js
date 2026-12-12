import {randomBytes,randomUUID} from 'node:crypto';
import express from 'express';
import {hash} from './shared.js';
export function initUpstreams(db){
  db.exec(`CREATE TABLE IF NOT EXISTS dot_profiles(id TEXT PRIMARY KEY,label TEXT NOT NULL,digest TEXT UNIQUE,hint TEXT,created INTEGER,authorized INTEGER,revoked INTEGER);
    CREATE TABLE IF NOT EXISTS dot_routes(sub TEXT PRIMARY KEY,profile TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dot_current(slot INTEGER PRIMARY KEY,profile TEXT NOT NULL);
    INSERT OR IGNORE INTO dot_current VALUES(1,'legacy');
    CREATE TABLE IF NOT EXISTS dot_times(task TEXT PRIMARY KEY,profile TEXT,created INTEGER,delivered INTEGER,claimed INTEGER,progress INTEGER,done INTEGER);`);
}
export const selected=db=>db.prepare('SELECT profile FROM dot_current WHERE slot=1').get()?.profile??'legacy';
export const activeDot=(db,user)=>selected(db)===(user.profile||'legacy');
export function profileValid(db,id){return !id||id==='legacy'||!!db.prepare('SELECT 1 FROM dot_profiles WHERE id=? AND revoked IS NULL').get(id)}
export function findProfile(db,pass){return /^mcp_[a-zA-Z0-9_-]{43}$/.test(pass)?db.prepare('SELECT id FROM dot_profiles WHERE digest=? AND revoked IS NULL').get(hash(pass))?.id:null}
export function dotAdmin(app,env,requireAdmin){
  const {db,cfg}=env,owner=cfg.auth.subject;
  const profiles=()=>[{id:'legacy',label:'原有 Dot · 初始授权码'},...db.prepare('SELECT id,label,hint,created,authorized,revoked FROM dot_profiles ORDER BY created DESC').all()];
  const routes=()=>db.prepare(`SELECT coalesce(r.profile,'legacy') AS profile,s.expires FROM subscriptions s LEFT JOIN dot_routes r ON r.sub=s.id WHERE s.owner=? AND s.expires>?`).all(owner,Date.now());
  app.use('/admin/dots',requireAdmin);
  app.get('/admin/dots',(_,res)=>{
    const subs=routes();res.json({url:cfg.auth.resource,active:selected(db),profiles:profiles().map(p=>({...p,subscriptions:subs.filter(s=>s.profile===p.id).map(s=>s.expires)}))});
  });
  app.post('/admin/dots',express.json({limit:'1kb'}),(req,res)=>{
    const label=typeof req.body?.label==='string'?req.body.label.trim():'';
    if(!label||label.length>60||profiles().some(p=>p.label===label))return res.status(400).json({error:'请使用不同的名称（1–60 字）。'});
    const id=randomUUID(),key='mcp_'+randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO dot_profiles(id,label,digest,hint,created) VALUES(?,?,?,?,?)').run(id,label,hash(key),'mcp_…'+key.slice(-5),Date.now());
    res.status(201).json({id,key});
  });
  app.post('/admin/dots/:id/activate',(req,res)=>{
    const id=req.params.id,now=Date.now();
    if(!profileValid(db,id)||!routes().some(s=>s.profile===id))return res.status(409).json({error:'请先在目标 Dot 中完成授权并订阅 work.ready。'});
    if(db.prepare("SELECT 1 FROM jobs WHERE owner=? AND status='running' AND expires>? LIMIT 1").get(owner,now))return res.status(409).json({error:'还有执行中的任务，请等任务结束后切换。'});
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('UPDATE dot_current SET profile=? WHERE slot=1').run(id);
      db.prepare('DELETE FROM outbox WHERE sub IN (SELECT id FROM subscriptions WHERE owner=?)').run(owner);
      for(const job of db.prepare("SELECT id FROM jobs WHERE owner=? AND status='ready' AND expires>?").all(owner,now)){
        db.prepare('UPDATE dot_times SET profile=?,delivered=NULL WHERE task=?').run(id,job.id);
        env.jobs.hooks.enqueue(owner,job.id);
      }
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    res.sendStatus(204);
  });
  app.delete('/admin/dots/:id',(req,res)=>{
    const id=req.params.id;
    if(id==='legacy'||selected(db)===id)return res.status(409).json({error:'请先切换到其他已就绪的 Dot。'});
    if(!db.prepare('UPDATE dot_profiles SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(),id).changes)return res.sendStatus(404);
    db.prepare('DELETE FROM outbox WHERE sub IN (SELECT sub FROM dot_routes WHERE profile=?)').run(id);
    db.prepare('DELETE FROM subscriptions WHERE id IN (SELECT sub FROM dot_routes WHERE profile=?)').run(id);
    db.prepare("DELETE FROM oauth WHERE kind IN ('code','access','refresh') AND json_extract(payload,'$.profile')=?").run(id);
    res.sendStatus(204);
  });
}
