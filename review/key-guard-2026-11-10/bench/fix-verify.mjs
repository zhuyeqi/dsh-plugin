import { createKeyGuard as ref } from './engine-040.mjs';
import { createKeyGuard as fixed } from './engine-050-seq.mjs';

const FAM = {
  openai: () => 'sk-' + 'a'.repeat(40),
  anthropic: () => 'sk-ant-' + 'b'.repeat(30),
  aws: () => 'AKIA' + 'C'.repeat(16),
  google: () => 'AIza' + 'd'.repeat(32),
  github: () => 'ghp_' + 'e'.repeat(31),
  gpat: () => 'github_pat_' + 'f'.repeat(21),
  slack: () => 'xoxb-' + 'g'.repeat(12),
  gitlab: () => 'glpat-' + 'h'.repeat(21),
  hf: () => 'hf_' + 'i'.repeat(31),
  r8: () => 'r8_' + 'j'.repeat(31),
};
const NOISE = ['', ' ', '-', '.', '\n', '(', ')', 'x', '123', '|', '/', '_'];
function canon(out, guard, ids) { return guard.restoreAll(out, ids); }
let diffs = 0, cases = 0, leaks = 0;
const fams = Object.keys(FAM);
for (const a of fams) for (const b of fams) for (const s1 of NOISE) for (const s2 of NOISE) for (let t = 0; t < 2; t++) {
  const text = `${FAM[a]()}${s1}${FAM[b]()}${s2} tail`;
  cases++;
  const r = ref({}), f = fixed({});
  const idr = new Set(), idf = new Set();
  const or = r.maskText(text, idr), of = f.maskText(text, idf);
  const cr = canon(or, r, idr), cf = canon(of, f, idf);
  if (cr !== text || cf !== text) { diffs++; if (diffs <= 3) console.log('roundtrip diff', cases); }
  // leak check: cleartext beyond placeholders
  const strip = (s) => s.replace(/<<DSHKEY#\d+>>/g, '');
  if (strip(of).length > strip(or).length) { leaks++; if (leaks <= 3) console.log('LEAK-MORE case', cases, strip(of).length, strip(or).length); }
}
console.log(`cases=${cases} roundtripDiffs=${diffs} fusedStyleLeaks=${leaks}`);
