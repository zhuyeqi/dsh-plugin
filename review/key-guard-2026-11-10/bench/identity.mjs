import { createKeyGuard } from './engine-050.mjs';
const g = createKeyGuard({});
const key = 'sk-' + 'a'.repeat(40);
const msg = Object.freeze({ role:'user', id:'u', content: Object.freeze([Object.freeze({type:'text', text:`use ${key}`})]) });
const req = Object.freeze({ provider:'p', model:'m', messages: Object.freeze([msg]) });
const a = g.maskRequestClone(req);
const b = g.maskRequestClone(req);
console.log('masked message identity shared across requests:', a.options.messages[0] === b.options.messages[0]);
console.log('masked message frozen:', Object.isFrozen(a.options.messages[0]));
console.log('masked content array frozen:', Object.isFrozen(a.options.messages[0].content));
// simulate a downstream listener mutating the returned (unfrozen) message
try { a.options.messages[0].content[0].text = 'corrupted'; console.log('downstream mutation SUCCEEDED (cache is mutable)'); } catch(e) { console.log('mutation blocked:', e.message); }
const c = g.maskRequestClone(req);
console.log('later request sees poisoned content:', JSON.stringify(c.options.messages[0].content[0].text));
console.log('does later request still carry plaintext key:', JSON.stringify(c.options).includes(key));
