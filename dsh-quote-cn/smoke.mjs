import * as host from './lib/index.js';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { console.log(`  ✓ ${name}`); pass++; }
  else    { console.log(`  ✗ ${name}  ${detail}`); fail++; }
}

console.log('\n[1] host 导出');
check('apply 是函数', typeof host.apply === 'function');
check('name = quote-cn', host.name === 'quote-cn');
check('inject 含 timer', Array.isArray(host.inject) && host.inject.includes('timer'));
check('Config 存在', host.Config !== undefined);

console.log('\n[2] client ModuleLoader 产物');
const client = readFileSync('lib/client.js', 'utf8');
check('client.js 含 ModuleLoader id', client.includes('window.__ModuleLoader__.load') && client.includes('@zhuyeqi/dsh-quote-cn'));
check('client.js 导出 apply', /exports\.apply\s*=/.test(client) || /exports\["apply"\]/.test(client) || client.includes('exports.apply'));

console.log('\n[3] 纯界面回归守卫：不得注册工具 / prompt section');
const registeredTools = [];
const sections = [];
const injectCalls = [];
const routes = [];
const ctx = {
  timer: { interval: (_fn, ms) => { return () => {}; } },
  effect: (fn, _label) => fn(),
  inject: (deps, cb) => {
    injectCalls.push([...deps]);
    if (deps.includes('tools') || deps.includes('systemPrompt')) {
      cb({
        systemPrompt: { section: (s) => { sections.push(s.name); } },
        tools: { register: (t) => { registeredTools.push(t.name); } },
      });
    }
    if (deps.includes('webServer')) {
      cb({
        webServer: { register: (route) => { routes.push(route.path); return () => {}; } },
        effect: (fn) => fn(),
      });
    }
  },
};
host.apply(ctx, {
  pollIntervalMs: 5000, maxConcurrentFetches: 4, cacheTtlMs: 4000,
  defaultProvider: 'eastmoney',
  premium: { provider: 'longbridge', tokenEnv: 'LONGBRIDGE_TOKEN' },
});
check('未注册任何工具', registeredTools.length === 0, `got: ${registeredTools.join(',')}`);
check('未注入 prompt section', sections.length === 0, `got: ${sections.join(',')}`);
check('唯一注入依赖是 webServer', injectCalls.length === 1 && injectCalls[0].includes('webServer'), JSON.stringify(injectCalls));

console.log('\n[4] HTTP 路由形状（界面数据面保留）');
check('/quote-cn/health', routes.includes('/quote-cn/health'));
check('/quote-cn/snapshot', routes.includes('/quote-cn/snapshot'));
check('/quote-cn/search', routes.includes('/quote-cn/search'));
check('/quote-cn/kline', routes.includes('/quote-cn/kline'));
check('/quote-cn/intraday', routes.includes('/quote-cn/intraday'));

console.log(`\n=== 总计: ${pass} 通过, ${fail} 失败 ===`);
process.exit(fail === 0 ? 0 : 1);
