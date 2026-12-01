import { createKeyGuard as oldG } from './engine-040.mjs';
import { createKeyGuard as newG } from './engine-050.mjs';
import { createKeyGuard as seqG } from './engine-050-seq.mjs';

// exact minimal repro from engine-reviewer: slack token glued to ghp via '-'
const Slack = 'xoxb-' + 'e'.repeat(12);
const Ghp   = 'ghp_' + 'c'.repeat(31);
const text  = `env ${Slack}-${Ghp} end`;
const strip = (s) => s.replace(/<<DSHKEY#\d+>>/g, '');
const run = (G, label) => {
  const g = G({});
  const out = g.maskText(text, new Set());
  const res = strip(out);
  const runs = (res.match(/[A-Za-z0-9_]{4,}/g) || []).sort((a,b)=>b.length-a.length);
  console.log(`${label}: placeholders=${(out.match(/<<DSHKEY#/g)||[]).length} cleartextRun=${runs[0]?.length ?? 0} chars`);
  return out;
};
const a = run(oldG, 'v0.4.0          ');
const b = run(newG, 'v0.5.0 fused    ');
const c = run(seqG, 'v0.5.0 + seq fix');
console.log();
console.log('v0.4.0 identical to sequential fix:', a === c);
console.log('fused leaves unmatchable cleartext suffix:', strip(b).length > strip(a).length);
console.log('cleartext suffix length:', strip(b).length - strip(a).length);
console.log('does a builtin regex now match inside fused output?', /[A-Za-z0-9_]{30,}/.test(strip(b)));
