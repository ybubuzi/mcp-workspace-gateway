import { readFileSync } from 'node:fs';
import { submit } from './local-tasks.js';
const cfg=JSON.parse(readFileSync(process.argv[2]??'.local/cloud-device.json','utf8').replace(/^\uFEFF/,''));
const prompt=readFileSync(0,'utf8').trim();
console.log(await submit(cfg,process.argv[3],prompt,undefined,process.argv[4]));
