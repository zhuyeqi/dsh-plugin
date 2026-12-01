import { createKeyGuard as oldG } from './engine-040.mjs';
import { createKeyGuard as newG } from './engine-050.mjs';
import { BUILTIN_PATTERNS } from './engine-050.mjs';

const PARTS = [
  'sk-', 'sk-ant-', 'AKIA', 'AIza', 'ghp_', 'ghu_', 'github_pat_', 'xoxb-', 'glpat-', 'hf_', 'r8_',
  'a','B','c','D','e','F','g','H','i','J','k','L','m','N','o','P','q','R','s','T','u','V','w','X','y','Z',
  '0','1','2','3','4','5','6','7','8','9','-','_','.','/',':',' ','\n','<','>','#','=','"',"'",'\\','\t','é','中',
];
function rnd(n) { let s = ''; for (let i = 0; i < n; i++) s += PARTS[Math.floor(Math.random()*PARTS.length)]; return s; }
function detectAll(text) {
  const hits = [];
  for (const [name, re] of BUILTIN_PATTERNS) {
    const r = new RegExp(re.source, re.flags.replace('g','') + 'g');
    const m = text.match(r);
    if (m) hits.push([name, m]);
  }
  return hits;
}
let N = 20000, diverged = 0, leakFused = 0, leakSeq = 0, samples = [];
for (let i = 0; i < N; i++) {
  const s = rnd(6 + Math.floor(Math.random()*40));
  const go = oldG({}), gn = newG({});
  const seq = go.maskText(s, new Set());
  const fused = gn.maskText(s, new Set());
  if (seq !== fused) {
    diverged++;
    const ds = detectAll(seq), df = detectAll(fused);
    const seqClean = ds.length === 0, fusedClean = df.length === 0;
    if (!seqClean && fusedClean) leakSeq++;
    if (seqClean && !fusedClean) { leakFused++; if (samples.length < 8) samples.push({ s, seq, fused, df }); }
    if (samples.length < 5 && seq !== fused) samples.push({ s, seq, fused, seqHits: ds.map(x=>x[0]), fusedHits: df.map(x=>x[0]) });
  }
}
console.log(`iterations ${N}`);
console.log(`masked-output divergences: ${diverged}`);
console.log(`fused leaves detectable credential that sequential masked: ${leakFused}`);
console.log(`sequential leaves detectable credential that fused masked: ${leakSeq}`);
console.log('samples:', JSON.stringify(samples.slice(0,5), null, 2).slice(0, 3000));
