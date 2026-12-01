import { createKeyGuard as oldG } from './engine-040.mjs';
import { createKeyGuard as newG } from './engine-050.mjs';

// Tokens per family, all passing the real detector patterns.
const T = {
  openai: 'sk-' + 'a'.repeat(40),
  anthropic: 'sk-ant-' + 'b'.repeat(30),
  aws: 'AKIA' + 'C'.repeat(16),
  google: 'AIza' + 'd'.repeat(32),
  github: 'ghp_' + 'e'.repeat(31),
  githubFine: 'github_pat_' + 'f'.repeat(21),
  slack: 'xoxb-' + 'g'.repeat(12),      // note: body may need trailing '-'
  gitlab: 'glpat-' + 'h'.repeat(21),
  hf: 'hf_' + 'i'.repeat(31),
  r8: 'r8_' + 'j'.repeat(31),
};
const strip = (s) => s.replace(/<<DSHKEY#\d+>>/g, '');
const longestRun = (s) => Math.max(0, ...(s.match(/[A-Za-z0-9_]{4,}/g) || []).map(x => x.length));

const results = [];
for (const [en, e] of Object.entries(T)) {
  for (const [vn, v] of Object.entries(T)) {
    if (en === vn) continue;
    for (const sep of ['', '-', '.', ' ', '_', '/', '\n']) {
      for (const tail of ['', ' ', '.']) {
        const text = `${e}${sep}${v}${tail}`;
        const o = oldG({}), n = newG({});
        const oldOut = o.maskText(text, new Set());
        const newOut = n.maskText(text, new Set());
        if (oldOut === newOut) continue;
        const oldRes = strip(oldOut), newRes = strip(newOut);
        const oldRun = longestRun(oldRes), newRun = longestRun(newRes);
        if (newRun > oldRun) {
          results.push({ en, vn, sep: JSON.stringify(sep), oldRun, newRun, oldPh: (oldOut.match(/<<DSHKEY#/g)||[]).length, newPh: (newOut.match(/<<DSHKEY#/g)||[]).length });
        }
      }
    }
  }
}
console.log('pairs where fused leaves MORE cleartext than sequential:', results.length);
const byPair = new Map();
for (const r of results) { const k = `${r.en} -> ${r.vn} sep=${r.sep}`; byPair.set(k, (byPair.get(k) || 0) + 1); }
for (const [k, c] of [...byPair.entries()].slice(0, 25)) console.log(' ', k, '| worstRun', Math.max(...results.filter(r=>`${r.en} -> ${r.vn} sep=${r.sep}`===k).map(r=>r.newRun)));
console.log('\nworst 5 by newRun:');
for (const r of results.sort((x,y)=>y.newRun-x.newRun).slice(0,5)) console.log(' ', JSON.stringify(r));
