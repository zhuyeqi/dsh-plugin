import { createKeyGuard } from './engine-050.mjs';
const g = createKeyGuard({});
const key = 'sk-' + 'a'.repeat(40);
const msg = Object.freeze({ role:'user', content: Object.freeze([Object.freeze({type:'text', text:`use ${key}`})]) });
const req = Object.freeze({ provider:'p', model:'m', messages: Object.freeze([msg]) });
const cl = g.maskRequestClone(req);
const ph = cl.options.messages[0].content[0].text.match(/<<DSHKEY#\d+>>/)[0];
const chunks = Array.from({length:50}, (_,i)=>({ type:'text-delta', index:0, text: i===25 ? ph : `w${i} ` }));
// fast consumer
let t=performance.now();
for await (const _ of g.wrapStream(chunks, cl.usedIds));
const fast = performance.now()-t;
const perfFast = g.stats().perf.restoreMs;
// slow consumer: sleeps 5ms between chunks
t=performance.now();
for await (const _ of g.wrapStream(chunks, cl.usedIds)) { await new Promise(r=>setTimeout(r,5)); }
const slow = performance.now()-t;
const perfSlow = g.stats().perf.restoreMs - perfFast;
console.log(`fast consumer: wall ${fast.toFixed(1)}ms, restoreMs ${perfFast.toFixed(1)}ms`);
console.log(`slow consumer: wall ${slow.toFixed(1)}ms, restoreMs ${perfSlow.toFixed(1)}ms  <-- restoreMs includes consumer/backpressure time`);
console.log('CPU work is roughly constant; restoreMs tracks wall time:', perfSlow > 100 ? 'CONFIRMED inflated' : 'not inflated');
