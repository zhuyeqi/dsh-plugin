import { createKeyGuard as fixed } from '/Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-key-guard/engine.js';
import { createKeyGuard as v040 } from './engine-040.mjs';
import { createKeyGuard as fused } from './engine-050.mjs';
const FILL='lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(8);
const mk=(i,t)=>Object.freeze({role:i%2?'assistant':'user',id:'m'+i,content:Object.freeze([Object.freeze({type:'text',text:t})])});
const pct=(a,p)=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length*p)]};
function ctx(n,keys){const msgs=[];for(let i=0;i<n;i++)msgs.push(mk(i,`${i}: ${FILL}${keys.includes(i)?' sk-'+'k'.repeat(40)+i:''}`));return Object.freeze({provider:'p',model:'m',messages:Object.freeze(msgs)});}
console.log('修复后关键性能（冻结上下文）');
console.log('N\tbytes\tv0.4.0暖\tv0.5.0融合暖\tv0.5.1修复暖\tv0.5.0冷\tv0.5.1冷');
for (const [n,keys] of [[300,[10,150,290]],[1000,[10,500,990]]]) {
  const r = ctx(n,keys); const bytes=JSON.stringify(r).length;
  const warm=(G)=>{const g=G({});g.maskRequestClone(r);const t=[];for(let i=0;i<400;i++){const s=performance.now();g.maskRequestClone(r);t.push(performance.now()-s);}return pct(t,.5);};
  const cold=(G)=>{const t=[];for(let k=0;k<20;k++){const g=G({});const s=performance.now();g.maskRequestClone(r);t.push(performance.now()-s);}return pct(t,.5);};
  console.log(`${n}\t${(bytes/1024).toFixed(0)}KB\t${warm(v040).toFixed(4)}\t\t${warm(fused).toFixed(4)}\t\t${warm(fixed).toFixed(4)}\t\t${cold(fused).toFixed(3)}\t${cold(fixed).toFixed(3)}`);
}
// 每消息开销
for (const n of [300, 3000]) {
  const r = ctx(n, [Math.floor(n/2)]);
  const g = fixed({}); g.maskRequestClone(r);
  const t=[]; for(let i=0;i<200;i++){const s=performance.now();g.maskRequestClone(r);t.push(performance.now()-s);}
  console.log(`每消息开销 N=${n}: ${(pct(t,.5)*1e6/n).toFixed(1)}ns`);
}
