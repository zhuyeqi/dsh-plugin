import { createKeyGuard as g040 } from './engine-040.mjs';
import { createKeyGuard as gFused } from './engine-050.mjs';
import { createKeyGuard as gSeq } from './engine-050-seq.mjs';
// Adversarial: every message mentions "sk-" but contains NO valid credential
// (e.g. prose/code about API keys) -> screen hits on every string.
const FILL = 'the openai sdk uses a sk- prefixed token and the docs mention AKIA keys '.repeat(6);
const m=(i,t)=>Object.freeze({role:'user',id:'m'+i,content:Object.freeze([Object.freeze({type:'text',text:t})])});
const msgs=Array.from({length:300},(_,i)=>m(i,`${i}: ${FILL}`));
const r=Object.freeze({provider:'p',model:'m',messages:Object.freeze(msgs)});
const pct=(a,p)=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length*p)]};
function bench(G,label){const g=G({});const rr=Object.freeze({provider:'p',model:'m',messages:Object.freeze([...msgs])});
  const c0=performance.now();const cl=g.maskRequestClone(rr);const cold=performance.now()-c0;
  const t=[];for(let i=0;i<200;i++){const s=performance.now();g.maskRequestClone(rr);t.push(performance.now()-s);}
  console.log(`${label}: cold ${cold.toFixed(3)}ms warm p50 ${pct(t,.5).toFixed(4)}ms`);}
console.log('120KB, 300 msgs, screen HITS on every message (no real keys)');
bench(g040,'v0.4.0                  ');
bench(gFused,'v0.5.0 fused            ');
bench(gSeq,'v0.5.0 screen+sequential');
