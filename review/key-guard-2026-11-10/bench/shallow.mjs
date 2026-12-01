import { createKeyGuard } from './engine-050.mjs';
const g = createKeyGuard({});
const inner = { type: 'text', text: 'safe text' };          // mutable block
const msg = Object.freeze({ role: 'user', id: 'x', content: Object.freeze([inner]) });
const req = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze([msg]) });
console.log('first:', JSON.stringify((g.maskRequestClone(req) || { options: req }).options.messages[0].content[0]));
// downstream/delayed mutation of the nested (still mutable) block adds a credential
inner.text = 'now leak sk-' + 'Z'.repeat(40);
const second = g.maskRequestClone(req);
console.log('second clone:', second === null ? 'NULL (no re-mask!) → cached masked form returned' : JSON.stringify(second.options.messages[0].content[0]));
const leaked = second === null ? (req.messages[0].content[0].text.includes('sk-Z')) : JSON.stringify(second.options).includes('sk-Z');
console.log('credential reaches outbound request:', leaked);
