// Node build step. Keep the raw project and approval policy on the build host.
import { readFileSync, writeFileSync } from 'node:fs';
import { compile } from 'sigillum-js/wechat/compiler';

const [project, policyFile, out] = process.argv.slice(2);
const policy = JSON.parse(readFileSync(policyFile, 'utf8'));
const plan = compile(project, policy);
writeFileSync(out, JSON.stringify(plan) + '\n', { flag: 'wx' });
