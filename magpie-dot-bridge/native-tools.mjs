import fs from 'node:fs';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const taskPattern=/^[a-f0-9-]{36}$/i,callPattern=/^call_[a-f0-9]{32}$/;
const toolPrefix='local_agent__';
export function nativeTools(io=fs){
  const base=(dir,task)=>{if(!taskPattern.test(task))throw Error('Invalid task');return join(dir,task+'.native.json')};
  const load=file=>JSON.parse(io.readFileSync(file,'utf8'));
  const save=(file,data)=>{const temp=file+'.'+randomUUID();io.writeFileSync(temp,JSON.stringify(data),{flag:'wx',mode:0o600});io.renameSync(temp,file)};
  const callFile=(dir,task,id)=>{if(!callPattern.test(id))throw Error('Invalid call');return base(dir,task)+'.'+id};
  function toolNameMap(tools,previous={}){
    const aliases={...previous};
    for(const t of tools){
      const actual=t.function.name;if(Object.values(aliases).includes(actual))continue;
      const clean=actual.replace(/[^a-zA-Z0-9_-]/g,'_');let alias=toolPrefix+clean,nonce=0;
      while(alias.length>64||Object.hasOwn(aliases,alias)||(clean!==actual&&nonce===0)){
        const suffix=hash({actual,nonce:nonce++}).slice(0,16);
        alias=toolPrefix+clean.slice(0,64-toolPrefix.length-17)+'_'+suffix;
        if(nonce>256)throw Error('工具别名冲突，未生成调用');
      }
      aliases[alias]=actual;
    }
    return aliases;
  }
  const remoteName=(s,actual)=>s.toolNameMap?Object.keys(s.toolNameMap).find(k=>s.toolNameMap[k]===actual):actual;
  function presentedTools(s){return s.tools.map(t=>({...t,function:{...t.function,name:remoteName(s,t.function.name),...(s.toolNameMap?{description:'[LOCAL AGENT TOOL — not Dot sandbox] '+(t.function.description??'')}:{})}}))}
  function validate(tools){
    const valid=tools.filter(t=>t?.type==='function'&&typeof t.function?.name==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(t.function.name));
    if(valid.length!==tools.length||valid.length>256||new Set(valid.map(t=>t.function.name)).size!==valid.length||Buffer.byteLength(JSON.stringify(valid),'utf8')>300000)throw Error('工具目录格式无效、过大或工具名称重复');
    return valid;
  }
  function validateContext(tools,context){
    const valid=validate(tools);
    if(Buffer.byteLength(JSON.stringify(JSON.stringify({tools:valid,context})),'utf8')>600000)throw Error('客户端工具和上下文超过传输容量');
    return valid;
  }
  function create(dir,task,session,tools,context){
    const valid=validateContext(tools,context);if(!valid.length)throw Error('客户端未提供可调用工具');
    io.writeFileSync(base(dir,task),JSON.stringify({session,tools:valid,toolNameMap:toolNameMap(valid),requestDigestVersion:2,catalogDigest:hash(valid),context,calls:[],pending:null}),{flag:'wx',mode:0o600});return true;
  }
  const exists=(dir,task)=>io.existsSync(base(dir,task));
  function readAdapter(s){return s.tools.find(t=>['read','Read'].includes(t.function.name)&&t.function.parameters?.properties?.file_path?.type==='string'&&(t.function.parameters.required??[]).every(k=>k==='file_path'))}
  function compatState(dir,task,path){
    const normalized=String(path).replaceAll('\\','/');
    if(!normalized||normalized.startsWith('/')||/^[a-zA-Z]:/.test(normalized)||normalized.split('/').includes('..')||normalized.includes('\0'))throw Error('兼容读取仅接受当前工作区的相对文件路径');
    const s=load(base(dir,task)),tool=readAdapter(s);if(!tool)throw Error('客户端没有可安全映射的 read 工具，请使用原生工具调用接口');
    const prefix='compat_read_'+hash({name:tool.function.name,path:normalized}).slice(0,32);
    const calls=s.calls.filter(c=>c.requestId.startsWith(prefix)).map(c=>load(callFile(dir,task,c.id))).filter(c=>c.name===tool.function.name&&c.args.file_path===normalized).sort((a,b)=>(a.args.offset??1)-(b.args.offset??1));
    const completed=calls.filter(c=>c.state==='completed'),last=completed.at(-1);
    const text=completed.map(c=>c.fullText??c.result?.text??JSON.stringify(c.result)).join('\n');
    const footer=last?.fullText?.match(/\n\(Output capped\. Showing lines (\d+)-(\d+)\. Use offset=(\d+) to continue\.\)\n<\/content>\s*$/);
    const nextLine=footer&&Number(footer[3])===Number(footer[2])+1&&Number(footer[3])>(last.args.offset??1)?Number(footer[3]):null;
    return {normalized,tool,remoteToolName:remoteName(s,tool.function.name),prefix,calls,text,nextLine,truncated:completed.some(c=>c.fullTruncated??c.result?.truncated)};
  }
  function compatReadRequest(dir,task,path,offset=0){
    const s=compatState(dir,task,path),last=s.calls.at(-1);
    if(last&&(last.state!=='completed'||offset<s.text.length||!s.nextLine))return readCall(dir,task,last.id);
    const line=last?s.nextLine:1;
    if(line>1&&s.tool.function.parameters.properties.offset?.type!=='number')throw Error('原读取工具需要续读，但没有可映射的 offset 参数');
    return request(dir,task,{requestId:s.prefix+'_'+line,name:s.remoteToolName,args:{file_path:s.normalized,...(line>1?{offset:line}:{}),...(s.tool.function.parameters.properties.limit?.type==='number'?{limit:Math.min(2000,s.tool.function.parameters.properties.limit.maximum??2000)}:{})}});
  }
  function compatReadText(dir,task,path){const s=compatState(dir,task,path);return {text:s.text,truncated:s.truncated,nextLine:s.nextLine}}
  function compatibility(tools,map){const tool=readAdapter({tools});return tool?{gatewayTool:'read_file',clientTool:remoteName({toolNameMap:map},tool.function.name),instruction:'已有 read_file(taskId,path) 会委派给客户端的只读工具，无需 bind_workspace。返回的是客户端工具格式文本，sha256不可用，不能用于补丁写入；仍按客户端权限执行。'}:null}
  function catalog(dir,task){
    const s=load(base(dir,task)),read=compatibility(s.tools,s.toolNameMap),visible=presentedTools(s);
    const priority=t=>t.function.name===read?.clientTool?0:['file_path','filePath','pattern','command','cmd','cwd'].some(k=>t.function.parameters?.properties?.[k])?1:2;
    return {
      bridgeVersion:'0.6.1',executionMode:'client-tools',fileAuthorizationSource:'requesting-agent',toolNameNamespace:s.toolNameMap?toolPrefix:null,
      toolTransport:{request:'call_local_tool',result:'get_local_tool_result',executionSite:'requesting-agent',notDotSandbox:true,requiresLoadedMcpDefinitions:true,aliasMapping:s.toolNameMap?'Dot-facing aliases are restored to original client names before tool_calls; never call same-name Dot sandbox tools':'legacy task names'},
      readCompatibility:read,...(!read?{readCompatibilityReason:'本轮客户端未提供可映射的 read/Read(file_path)。这不是网关项目未授权；其他工具仍以 localTools 为准，不得虚构工具或绕过客户端限制。'}:{}),
      clientToolNames:visible.map(t=>t.function.name),workspaceHint:s.context?.cwdHint??null,
      delegationInstruction:'工具目录属于请求方本地 Agent，不是 Dot 云端内置工具。不要仅把用户问题转给子代理而丢弃本摘要、兼容入口、参数和客户端约束。未领取任务可由实际执行线程领取；一旦已领取，后续工具调用与交付必须由同一领取线程执行，不得换线程冒用 taskId。',
      instruction:(s.toolNameMap?'clientToolNames/localTools 中的 local_agent__ 名称是本地工具别名，不是 Dot 云端工具。通过 call_local_tool 传入目录中原样别名，Magpie 生成客户端 tool_calls 时还原原名；客户端约束里提到的原工具名也应按这个本地目录理解。不要直接调用云端同名工具。':'')+'本地操作通过 call_local_tool 使用下列真实工具；若当前 Dot 尚未加载此新工具，readCompatibility 指定的已有 read_file 可直接委派只读文件读取。不可用 Dot 云端 exec 替代。权限和审批由客户端决定，未列出的插件不可调用；同一次操作重试复用原 requestId。',
      localTools:visible.sort((a,b)=>priority(a)-priority(b)),executionContext:s.context
    };
  }
  function request(dir,task,{requestId,name,args}){
    const file=base(dir,task),s=load(file),requestedName=name;
    if(s.toolNameMap){if(!Object.hasOwn(s.toolNameMap,name))throw Error('请使用当前目录中 local_agent__ 前缀的工具别名');name=s.toolNameMap[name]}
    if(!args||typeof args!=='object'||Array.isArray(args)||JSON.stringify(args).length>48000)throw Error('工具参数必须是受限大小的 JSON 对象');
    const digest=hash(s.requestDigestVersion===2?canonical({name,args}):{name,args}),old=s.calls.find(x=>x.requestId===requestId);
    if(old){if(old.digest!==digest)throw Error('同一 requestId 不得替换操作');return readCall(dir,task,old.id)}
    if(!s.tools.some(t=>t.function.name===name))throw Error('当前 Agent 未提供该工具');
    if(s.pending){const oldCall=load(callFile(dir,task,s.pending));if(oldCall.state!=='completed')throw Error('请先取得上一工具调用的结果，不要并发或重试写入');}
    if(s.calls.length>=32)throw Error('本轮最多32次本地工具调用');
    const id='call_'+randomUUID().replaceAll('-','');
    save(callFile(dir,task,id),{id,task,name,remoteName:requestedName,args,requestId,catalogDigest:s.catalogDigest,state:'queued',created:Date.now()});
    s.calls.push({id,requestId,digest});s.pending=id;save(file,s);return {callId:id,state:'queued'};
  }
  function readCall(dir,task,id){
    const s=load(base(dir,task));if(!s.calls.some(x=>x.id===id))throw Error('调用不属于此任务');
    const c=load(callFile(dir,task,id));return {callId:c.id,toolName:c.remoteName??c.name,state:c.state,...(c.state==='completed'?{result:c.result,executionContext:s.context,...(c.catalogDigest!==s.catalogDigest?{catalogChanged:true,toolNameNamespace:s.toolNameMap?toolPrefix:null,localTools:presentedTools(s),clientToolNames:presentedTools(s).map(t=>t.function.name),readCompatibility:compatibility(s.tools,s.toolNameMap)}:{})}:{}),created:c.created,issued:c.issued,completed:c.completed};
  }
  function take(dir,task){
    const s=load(base(dir,task));if(!s.pending)return null;
    const file=callFile(dir,task,s.pending),c=load(file);if(c.state!=='queued')return null;
    if(!s.tools.some(t=>t.function.name===c.name)){
      c.state='completed';c.completed=Date.now();c.result={error:'tool_no_longer_exposed',text:'客户端已撤回该工具，本次没有执行。'};save(file,c);return null;
    }
    c.state='issued';c.issued=Date.now();save(file,c);
    return {id:c.id,type:'function',function:{name:c.name,arguments:JSON.stringify(c.args)}};
  }
  function accept(dir,task,session,messages,tools,context){
    const s=load(base(dir,task));if(s.session!==session)throw Error('工具结果会话不匹配');let known=false;
    for(const m of messages.slice(-1)){
      if(m.role!=='tool'||!s.calls.some(c=>c.id===m.tool_call_id))continue;
      known=true;const file=callFile(dir,task,m.tool_call_id),c=load(file);
      const raw=typeof m.content==='string'?m.content:JSON.stringify(m.content);
      if(typeof raw!=='string')throw Error('工具结果格式无效');
      const digest=hash(raw);
      if(c.state==='completed'){if(c.resultDigest!==digest)throw Error('同一工具调用收到不同结果');continue}
      if(c.state!=='issued')throw Error('尚未交给 Agent 的调用不能接收结果');
      if(tools){const nextContext=context?{...s.context,...context}:s.context;s.tools=validateContext(tools,nextContext);if(s.toolNameMap)s.toolNameMap=toolNameMap(s.tools,s.toolNameMap);s.catalogDigest=hash(s.tools);s.context=nextContext;save(base(dir,task),s)}
      c.state='completed';c.completed=Date.now();c.resultDigest=digest;
      c.fullText=raw.slice(0,262144);c.fullTruncated=raw.length>262144;
      const bytes=Buffer.from(raw,'utf8');
      c.result=bytes.length>48000?{truncated:true,originalBytes:bytes.length,text:bytes.subarray(0,48000).toString('utf8')}:{text:raw};save(file,c);
    }
    return known;
  }
  function capturedText(dir,task,id){
    const s=load(base(dir,task));if(!s.calls.some(c=>c.id===id))throw Error('调用不属于此任务');
    const c=load(callFile(dir,task,id));if(c.state!=='completed')throw Error('结果尚未返回');
    return {text:c.fullText??c.result?.text??JSON.stringify(c.result),truncated:c.fullTruncated??!!c.result?.truncated};
  }
  function outstanding(dir,task){const s=load(base(dir,task));return !!s.pending&&load(callFile(dir,task,s.pending)).state!=='completed'}
  return {create,exists,catalog,request,readCall,take,accept,outstanding,validate,validateContext,compatReadRequest,capturedText,compatReadText,compatibility,toolNameMap};
}
