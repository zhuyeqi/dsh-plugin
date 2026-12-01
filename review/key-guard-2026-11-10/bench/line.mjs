import { createKeyGuard as newG } from './engine-050.mjs';
const FILL = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(8);
const m = (i) => Object.freeze({ role: 'user', id: 'm'+i, content: Object.freeze([Object.freeze({ type: 'text', text: `${i}: ${FILL}` })]) });
const pct=(a,p)=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length*p)]};
for (const n of [100, 300, 1000, 3000, 5000]) {
  const msgs = Array.from({length:n}, (_,i)=>m(i)); msgs[Math.floor(n/2)] = Object.freeze({ role:'user', id:'k', content: Object.freeze([Object.freeze({type:'text', text:' sk-'+'x'.repeat(40)})]) });
  const r = Object.freeze({ provider:'p', model:'m', messages:Object.freeze(msgs) });
  const g = newG({}); g.maskRequestClone(r);
  const t=[]; for (let i=0;i<200;i++){const s=performance.now();g.maskRequestClone(r);t.push(performance.now()-s);}
  const p50 = pct(t,.5);
  console.log(`N=${n}\tp50=${p50.toFixed(4)}ms\tper-msg=${(p50*1e6/n).toFixed(1)}ns\tcacheHits=${g.stats().perf.cacheHits}`);
}
