import { createKeyGuard as oldGuard } from './engine-040.mjs';
import { createKeyGuard as newGuard } from './engine-050.mjs';

function makeFrozenContext(n, keys) {
  const msgs = [];
  const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(42);
  for (let i = 0; i < n; i++) {
    let text = `${i}: ${filler}`;
    if (keys.includes(i)) text += ' use sk-' + 'a'.repeat(40) + i;
    msgs.push(Object.freeze({ role: i % 2 ? 'assistant' : 'user', id: 'm' + i, content: Object.freeze([Object.freeze({ type: 'text', text })]) }));
  }
  const req = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze(msgs), system: 'sys' });
  return req;
}

const N = 300, KEYS = [10, 150, 290];
const req = makeFrozenContext(N, KEYS);
const bytes = JSON.stringify(req).length;
console.log('context bytes', bytes);

function med(a){a=[...a].sort((x,y)=>x-y);return a[Math.floor(a.length/2)]}

function run(Guard, label) {
  const g = Guard({});
  // cold
  const t0 = performance.now();
  const first = g.maskRequestClone(req);
  const cold = performance.now() - t0;
  // warm
  const times = [];
  for (let i = 0; i < 300; i++) {
    const t = performance.now();
    const r = g.maskRequestClone(req);
    times.push(performance.now() - t);
    if (r && JSON.stringify(r.options).includes('sk-')) throw new Error('leak');
  }
  const warm = med(times);
  console.log(`${label}: cold ${cold.toFixed(3)}ms  warm-median ${warm.toFixed(4)}ms  ratio ${(cold/warm).toFixed(1)}x  masked=${first ? first.usedIds.size : 0}`);
  return { cold, warm };
}

run(oldGuard, 'v0.4.0');
run(newGuard, 'v0.5.0');
run(oldGuard, 'v0.4.0');
run(newGuard, 'v0.5.0');

// sanity: old vs new masked output equivalence
const go = oldGuard({}), gn = newGuard({});
const a = go.maskRequestClone(req), b = gn.maskRequestClone(req);
console.log('equivalent output:', JSON.stringify(a.options) === JSON.stringify(b.options), 'ids:', [...a.usedIds], [...b.usedIds]);
