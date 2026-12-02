#!/usr/bin/env node
/**
 * plugin-showcase.mjs — DSH 插件集自检 / 展示脚本
 *
 * 零依赖（仅 Node 内置模块）、只读：不写文件、不改配置、不联网
 * （`--tests` 会本地执行各插件自带的测试脚本）。
 *
 * 用法：
 *   node scripts/plugin-showcase.mjs               # 静态自检 + 安装状态
 *   node scripts/plugin-showcase.mjs --tests       # 额外运行各插件测试
 *   node scripts/plugin-showcase.mjs --json        # 机器可读输出
 *   node scripts/plugin-showcase.mjs --profile web --no-color
 *
 * 退出码：0 = 全部通过；1 = 存在静态检查失败或（在 --tests 下）测试失败；
 *         2 = 用法错误。
 */
import { readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

// ---------------------------------------------------------------------------
// 能力要点：按包名维护（来源：各插件 README 与 locale/zh.json）
// 未收录的插件回退为 package.json 的 description。
// ---------------------------------------------------------------------------
const CAPABILITIES = {
  '@zhuyeqi/dsh-plugin-orchestrator': [
    '双向联动原生 /plan：Approve 后确定性切换 Executor 模型与思考档位',
    '报错升档自愈：同模型只调 reasoningEffort，保留服务端 KV Cache',
    '遥测熔断器 + 失败码分层冷却，冷却到期放单探针',
    '原生 Subagent 自动选模（Explorer / Executor），含模态与上下文校验',
  ],
  '@zhuyeqi/dsh-plugin-key-guard': [
    '出站把 AI/LLM API Key 脱敏为 <<DSHKEY#n>>，入站本地还原为真实密钥',
    '全出口守卫：fetch / node:http(s) / 思维链翻译 / 工具 URL',
    'redact 模式永久遮蔽，工具只拿到占位符',
    '热路径优化：前缀预筛、预编译顺序检测器、冻结消息 WeakMap 缓存',
  ],
  '@zhuyeqi/dsh-plugin-llm-mmsp': [
    '原生 MMSP 协议：POST {base}/stream 的 SSE UniEvent + GET {base}/models',
    '开箱预置 penguin-go 路由，凭据读 MMSP_API_KEY，模型页可改可删',
    'thinking / tool_call 完整映射，越界工具 id 自动重映射',
    'tsdown 自包含打包，运行时无需外部 node_modules',
  ],
  '@zhuyeqi/dsh-plugin-quote-cn': [
    '设置页「行情」自选面板：指数轮询、30 日迷你走势、分时图与 K 线',
    '模型工具 quote_get / quote_search / quote_kline',
    '多源自动降级：腾讯 → 东财 → 新浪，单一上游挂掉不白屏',
    '预留 premium 付费源适配器（长桥 / 富途 / 通联）',
  ],
  '@zhuyeqi/dsh-plugin-water-reminder': [
    '输入框下方常驻进度条：今日杯数 / 目标 / 下次提醒倒计时',
    '到点右下角浮层提醒，后台标签页联动系统通知',
    'localStorage 按日持久化（water-reminder.v1），跨天自动归零',
  ],
};

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/** 终端显示宽度（CJK 等宽字符按 2 列计） */
function dispWidth(s) {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === 0xfe0f || cp === 0x200d) continue;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function padEndW(s, n) {
  return s + ' '.repeat(Math.max(0, n - dispWidth(s)));
}

function truncateW(s, n) {
  if (dispWidth(s) <= n) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = dispWidth(ch);
    if (w + cw > n - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

/** 按显示宽度折行，最多 maxLines 行，超出部分以 … 收尾 */
function wrapText(s, width, maxLines = 2) {
  const lines = [];
  let cur = '';
  let w = 0;
  for (const ch of s) {
    const cw = dispWidth(ch);
    if (w + cw > width) {
      lines.push(cur);
      if (lines.length === maxLines) {
        lines[maxLines - 1] = truncateW(lines[maxLines - 1], width);
        return lines;
      }
      cur = '';
      w = 0;
    }
    cur += ch;
    w += cw;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

function makePalette(useColor) {
  const wrap = (code) => (s) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
  return {
    dim: wrap('2'),
    bold: wrap('1'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    cyan: wrap('36'),
    gray: wrap('90'),
  };
}

const OK = '✓';
const BAD = '✗';
const WARN = '⚠';
const DOT = '·';

function nowStamp() {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(new Date())
    .replace(/\//g, '-');
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function tryReadJson(file) {
  try {
    return { ok: true, value: readJson(file) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * 递归取目录下最新 mtime（毫秒）；目录不存在返回 0。
 * `skip` 内的目录名与以 . 开头的目录不计入；
 * `exts` 非空时只统计这些扩展名的文件（避免 README / package.json 触发误报）。
 */
async function newestMtime(dir, skip = new Set(), exts = null) {
  let newest = 0;
  async function walk(d) {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || skip.has(e.name)) continue;
      const full = join(d, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        if (exts && !exts.some((x) => e.name.endsWith(x))) continue;
        try {
          const st = await stat(full);
          if (st.mtimeMs > newest) newest = st.mtimeMs;
        } catch {
          /* ignore */
        }
      }
    }
  }
  await walk(dir);
  return newest;
}

/** 源码目录：优先 src/，否则插件根（跳过构建产物与测试） */
function sourceRoot(dir) {
  const src = join(dir, 'src');
  const skip = new Set(['lib', 'dist', 'test', 'tests', 'locale', 'docs', 'scripts', 'out', 'coverage', 'preview']);
  if (existsSync(src)) return { dir: src, skip: new Set() };
  return { dir, skip };
}

/** 参与新鲜度比较的源码扩展名 */
const SOURCE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'];

/**
 * 构建新鲜度检查：逐个产物比较其 sourcemap 记录的源文件 mtime。
 * 无 sourcemap 时退化为「全部源码最新 mtime vs 全部产物最新 mtime」。
 */
async function checkBuildFreshness(entryDir, entryRel) {
  const info = {
    needsBuild: true,
    fresh: null,
    sourceRoot: null,
    sourceTime: 0,
    outputTime: 0,
    newestOutputTime: 0,
    outputFiles: [],
    staleOutputs: [],
    detail: '',
  };

  const libDir = join(entryDir, 'lib');
  if (!existsSync(libDir)) {
    info.detail = '缺少 lib/ 构建产物目录';
    return info;
  }

  const outputs = (await readdir(libDir)).filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
  info.outputFiles = outputs;

  const src = sourceRoot(entryDir);
  info.sourceRoot = src.dir;

  let anyCompared = false;
  let anyStale = false;

  for (const f of outputs) {
    const outPath = join(libDir, f);
    const outTime = (await stat(outPath)).mtimeMs;
    info.newestOutputTime = Math.max(info.newestOutputTime, outTime);

    // sourcemap 优先：能精确知道该产物由哪些源文件生成
    const mapPath = `${outPath}.map`;
    let srcNewest = 0;
    let exact = false;
    if (existsSync(mapPath)) {
      const map = tryReadJson(mapPath);
      if (map.ok && Array.isArray(map.value?.sources) && map.value.sources.length) {
        exact = true;
        for (const s of map.value.sources) {
          const abs = resolve(entryDir, s.replace(/^\.\.\//, ''));
          if (!abs.startsWith(entryDir)) continue;
          try {
            const st = await stat(abs);
            if (st.mtimeMs > srcNewest) srcNewest = st.mtimeMs;
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (!exact) {
      srcNewest = await newestMtime(src.dir, src.skip, SOURCE_EXTS);
    }
    if (srcNewest === 0) continue;
    anyCompared = true;
    info.sourceTime = Math.max(info.sourceTime, srcNewest);
    if (srcNewest > outTime) {
      anyStale = true;
      info.staleOutputs.push({ file: f, sourceTime: srcNewest, outputTime: outTime });
    }
  }

  info.outputTime = info.newestOutputTime;
  if (!anyCompared) {
    info.fresh = null;
    info.detail = '无法比较构建产物新鲜度（找不到源码或产物 mtime）';
  } else {
    info.fresh = !anyStale;
    info.detail = anyStale
      ? `产物 ${info.staleOutputs.map((s) => s.file).join('、')} 早于其源码`
      : '产物不早于其源码';
  }
  return info;
}

function fmtTime(ms) {
  if (!ms) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(new Date(ms))
    .replace(/\//g, '-');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `DSH 插件集自检 / 展示脚本

用法：
  node scripts/plugin-showcase.mjs [options]

选项：
  --profile <name>   检查哪个 DSH profile（默认 web）
  --tests            运行各插件自带测试（默认不跑）
  --json             以 JSON 输出（不输出彩色卡片）
  --no-color         关闭 ANSI 颜色（非 TTY 时自动关闭）
  -h, --help         显示本帮助

退出码：
  0  全部通过
  1  静态检查失败，或 --tests 下有测试失败
  2  用法错误

只读脚本：不写文件、不改配置、不联网。`;

function parseArgs(argv) {
  const opts = { profile: 'web', tests: false, json: false, color: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--tests') opts.tests = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-color') opts.color = false;
    else if (a === '--color') opts.color = true;
    else if (a === '--profile') {
      const v = argv[++i];
      if (!v) throw new UsageError('--profile 需要一个值');
      opts.profile = v;
    } else if (a.startsWith('--profile=')) {
      opts.profile = a.slice('--profile='.length);
    } else {
      throw new UsageError(`未知参数：${a}`);
    }
  }
  return opts;
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// 插件发现与检查
// ---------------------------------------------------------------------------

function discoverPluginDirs(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && e.name.startsWith('dsh-plugin-'))
    .map((e) => e.name)
    .sort()
    .map((name) => ({ dirName: name, dir: join(root, name) }));
}

function resolveEntry(dir, pkg) {
  let rel = pkg.main;
  if (!rel && pkg.exports) {
    const dot = typeof pkg.exports === 'string' ? pkg.exports : pkg.exports['.'];
    if (typeof dot === 'string') rel = dot;
    else if (dot && typeof dot === 'object') {
      const imp = dot.import || dot.default || dot.require;
      if (typeof imp === 'string') rel = imp;
    }
  }
  if (!rel) rel = './index.js';
  const abs = resolve(dir, rel);
  return { rel: rel.replace(/^\.\//, ''), abs, exists: existsSync(abs) };
}

function parsePatchYaml(text) {
  const ids = [...text.matchAll(/^\s*-\s*id:\s*([^\s#]+)/gm)].map((m) => m[1]);
  const names = [...text.matchAll(/^\s*name:\s*['"]?([^'"\s#]+)['"]?/gm)].map((m) => m[1]);
  return { ids, names };
}

function profileDirs(profile) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return {
    dshHome: home,
    profileDir: join(home, 'profiles', profile),
    sharedModules: join(home, 'profiles', 'node_modules'),
  };
}

function checkInstall(plugin, paths) {
  const { profileDir, sharedModules } = paths;
  const result = {
    profile: plugin.profile || 'web',
    profileDir,
    bundles: false,
    dependency: null,
    linkTarget: null,
    linkOk: null,
    nodeModulesPath: null,
    state: 'unknown',
    hint: null,
  };

  if (!existsSync(profileDir)) {
    result.state = 'no-profile';
    return result;
  }

  const pkgPath = join(profileDir, 'package.json');
  const parsed = existsSync(pkgPath) ? tryReadJson(pkgPath) : { ok: false, error: 'package.json 不存在' };
  if (!parsed.ok) {
    result.state = 'no-profile-json';
    return result;
  }

  const pkg = parsed.value;
  const bundles = pkg?.dsh?.profile?.bundles ?? [];
  result.bundles = bundles.includes(plugin.pkgName);
  result.dependency = pkg?.dependencies?.[plugin.pkgName] ?? null;

  const scoped = plugin.pkgName.split('/');
  const candidates = [join(profileDir, 'node_modules', ...scoped), join(sharedModules, ...scoped)];
  for (const c of candidates) {
    if (existsSync(c)) {
      result.nodeModulesPath = c;
      break;
    }
  }

  if (result.nodeModulesPath) {
    try {
      const real = realpathSync(result.nodeModulesPath);
      result.linkTarget = real;
      const expected = realpathSync(plugin.dir);
      result.linkOk = real === expected;
    } catch (err) {
      result.linkOk = false;
      result.linkTarget = `<无法解析：${err.message}>`;
    }
  }

  if (result.bundles && result.linkOk) result.state = 'installed';
  else if (result.bundles && result.linkOk === false) result.state = 'wrong-target';
  else if (result.bundles && result.dependency === null && !result.nodeModulesPath) result.state = 'broken';
  else if (!result.bundles) result.state = 'not-installed';
  else result.state = 'partial';

  if (result.state !== 'installed') {
    result.hint = `dsh plugin --profile ${plugin.profile} add ./${plugin.dirName}`;
  }
  return result;
}

async function inspectPlugin(entry, opts, paths) {
  const card = {
    dirName: entry.dirName,
    dir: entry.dir,
    pkgName: entry.dirName,
    version: '—',
    description: '',
    title: entry.dirName,
    capabilities: [],
    entry: null,
    checks: [],
    warnings: [],
    install: null,
    tests: { status: 'skipped', commands: [], detail: '' },
    ok: true,
  };

  const pkgPath = join(entry.dir, 'package.json');
  if (!existsSync(pkgPath)) {
    card.checks.push({ level: 'fail', text: '缺少 package.json，无法识别插件' });
    card.ok = false;
    return card;
  }

  const parsed = tryReadJson(pkgPath);
  if (!parsed.ok) {
    card.checks.push({ level: 'fail', text: `package.json 解析失败：${parsed.error}` });
    card.ok = false;
    return card;
  }

  const pkg = parsed.value;
  card.pkg = pkg;
  card.pkgName = pkg.name || entry.dirName;
  card.version = pkg.version || '—';
  card.description = pkg.description || '';
  card.profile = opts.profile;

  // locale/zh.json 的 meta 标题与描述
  const zhPath = join(entry.dir, 'locale', 'zh.json');
  if (existsSync(zhPath)) {
    const zh = tryReadJson(zhPath);
    if (zh.ok && zh.value?.meta) {
      card.title = zh.value.meta.title || card.title;
      if (zh.value.meta.description) card.description = zh.value.meta.description;
    }
  }

  card.capabilities = CAPABILITIES[card.pkgName] || (card.description ? [card.description] : []);

  // ---- 静态检查 ----
  const add = (level, text, hint) => card.checks.push({ level, text, hint });

  if (!pkg.name || !pkg.version) {
    add('fail', 'package.json 缺少 name 或 version');
  } else {
    add('ok', `package.json 合法（${pkg.name}@${pkg.version}）`);
  }

  // cordis.patch.yml
  const patchPath = join(entry.dir, 'cordis.patch.yml');
  if (!existsSync(patchPath)) {
    add('fail', '缺少 cordis.patch.yml（bundle 层不会插入任何行）');
  } else {
    const text = readFileSync(patchPath, 'utf8');
    const { ids, names } = parsePatchYaml(text);
    const declaresSelf = names.includes(pkg.name);
    if (!declaresSelf) {
      add('fail', `cordis.patch.yml 未声明 name: '${pkg.name}'`, '在 insert 块中补齐 name 字段');
    } else if (ids.length === 0) {
      add('warn', 'cordis.patch.yml 有 name 但没有 id');
    } else {
      add('ok', `cordis.patch.yml 插入 ${ids.join(' / ')}`);
    }
    if (!pkg?.dsh?.bundle?.patch) {
      add('warn', 'package.json 未声明 dsh.bundle.patch，可能只在手动 patch 时生效');
    }
  }

  // 插件元信息文件
  const wantFiles = [
    ['icon.svg', '插件图标'],
    ['locale/zh.json', '中文元信息'],
    ['locale/en.json', '英文元信息'],
    ['README.md', '说明文档'],
  ];
  const missing = wantFiles.filter(([f]) => !existsSync(join(entry.dir, f))).map(([f]) => f);
  if (missing.length === 0) {
    add('ok', '图标 / 双语 locale / README 齐全');
  } else {
    add('warn', `缺少 ${missing.join('、')}`, '插件管理页会缺图标或元信息');
  }

  // 入口文件
  const entryInfo = resolveEntry(entry.dir, pkg);
  card.entry = entryInfo.rel;
  if (entryInfo.exists) {
    add('ok', `入口 ${entryInfo.rel} 存在`);
  } else {
    add('fail', `入口 ${entryInfo.rel} 不存在（加载即失败）`, '检查 main / exports 字段或先构建');
  }

  // 构建新鲜度：入口在 lib/ 下才检查
  let buildInfo = { needsBuild: false, fresh: null, sourceTime: 0, outputTime: 0 };
  if (entryInfo.rel.startsWith('lib/')) {
    buildInfo = await checkBuildFreshness(entry.dir, entryInfo.rel);
    if (buildInfo.fresh === null) {
      add('warn', buildInfo.detail || '无法比较构建产物新鲜度');
    } else if (buildInfo.fresh) {
      add('ok', `构建产物不早于源码（${buildInfo.outputFiles.join('、')}）`);
    } else {
      for (const s of buildInfo.staleOutputs) {
        card.warnings.push(
          `构建产物 ${s.file} 早于其源码：源码 ${fmtTime(s.sourceTime)} > 产物 ${fmtTime(s.outputTime)}`,
        );
      }
      add(
        'warn',
        `构建产物可能过期（${buildInfo.staleOutputs.map((s) => s.file).join('、')}）`,
        '重跑 pnpm run bundle 后重启 dsh web',
      );
    }
  } else {
    add('ok', '纯 JS 插件，无需构建');
  }
  card.build = buildInfo;

  // 测试能力
  const tests = discoverTests(entry.dir, pkg);
  card.tests.commands = tests;

  // 安装状态
  card.install = checkInstall(card, paths);

  card.ok = card.checks.every((c) => c.level !== 'fail');
  return card;
}

function discoverTests(dir, pkg) {
  const cmds = [];
  const testScript = pkg?.scripts?.test;
  if (typeof testScript === 'string' && testScript.trim()) {
    cmds.push(testScript.trim());
    return cmds;
  }
  if (existsSync(join(dir, 'test', 'run-tests.mjs'))) {
    cmds.push('node test/run-tests.mjs');
    return cmds;
  }
  const smokes = discoverSmokes(dir);
  cmds.push(...smokes);
  return cmds;
}

function discoverSmokes(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && /^smoke.*\.mjs$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .map((n) => `node ${n}`);
}

/** 从测试输出里挑出最有信息量的几行：优先含 Error 的行，其次末尾行 */
function testTail(out, max = 3) {
  const lines = out.split('\n').filter((l) => l.trim());
  if (!lines.length) return '';
  const errIdx = lines.findIndex((l) => /(Error|错误|失败|FAIL|not ok)/.test(l));
  if (errIdx >= 0) {
    const picked = lines
      .slice(errIdx, errIdx + 2)
      .map((l) => l.trim())
      .filter((l) => l && !/^[\s^~]+$/.test(l));
    if (picked.length) return picked.join(' ⏎ ');
  }
  return lines.slice(-max).map((l) => l.trim()).join(' ⏎ ');
}

function runTests(card, timeoutMs = 120_000) {
  if (!card.tests.commands.length) {
    card.tests.status = 'none';
    card.tests.detail = '无测试脚本';
    return;
  }
  const results = [];
  for (const cmd of card.tests.commands) {
    const [bin, ...args] = cmd.split(/\s+/);
    const r = spawnSync(bin, args, {
      cwd: card.dir,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    const timedOut = r.error && r.error.code === 'ETIMEDOUT';
    const code = timedOut ? 'timeout' : r.status === 0 ? 'pass' : 'fail';
    results.push({
      cmd,
      code,
      exit: r.status,
      tail: testTail(out),
    });
  }
  const failed = results.filter((r) => r.code !== 'pass');
  card.tests.results = results;
  card.tests.status = failed.length === 0 ? 'pass' : 'fail';
  card.tests.detail =
    failed.length === 0
      ? `${results.length} 个测试命令全部通过`
      : `${failed.length}/${results.length} 个测试命令失败`;
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function renderText(cards, ctx) {
  const { c, opts, paths, totals } = ctx;
  const lines = [];
  const push = (s = '') => lines.push(s);
  const width = 96;

  push(c.cyan('═'.repeat(width)));
  push(c.bold(`  DSH 插件集自检 ${c.gray(DOT)} ${nowStamp()} (Asia/Shanghai)`));
  push(c.cyan('═'.repeat(width)));
  push();
  push(`  我是 DeepSeek Harness 里的编码智能体，当前工作区 ${c.bold(c.cyan(ctx.repoRoot))}`);
  push(`  这里承载 DSH 社区插件集合：多模型编排 ${c.gray(DOT)} 密钥守卫 ${c.gray(DOT)} MMSP 适配 ${c.gray(DOT)} A股行情 ${c.gray(DOT)} 喝水提醒`);
  push(`  共发现 ${c.bold(String(cards.length))} 个插件目录，检查 profile ${c.bold(opts.profile)}（${paths.profileDir}）`);
  push();

  cards.forEach((card, i) => {
    const idx = `[${i + 1}/${cards.length}]`;
    const statusBadge = card.ok ? c.green(`${OK} 静态通过`) : c.red(`${BAD} 静态失败`);
    push(`${c.gray(idx)} ${c.bold(card.title)}  ${c.cyan(card.pkgName)}  ${c.gray('v' + card.version)}`);
    if (card.description) {
      const descLines = wrapText(card.description, width - 13, 2);
      descLines.forEach((line, k) => {
        const lead = k === 0 ? c.gray('简介') : '    ';
        push(`     ${lead}  ${line}`);
      });
    }
    if (card.capabilities.length) {
      card.capabilities.forEach((cap, k) => {
        const lead = k === 0 ? c.gray('能力') : '    ';
        push(`     ${lead}  ${c.gray(DOT)} ${cap}`);
      });
    }

    // 自检
    const oks = card.checks.filter((x) => x.level === 'ok').length;
    const warns = card.checks.filter((x) => x.level === 'warn');
    const fails = card.checks.filter((x) => x.level === 'fail');
    push(`     ${c.gray('自检')}  ${statusBadge}  ${c.gray(`(${oks} 项通过 / ${warns.length} 项警告 / ${fails.length} 项失败)`)}`);
    for (const f of fails) {
      push(`           ${c.red(BAD)} ${f.text}${f.hint ? c.gray(`  → ${f.hint}`) : ''}`);
    }
    for (const w of warns) {
      push(`           ${c.yellow(WARN)} ${w.text}${w.hint ? c.gray(`  → ${w.hint}`) : ''}`);
    }

    // 安装
    push(`     ${c.gray('安装')}  ${renderInstall(card.install, c)}`);

    // 测试
    if (card.tests.status === 'skipped') {
      push(`     ${c.gray('测试')}  ${c.gray('未运行（加 --tests 执行）')}`);
    } else if (card.tests.status === 'none') {
      push(`     ${c.gray('测试')}  ${c.gray(card.tests.detail)}`);
    } else if (card.tests.status === 'pass') {
      push(`     ${c.gray('测试')}  ${c.green(OK + ' ' + card.tests.detail)}`);
      for (const r of card.tests.results || []) {
        push(`           ${c.gray(DOT)} ${c.gray(r.cmd)}  ${c.gray(r.tail ? truncateW(r.tail, 60) : '')}`);
      }
    } else {
      push(`     ${c.gray('测试')}  ${c.red(BAD + ' ' + card.tests.detail)}`);
      for (const r of card.tests.results || []) {
        const mark = r.code === 'pass' ? c.green(OK) : c.red(BAD);
        push(`           ${mark} ${r.cmd}${r.code === 'pass' ? '' : c.gray(`（exit ${r.exit ?? r.code}）`)}`);
        if (r.code !== 'pass' && r.tail) push(`             ${c.red(truncateW(r.tail, width - 14))}`);
      }
    }
    push();
  });

  // 汇总
  push(c.cyan('─'.repeat(width)));
  push(c.bold('  汇总'));
  push();

  const headers = ['插件', '版本', '静态检查', '安装', '测试'];
  const rows = cards.map((card) => [
    truncateW(card.title, 16),
    card.version,
    card.ok ? '通过' : '失败',
    installLabel(card.install),
    testLabel(card.tests),
  ]);

  const widths = headers.map((h, i) =>
    Math.max(dispWidth(h) + 2, ...rows.map((r) => dispWidth(r[i]) + 2)),
  );

  const fmtRow = (cells, paint) =>
    '  ' +
    cells
      .map((cell, i) => padEndW(paint ? paint(cell, i) : cell, widths[i]))
      .join('')
      .trimEnd();

  push(c.gray(fmtRow(headers, (_v, i) => c.gray(_v))));
  for (const r of rows) {
    push(
      fmtRow(r, (val, i) => {
        if (i === 2) return val === '通过' ? c.green(val) : c.red(val);
        if (i === 3) return val.startsWith('已安装') ? c.green(val) : val.startsWith('未安装') ? c.yellow(val) : c.gray(val);
        if (i === 4) return val.startsWith('通过') ? c.green(val) : val.startsWith('失败') ? c.red(val) : c.gray(val);
        return val;
      }),
    );
  }

  push();
  push(`  ${c.bold('结论')}：${ctx.totals.summary}`);
  push();
  if (ctx.totals.exitCode === 0) {
    push(c.green('  ' + OK + ' 自检通过'));
  } else {
    push(c.red(`  ${BAD} 存在失败项，退出码 1`));
  }
  push();

  return lines.join('\n');
}

function installLabel(install) {
  switch (install?.state) {
    case 'installed':
      return '已安装（link 正确）';
    case 'wrong-target':
      return '软链指向错误';
    case 'not-installed':
      return '未安装';
    case 'broken':
      return '已登记但缺包';
    case 'partial':
      return '部分登记';
    case 'no-profile':
      return '无此 profile';
    case 'no-profile-json':
      return 'profile 无 package.json';
    default:
      return '未知';
  }
}

function testLabel(tests) {
  switch (tests?.status) {
    case 'pass':
      return '通过';
    case 'fail':
      return '失败';
    case 'none':
      return '无测试';
    default:
      return '未运行';
  }
}

function renderInstall(install, c) {
  if (!install) return c.gray('未知');
  const parts = [];
  if (install.state === 'installed') {
    parts.push(c.green(`${OK} 已安装`));
    parts.push(c.gray(`link: ${install.linkTarget}`));
  } else if (install.state === 'wrong-target') {
    parts.push(c.red(`${BAD} 软链指向 ${install.linkTarget}`));
  } else if (install.state === 'no-profile') {
    parts.push(c.gray(`${WARN} 未找到 profile 目录 ${install.profileDir}`));
  } else if (install.state === 'not-installed') {
    parts.push(c.yellow(`${WARN} 未安装到 profile ${install.profile}`));
  } else if (install.state === 'broken') {
    parts.push(c.red(`${BAD} package.json 已登记但 node_modules 缺包`));
  } else if (install.state === 'partial') {
    parts.push(c.yellow(`${WARN} 仅部分登记（bundles / 依赖不一致）`));
  } else {
    parts.push(c.gray(`${WARN} ${install.state}`));
  }
  if (install.hint && install.state !== 'installed') {
    parts.push(c.gray(`→ ${install.hint}`));
  }
  return parts.join('  ');
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`参数错误：${err.message}\n`);
      console.error(USAGE);
      process.exit(2);
    }
    throw err;
  }

  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const useColor = opts.color ?? (process.stdout.isTTY && !process.env.NO_COLOR && !opts.json);
  const c = makePalette(useColor);
  const paths = profileDirs(opts.profile);

  const dirs = discoverPluginDirs(REPO_ROOT);
  if (dirs.length === 0) {
    console.error(`在 ${REPO_ROOT} 下没有找到 dsh-plugin-* 目录`);
    return 1;
  }

  const cards = [];
  for (const entry of dirs) {
    cards.push(await inspectPlugin(entry, opts, paths));
  }

  let testFailures = 0;
  if (opts.tests) {
    for (const card of cards) {
      if (!card.tests.commands?.length) {
        card.tests.status = 'none';
        card.tests.detail = '无测试脚本';
        continue;
      }
      if (!opts.json) process.stderr.write(`  运行测试：${card.pkgName} …\n`);
      runTests(card);
      if (card.tests.status === 'fail') testFailures++;
    }
  }

  const staticFailures = cards.filter((x) => !x.ok).length;
  const staticWarnings = cards.reduce(
    (n, x) => n + x.checks.filter((k) => k.level === 'warn').length,
    0,
  );

  const totals = {
    plugins: cards.length,
    staticOk: cards.length - staticFailures,
    staticFailures,
    staticWarnings,
    installed: cards.filter((x) => x.install?.state === 'installed').length,
    testsRun: opts.tests,
    testFailures,
    exitCode: staticFailures > 0 || (opts.tests && testFailures > 0) ? 1 : 0,
  };
  totals.summary =
    `静态检查 ${totals.staticOk}/${totals.plugins} 通过` +
    (staticWarnings ? `，${staticWarnings} 项警告` : '') +
    `；已安装 ${totals.installed}/${totals.plugins}` +
    (opts.tests
      ? `；测试 ${cards.length - testFailures - cards.filter((x) => x.tests.status === 'none').length} 通过 / ${testFailures} 失败 / ${cards.filter((x) => x.tests.status === 'none').length} 无套件`
      : '；测试未运行');

  if (opts.json) {
    const payload = {
      generatedAt: new Date().toISOString(),
      repoRoot: REPO_ROOT,
      profile: opts.profile,
      dshHome: paths.dshHome,
      totals,
      plugins: cards.map((card) => ({
        dirName: card.dirName,
        dir: card.dir,
        name: card.pkgName,
        title: card.title,
        version: card.version,
        description: card.description,
        capabilities: card.capabilities,
        entry: card.entry,
        build: card.build,
        checks: card.checks,
        warnings: card.warnings,
        ok: card.ok,
        install: card.install
          ? {
              state: card.install.state,
              bundles: card.install.bundles,
              dependency: card.install.dependency,
              linkTarget: card.install.linkTarget,
              linkOk: card.install.linkOk,
              hint: card.install.hint,
            }
          : null,
        tests: {
          status: card.tests.status,
          commands: card.tests.commands,
          detail: card.tests.detail,
          results: card.tests.results ?? null,
        },
      })),
    };
    console.log(JSON.stringify(payload, null, 2));
    return totals.exitCode;
  }

  console.log(renderText(cards, { c, opts, paths, totals, repoRoot: REPO_ROOT }));
  return totals.exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('自检脚本异常：', err);
    process.exit(1);
  });
