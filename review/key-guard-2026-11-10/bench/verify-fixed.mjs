import { createKeyGuard as fixed } from '/Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-key-guard/engine.js';
import { createKeyGuard as v040 } from './engine-040.mjs';
import { createKeyGuard as fused } from './engine-050.mjs';

// 1) blocker 复现用例
const slack = 'xoxb-' + 'e'.repeat(12), ghp = 'ghp_' + 'c'.repeat(31);
const leakCase = `${slack}-${ghp}`;
const strip = (s) => s.replace(/<<DSHKEY#\d+>>/g, '');
const f = strip(fixed({}).maskText(leakCase, new Set()));
const g = strip(fused({}).maskText(leakCase, new Set()));
console.log('BLOCKER CASE');
console.log('  v0.5.0 泄露:', g.length, '字节');
console.log('  v0.5.1 泄露:', f.length, '字节');
console.log('  与 v0.4.0 行为一致:', JSON.stringify([...strip(v040({}).maskText(leakCase, new Set()))]) === JSON.stringify([...f]));

// 2) 真实文件零差异（相对 v0.4.0 掩码结果，规范化占位符编号）
import fs from 'node:fs';
import path from 'node:path';
const ROOT = '/Users/kk/Projects/deepseek-harness-plugin';
const files = [];
(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){if(e.name==='node_modules'||e.name==='.git')continue;const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(/\.(md|js|mjs|json|yml|yaml|ts)$/.test(e.name)&&fs.statSync(p).size<400_000)files.push(p);}})(ROOT);
const norm = (s) => s.replace(/<<DSHKEY#\d+>>/g, '<<PH>>');
let diff = 0, total = 0;
for (const file of files) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  total++;
  const a = fixed({}).maskText(text, new Set()), b = v040({}).maskText(text, new Set());
  if (norm(a) !== norm(b)) { diff++; if (diff <= 3) console.log('  diff:', path.relative(ROOT, file)); }
}
console.log(`\n真实文件 ${total} 个：与 v0.4.0 掩码结果差异 ${diff} 个`);

// 3) 全对偶穷举：修复版绝不比 v0.4.0 少遮蔽
const FAM = { openai:'sk-'+'a'.repeat(40), anthropic:'sk-ant-'+'b'.repeat(30), aws:'AKIA'+'C'.repeat(16), google:'AIza'+'d'.repeat(32), github:'ghp_'+'e'.repeat(31), gpat:'github_pat_'+'f'.repeat(21), slack:'xoxb-'+'g'.repeat(12), gitlab:'glpat-'+'h'.repeat(21), hf:'hf_'+'i'.repeat(31), r8:'r8_'+'j'.repeat(31) };
const SEPS = ['', '-', '.', ' ', '_', '/', '\n', ':', '|', '=>', '\t', ','];
let cases = 0, worse = 0;
for (const [an, a] of Object.entries(FAM)) for (const [bn, b] of Object.entries(FAM)) for (const sep of SEPS) {
  const text = `${a}${sep}${b}`;
  cases++;
  const lo = strip(fixed({}).maskText(text, new Set()));
  const l0 = strip(v040({}).maskText(text, new Set()));
  if (lo.length > l0.length) { worse++; console.log('  WORSE:', an, sep||'(glued)', bn, lo.length, l0.length); }
}
console.log(`全对偶 ${cases} 组：修复版比 v0.4.0 少遮蔽的用例 ${worse}`);

// 4) redact 模式同样干净
const r1 = strip(fixed({ mode: 'redact' }).maskText(leakCase, new Set()));
const r0 = strip(v040({ mode: 'redact' }).maskText(leakCase, new Set()));
console.log(`redact 模式：v0.5.1 残留 ${r1.length} 字节 vs v0.4.0 ${r0.length} 字节`);
