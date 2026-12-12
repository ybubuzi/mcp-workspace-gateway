import { mkdirSync,writeFileSync,existsSync } from 'node:fs';
import { randomBytes,createHash } from 'node:crypto';
import { resolve } from 'node:path';
const secret=()=>randomBytes(32).toString('base64url');
const base=new URL(process.argv[2]||process.env.DOT_BRIDGE_URL||'about:blank');
if(base.protocol!=='https:'||base.pathname!=='/'||base.search||base.hash||base.username||base.password)throw Error('请提供自有 HTTPS 根地址：node deploy/prepare.js https://gateway.example.org [设备ID]');
const login=secret(),token=secret(),issuer=base.origin,device=process.argv[3]||'pc01';
const pluginOnly=device==='--plugin-only';
if(!/^[a-zA-Z0-9_-]{1,64}$/.test(device))throw Error('设备 ID 不合法');
const paths=['.local/授权码.txt','.local/cloud-device.json','.local/cloud-gateway.json'];
if (paths.some(p=>existsSync(p))) throw Error('云端配置已存在，拒绝覆盖');
mkdirSync('.local/cloud-workspace',{recursive:true,mode:0o700});
function save(n,value){writeFileSync(paths[n],typeof value==='string'?value:JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});}
save(0,login+'\n');
if(!pluginOnly)save(1,{gateway:'wss://'+base.host,device,token,projects:[{project:'demo',root:resolve('.local/cloud-workspace'),writable:false}]});
save(2,{eventKey:secret(),auth:{mode:'owner',issuer,resource:issuer+'/mcp',subject:'owner',loginHash:createHash('sha256').update(login).digest('hex')},devices:pluginOnly?[]:[{device,token,owner:'owner'}]});
