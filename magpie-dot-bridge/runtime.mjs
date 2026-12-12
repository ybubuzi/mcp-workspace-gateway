import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import WebSocket from 'ws';
import {z} from 'zod';
import {projectId,result,transport,operations} from '../src/shared.js';
import {rootOf,list,read} from '../src/files.js';
import {attachLocal} from '../src/local-tasks.js';
import {join} from 'node:path';
import {existsSync,readFileSync} from 'node:fs';
import {nativeTools} from './native-tools.mjs';
import {setTimeout as wait} from 'node:timers/promises';
const native=nativeTools();
export {submit} from '../src/local-tasks.js';
export {rootOf};

// No filesystem root. Direct device-file access remains denied; client-native read delegation is separate.
export const chatChannel={project:'_chat',revision:'f1e338a7-6da0-4197-a030-2f538cb51711',writable:false};
function serverFor(cfg){
  cfg={...cfg,projects:[...cfg.projects,chatChannel]};
  const server=new McpServer({name:'dot-bridge-device',version:'0.6.1'});
  const projects=new Map(cfg.projects.map(p=>[p.project,p]));
  const dir=join(cfg.home,'.local','tasks');
  attachLocal(server,cfg,projects,dir);
  const localTask=args=>{
    const p=projects.get(args.project),base=join(dir,args.taskId),task=JSON.parse(readFileSync(base+'.json','utf8'));
    if(!p||p.revision!==args.revision||task.device!==cfg.device||task.project!==args.project||task.revision!==p.revision||existsSync(base+'.result')||!native.exists(dir,args.taskId))throw Error('当前任务未提供本地 Agent 工具或已结束');
  };
  const scope={taskId:z.string().uuid(),project:projectId,revision:z.string().uuid()};
  server.registerTool('local_tool_request',{inputSchema:z.strictObject({...scope,requestId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),name:z.string().min(1).max(128),args:z.record(z.string(),z.unknown())})},args=>{
    localTask(args);return result(native.request(dir,args.taskId,args));
  });
  server.registerTool('local_tool_result',{inputSchema:z.strictObject({...scope,callId:z.string().regex(/^call_[a-f0-9]{32}$/)})},async(args,extra)=>{
    localTask(args);const end=Date.now()+40000;
    for(;;){const data=native.readCall(dir,args.taskId,args.callId);if(data.state==='completed'||Date.now()>=end)return result(data);if(extra.signal.aborted)throw Error('结果等待已取消');await wait(150,undefined,{signal:extra.signal})}
  });
  server.registerTool('catalog',{inputSchema:{}},()=>result(cfg.projects.map(({project,revision})=>({project,revision,writable:false}))));
  for(const name of ['list_files','read_file'])server.registerTool(name,{inputSchema:z.strictObject({...operations[name],project:projectId,revision:z.string().uuid(),binding:z.string().uuid()})},async(args,extra)=>{
    try{
      if(name==='read_file'&&native.exists(dir,args.binding)){
        localTask({taskId:args.binding,project:args.project,revision:args.revision});
        const requested=native.compatReadRequest(dir,args.binding,args.path,args.offset??0),deadline=Date.now()+10000;
        let data=native.readCall(dir,args.binding,requested.callId);
        while(data.state!=='completed'&&Date.now()<deadline){await wait(100,undefined,{signal:extra.signal});data=native.readCall(dir,args.binding,requested.callId)}
        if(data.state!=='completed')return result({native:true,state:data.state,callId:data.callId,instruction:'本地 Agent 尚未回传。再次调用相同 read_file 路径只查询同一次调用，不会重新执行。'});
        const captured=native.compatReadText(dir,args.binding,args.path),text=captured.text,offset=args.offset??0;
        if(offset>text.length||/[\uDC00-\uDFFF]/.test(text.charAt(offset)))throw Error('偏移无效');
        let end=Math.min(text.length,offset+(args.length??16384));if(/[\uDC00-\uDFFF]/.test(text.charAt(end)))end--;
        return result({native:true,state:'completed',callId:data.callId,format:'client-tool-output',sha256:null,text:text.slice(offset,end),nextOffset:end<text.length||captured.nextLine?end:null,sourceTruncated:captured.truncated,sourceNextLine:captured.nextLine,instruction:'这是实际客户端读取工具的格式化输出，不是原始字节；无文件 SHA256，不能用于补丁写入。若原工具提示行数截断，需刷新通用工具后按原工具参数继续读。'});
      }
      const p=projects.get(args.project),base=join(dir,args.binding);
      if(!p||!p.root||p.project===chatChannel.project||p.revision!==args.revision||existsSync(base+'.result'))throw Error();
      const task=JSON.parse(readFileSync(base+'.json','utf8'));
      if(task.device!==cfg.device||task.project!==args.project||task.revision!==p.revision)throw Error();
      const data=name==='list_files'?list(p.root,args.path):read(p.root,args.path);
      if(name==='read_file'&&args.length){
        const offset=args.offset??0;
        if(offset>data.text.length||/[\uDC00-\uDFFF]/.test(data.text.charAt(offset)))throw Error();
        let end=Math.min(data.text.length,offset+args.length);
        if(/[\uDC00-\uDFFF]/.test(data.text.charAt(end)))end+=end===offset+1?1:-1;
        return result({sha256:data.sha256,text:data.text.slice(offset,end),nextOffset:end<data.text.length?end:null});
      }
      return result(data);
    }catch(e){
      const detail=typeof e?.message==='string'&&['客户端没有可安全映射','当前 Agent 未提供','兼容读取仅接受','原读取工具需要续读','请先取得上一工具','本轮最多32次'].some(p=>e.message.startsWith(p))?e.message:null;
      return {isError:true,content:[{type:'text',text:detail?'客户端工具读取受限：'+detail:'设备拒绝读取或客户端结果不可用，请核实任务权限与调用状态；不要自动重做操作。'}]};
    }
  });
  return server;
}
let connection;
export function closeDevice(){const c=connection;connection=null;if(c){clearTimeout(c.timer);c.ws?.terminate()}}
export function startDevice(cfg,check){
  const signature=JSON.stringify([cfg.device,cfg.gateway,cfg.projects.map(p=>p.revision)]);
  if(connection?.signature===signature)return connection;
  closeDevice();
  const c=connection={signature,delay:1000};
  async function open(){
    if(connection!==c)return;
    try{
      if(!await check()){if(connection===c)closeDevice();return}
      if(connection!==c)return;
      const ws=c.ws=new WebSocket(cfg.gateway+'/device/'+cfg.device,{headers:{Authorization:`Bearer ${cfg.token}`},perMessageDeflate:false,maxPayload:1048576,handshakeTimeout:10000});
      ws.on('error',()=>{});
      ws.once('open',()=>{
        if(connection!==c)return ws.terminate();
        c.delay=1000;const server=serverFor(cfg);server.connect(transport(ws)).catch(()=>ws.terminate());
      });
      ws.once('close',retry);
    }catch{retry()}
  }
  function retry(){if(c!==connection)return;c.timer=setTimeout(open,c.delay);c.timer.unref?.();c.delay=Math.min(30000,c.delay*2)}
  void open();return c;
}
