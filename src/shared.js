import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import manifest from '../package.json' with {type:'json'};
export const gatewayVersion=manifest.version;

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const projectId = z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u);
export const secret = z.string().regex(/^[\w-]{40,128}$/);
export const file = z.string().min(1).max(500);
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const hash = value => createHash('sha256').update(value).digest('hex');
export const operations = {
  list_files: { path: file.default('.') },
  read_file: { path: file, offset:z.number().int().nonnegative().optional(), length:z.number().int().min(1).max(32768).optional() },
  propose_patch: { path: file, sha256: digest, before: z.string().min(1).max(8000), after: z.string().max(8000) },
  apply_patch: { patchId: z.string().uuid() }
};
export const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
export function config(name, schema) {
  const path = process.argv[2] || `.local/${name}.json`;
  try { return schema.parse(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))); }
  catch (e) { throw Error(`检查 ${path} 配置：${e.issues?.map(i => i.path.join('.')).join(', ') ?? e.code ?? 'JSON 格式错误'}`); }
}

// TCP connection is initiated by the device, but the gateway is the MCP client.
export function transport(ws) {
  const t = {
    async start() {
      ws.on('message', (bytes, binary) => {
        try {
          if (binary) throw Error('Text required');
          t.onmessage?.(JSONRPCMessageSchema.parse(JSON.parse(bytes.toString())));
        } catch { ws.close(1008, 'Invalid MCP message'); }
      });
      ws.on('error', err => t.onerror?.(err));
      ws.once('close', () => t.onclose?.());
    },
    async close() { ws.close(); },
    send(message) {
      return new Promise((resolve, reject) => ws.send(JSON.stringify(message), err => err ? reject(err) : resolve()));
    }
  };
  return t;
}
