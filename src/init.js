import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const token = () => randomBytes(32).toString('base64url');
const deviceToken = token();
if (existsSync('.local/gateway.json') || existsSync('.local/device.json')) throw Error('本地配置已存在，拒绝覆盖');
mkdirSync('.local/workspace', { recursive: true, mode: 0o700 });
function save(name, cfg) {
  writeFileSync(`.local/${name}.json`, JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
save('gateway', { port: 8787, auth: { mode: 'local', subject: 'owner', token: token() }, devices: [{ device: 'pc01', owner: 'owner', token: deviceToken }] });
save('device', { gateway: 'ws://127.0.0.1:8787', device: 'pc01', token: deviceToken, projects: [{ project: 'demo', root: resolve('.local/workspace'), writable: false }] });
console.log('本机配置已生成。默认仅允许访问空的只读目录 .local/workspace。');
