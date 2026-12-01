import { createKeyGuard as fixed } from '/Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-key-guard/engine.js';
import { createKeyGuard as v040 } from './engine-040.mjs';

const PARTS = ['sk-','sk-ant-','AKIA','AIza','ghp_','ghu_','github_pat_','xoxb-','xoxp-','glpat-','hf_','r8_',
  'a','B','c','D','e','F','0','9','-','_','.','/',':',' ','\n','<','>','#','=','"',"'",'\t','é','中'];
const rnd=(n)=>{let s='';for(let i=0;i<n;i++)s+=PARTS[Math.floor(Math.random()*PARTS.length)];return s;};
const norm=(s)=>s.replace(/<<DSHKEY#\d+>>/g,'<<PH>>');
let n=30000, diffs=0, worse=0, first=[];
for (let i=0;i<n;i++){
  const text = rnd(10+Math.floor(Math.random()*50));
  const a = fixed({}).maskText(text,new Set()), b = v040({}).maskText(text,new Set());
  if (norm(a)!==norm(b)) { diffs++; if(first.length<5) first.push({text:text.slice(0,60)}); }
  const strip=(s)=>s.replace(/<<DSHKEY#\d+>>/g,'');
  if (strip(a).length > strip(b).length) worse++;
}
console.log(`${n} 条随机语料：与 v0.4.0 掩码差异 ${diffs}，修复版少遮蔽 ${worse}`);
// exactKeys / 自定义 pattern 组合同样要一致
for (const cfg of [{exactKeys:['MYCORP-abcdef12']},{patterns:['TEAM_\\d{2}_[A-F0-9]{8}']},{mode:'redact'}]) {
  let d=0;
  for (let i=0;i<3000;i++){
    const text = 'MYCORP-abcdef12 TEAM_07_AB12CD34 ' + rnd(30);
    if (norm(fixed(cfg).maskText(text,new Set())) !== norm(v040(cfg).maskText(text,new Set()))) d++;
  }
  console.log(`config ${JSON.stringify(cfg)}: 差异 ${d}`);
}
