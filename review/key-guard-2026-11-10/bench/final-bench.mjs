import { createKeyGuard as oldG } from './engine-040.mjs';
import { createKeyGuard as newG } from './engine-050.mjs';

const FILL = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(8);
function msg(i, text) { return Object.freeze({ role: i % 2 ? 'assistant' : 'user', id: 'm'+i, content: Object.freeze([Object.freeze({ type: 'text', text })]) }); }
function ctx(n, keyIdx) {
  const msgs = [];
  for (let i = 0; i < n; i++) msgs.push(msg(i, `${i}: ${FILL}${keyIdx.includes(i) ? ' sk-' + 'k'.repeat(40) + i : ''}`));
  return Object.freeze({ provider: 'deepseek', model: 'flash', messages: Object.freeze(msgs) });
}
function pct(a, p) { const s = [...a].sort((x,y)=>x-y); return s[Math.min(s.length-1, Math.floor(s.length*p))]; }
function measure(G, r, iters) {
  const g = G({});
  const t0 = performance.now(); const first = g.maskRequestClone(r); const cold = performance.now() - t0;
  const times = [];
  for (let i = 0; i < iters; i++) { const s = performance.now(); g.maskRequestClone(r); times.push(performance.now() - s); }
  return { cold, p50: pct(times, .5), p95: pct(times, .95), keys: first ? first.usedIds.size : 0, guard: g };
}
for (const [n, keys] of [[300, [10,150,290]], [1000, [10,500,990]]]) {
  const r = ctx(n, keys);
  const bytes = JSON.stringify(r).length;
  const o = measure(oldG, r, 300), nw = measure(newG, r, 300);
  console.log(`N=${n} ${(bytes/1024).toFixed(0)}KB`);
  console.log(`  v0.4.0 cold ${o.cold.toFixed(3)}ms  warm p50 ${o.p50.toFixed(4)}  p95 ${o.p95.toFixed(4)}`);
  console.log(`  v0.5.0 cold ${nw.cold.toFixed(3)}ms  warm p50 ${nw.p50.toFixed(4)}  p95 ${nw.p95.toFixed(4)}  speedup ${(o.p50/nw.p50).toFixed(0)}x`);
}
// restore overhead (inbound) unaffected by this commit: measure both
async function restoreBench(g, allowed) {
  const chunks = [];
  for (let i = 0; i < 200; i++) chunks.push({ type: 'text-delta', index: 0, text: `word${i} ` });
  chunks.push({ type: 'text-delta', index: 0, text: 'done' });
  const s = performance.now();
  for await (const _ of g.wrapStream(chunks, allowed));
  return performance.now() - s;
}
const r = ctx(300, [10]);
const gn = newG({}); const cl = gn.maskRequestClone(r);
const t = [];
for (let i = 0; i < 50; i++) t.push(await restoreBench(gn, cl.usedIds));
console.log(`restore: 201 chunks p50 ${pct(t,.5).toFixed(3)}ms`);
console.log('perf stats sample:', JSON.stringify(gn.stats().perf));
