import { attachLocal } from './local-tasks.js';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { WebSocket } from 'ws';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config, id, projectId, secret, operations, result, transport } from './shared.js';
import { Refused, rootOf, list, read, preview, apply } from './files.js';

const cfg = config('device', z.strictObject({
  gateway: z.url(), device: id, token: secret,
  projects: z.array(z.strictObject({ project: projectId, root: z.string().min(1), writable: z.boolean().default(false) })).min(1).max(100)
}));
const url = new URL(cfg.gateway);
if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
  !(url.protocol === 'wss:' || (url.protocol === 'ws:' && url.hostname === '127.0.0.1'))) throw Error('需要 wss://域名 或 ws://127.0.0.1:端口');
url.pathname = `/device/${cfg.device}`;
const projects = new Map();
for (const p of cfg.projects) {
  if (projects.has(p.project)) throw Error('项目编号重复');
  projects.set(p.project, { ...p, root: rootOf(p.root), revision: randomUUID(), writable: p.writable && !!process.stdin.isTTY });
}
const pending = new Map();
const clean = value => JSON.stringify(value).replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, c => `\\u{${c.codePointAt(0).toString(16)}}`);
function expire() { for (const [key, p] of pending) if (p.expires <= Date.now()) pending.delete(key); }
setInterval(expire, 30000).unref();
if (process.stdin.isTTY) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.on('line', line => {
    expire();
    const [action, patchId] = line.trim().split(/\s+/);
    const p = pending.get(patchId);
    if (!p) return console.log('找不到该补丁，或已过期');
    if (action === 'approve') { p.approved = true; console.log('已批准，等待远端 apply_patch。'); }
    else if (action === 'deny') { pending.delete(patchId); console.log('已拒绝。'); }
  });
  terminal.once('close', () => process.exit(0));
} else console.log('没有交互终端，强制只读。');

function operate(name, args) {
  const p = projects.get(args.project);
  if (!p || p.revision !== args.revision) throw new Refused('项目版本不匹配');
  if (name === 'list_files') return list(p.root, args.path);
  if (name === 'read_file') {
    const data=read(p.root,args.path);
    if (args.offset===undefined && args.length===undefined) return data;
    const start=args.offset??0;
    let end=Math.min(data.text.length,start+(args.length??16384));
    if (start>data.text.length || /[\uDC00-\uDFFF]/.test(data.text.charAt(start))) throw new Refused('非法字符偏移');
    if (/[\uDC00-\uDFFF]/.test(data.text.charAt(end))) end=end===start+1?end+1:end-1;
    return {sha256:data.sha256,text:data.text.slice(start,end),nextOffset:end<data.text.length?end:null};
  }
  if (!p.writable) throw new Refused('此项目只读');
  expire();
  if (name === 'propose_patch') {
    if (pending.size >= 20) throw new Refused('待审批队列已满');
    const { line, sha256 } = preview(p.root, args);
    const patchId = randomUUID();
    const expires = Date.now() + 300000;
    pending.set(patchId, { args, expires, approved: false });
    console.log(`\n待审批 ${cfg.device}/${p.project} ${clean(args.path)}:${line}\n原文 ${clean(args.before)}\n改为 ${clean(args.after)}\n批准: approve ${patchId}\n拒绝: deny ${patchId}\n五分钟后失效。`);
    return { patchId, path: args.path, line, before: args.before, after: args.after, newSha256: sha256, expires, status: 'awaiting_local_approval' };
  }
  if (name !== 'apply_patch') throw new Refused('操作不支持');
  const item = pending.get(args.patchId);
  if (!item || item.args.project !== p.project || item.args.binding !== args.binding || item.args.revision !== p.revision) throw new Refused('补丁不可用，请重新预览');
  if (!item.approved) throw new Refused('尚未在本机终端批准');
  pending.delete(args.patchId);
  return apply(p.root, item.args);
}
function createMcp() {
  const server = new McpServer({ name: 'project-device', version: '0.1.0' });
  attachLocal(server,cfg,projects);
  server.registerTool('catalog', { inputSchema: {} }, () => result([...projects.values()].map(({ project, revision, writable }) => ({ project, revision, writable }))));
  for (const [name, shape] of Object.entries(operations)) {
    server.registerTool(name, { inputSchema: z.strictObject({ ...shape, project: projectId, revision: z.string().uuid(), binding: z.string().uuid() }) }, args => {
      try {
        const data = operate(name, args);
        console.log(new Date().toISOString(), args.project, name, 'ok');
        return result(data);
      } catch (err) {
        console.warn(args.project, name, '拒绝或失败');
        return { isError: true, content: [{ type: 'text', text: err instanceof Refused ? err.message : '设备操作失败，请检查路径、编码及权限。' }] };
      }
    });
  }
  return server;
}
let retry = 1000;
function connect() {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${cfg.token}` }, maxPayload: 1024 * 1024, handshakeTimeout: 10000, perMessageDeflate: false });
  let watchdog;
  function reset() { clearTimeout(watchdog); watchdog = setTimeout(() => ws.terminate(), 55000); }
  ws.on('ping', reset);
  ws.on('error', err => console.warn('连接失败', err.code ?? '请检查地址与认证'));
  ws.once('open', () => {
    retry = 1000;
    reset();
    const server = createMcp();
    server.connect(transport(ws)).catch(() => ws.terminate());
    console.log('已连接', cfg.device, [...projects.keys()]);
  });
  ws.once('close', () => {
    pending.clear();
    clearTimeout(watchdog);
    console.warn('已断开，准备重连');
    setTimeout(connect, retry + Math.random() * 500);
    retry = Math.min(30000, retry * 2);
  });
}
connect();
