import { createKeyGuard as oldG } from './engine-040.mjs';
import { createKeyGuard as newG } from './engine-050.mjs';
const AWS = 'AKIA' + 'Q'.repeat(16);            // aws family (pattern #3)
const OAI = 'sk-' + 'a'.repeat(40);             // openai family (pattern #1)
// text order: AWS first, OpenAI second — opposite of pattern order
for (const [name, text] of [
  ['aws-then-openai', `aws=${AWS} openai=${OAI}`],
  ['openai-then-aws', `openai=${OAI} aws=${AWS}`],
]) {
  const o = oldG({}); const n = newG({});
  const ids = new Set();
  const a = o.maskText(text, ids); const aIds = [...ids];
  const ids2 = new Set();
  const b = n.maskText(text, ids2); const bIds = [...ids2];
  console.log(name);
  console.log('  v0.4.0:', a, '| ids', aIds);
  console.log('  v0.5.0:', b, '| ids', bIds);
  console.log('  text-equal:', a === b, '| id-order-equal:', JSON.stringify(aIds) === JSON.stringify(bIds));
}
