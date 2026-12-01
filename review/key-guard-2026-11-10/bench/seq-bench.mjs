import { createKeyGuard as g050 } from './engine-050.mjs';
import { createKeyGuard as gSeq } from './engine-050-seq.mjs';
import { createKeyGuard as g040 } from './engine-040.mjs';
const FILL='lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(8);
const m=(i,t)=>Object.freeze({role:'user',id:'m'+i,content:Object.freeze([Object.freeze({type:'text',text:t})])});
const msgs=Array.from({length:300},(_,i)=>m(i,`${i}: ${FILL}${[10,150,290].includes(i)?' sk-'+'k'.repeat(40)+i:''}`));
const r=Object.freeze({provider:'p',model:'m',messages:Object.freeze(msgs)});
const pct=(a,p)=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length*p)]};
function bench(G,label){const g=G({});g.maskRequestClone(r);const t=[];for(let i=0;i<400;i++){const s=performance.now();g.maskRequestClone(r);t.push(performance.now()-s);}console.log(`${label}: warm p50 ${pct(t,.5).toFixed(4)}ms p95 ${pct(t,.95).toFixed(4)}ms`);}
bench(g040,'v0.4.0');
bench(g050,'v0.5.0 fused');
bench(gSeq,'v0.5.0 + screen + sequential (proposed fix)');
// cold cost on a string-heavy first-time context (screen matters most)
const cold=()=>Array.from({length:300},(_,i)=>m(i,`${i}: ${FILL}${[10,150,290].includes(i)?' sk-'+'k'.repeat(40)+i:''}`));
for(const [G,label] of [[g040,'v0.4.0'],[g050,'v0.5.0 fused'],[gSeq,'v0.5.0 seq']]){
  const gg=G({}); const rr=Object.freeze({provider:'p',model:'m',messages:Object.freeze(cold())});
  const t=performance.now(); gg.maskRequestClone(rr); console.log(`${label} cold: ${(performance.now()-t).toFixed(3)}ms`);
}
