/**
 * Read-only / side-effect tool guardrail for Plan / Plan-Review phases and read-only Workers.
 *
 * Enforcement modes:
 * - `strict` (recommended default): Fail-Closed allowlist gate — only explicitly allowlisted
 *   read-only tools and side-effect-free shell inspection commands are permitted.
 * - `guarded`: Best-effort anti-footgun guardrail (NOT a hard security boundary). Blocks known
 *   write/edit/delete tools, mutating HTTP/SQL/MCP calls, mutating shell/CLI flags & wrappers,
 *   and mutating inline scripts while permitting legitimate read-only inspection probes
 *   (e.g. `node -e` / `"$DSH_NODE_EXECUTABLE"` probes, `jq`, `gh pr view`, `docker logs`).
 *
 * Paired with DSH's monotonic `ctx.tools.guard()` so downstream plugins cannot flip deny -> allow.
 * For untrusted code isolation, always pair with OS-level sandboxing / DSH permission rules.
 *
 * @module dsh-plugin-orchestrator/plan-gate
 */

const READONLY_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'fs_read',
  'read',
  'list_dir',
  'list_directory',
  'ls',
  'glob',
  'find_by_name',
  'find_files',
  'grep',
  'grep_search',
  'ripgrep',
  'search',
  'search_files',
  'search_web',
  'web_search',
  'read_url',
  'read_url_content',
  'quote_get',
  'quote_search',
  'quote_kline',
  'ask_question',
  'ask_user',
  'user_question',
  'todo_read',
  'list_tasks',
  'orchestrator_handoff_to_executor',
  'orchestrator_escalate_to_planner',
  'orchestrator_dispatch_workers',
  'orchestrator_manage_workers',
]);

const MUTATING_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'edit',
  'multi_edit',
  'replace_in_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'copy_file',
  'mkdir',
  'make_dir',
  'create_directory',
  'apply_patch',
  'patch_file',
  'notebook_edit',
  'fs_write',
  'fs_edit',
  'fs_delete',
  'str_replace_editor',
  'terminal_open',
  'open_terminal',
  'create_terminal',
  'spawn_terminal',
  'pty_open',
]);

const MUTATING_TOOL_NAME_RE = /(?:^|[._:/-])(write|edit|create|delete|remove|rm|drop|insert|update|upsert|put|post|patch|publish|deploy|send|merge|close|apply|rename|move|mkdir|append|overwrite|truncate|destroy|kill|set|exec|eval|spawn|open|mutate|mutation)(?:$|[._:/-])/i;

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'terminal',
  'run_command',
  'exec_command',
  'execute_command',
  'run_shell',
  'sh',
  'zsh',
  'cmd',
  'powershell',
]);

const FETCH_TOOLS = new Set(['web_fetch', 'http_fetch', 'fetch_url']);
const CODE_TOOLS = new Set(['run_code', 'eval_code', 'execute_code']);

// Strictly side-effect-free binaries (NOTE: `env`, `awk`, `sort`, `sed`, `find`, `git`, `xargs`
// are intentionally NOT here because they have command-execution or output-file flags and are
// audited by dedicated handlers below).
const SAFE_SHELL_CMDS = new Set([
  'ls', 'll', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'tree', 'du', 'df',
  'realpath', 'dirname', 'basename', 'pwd', 'which', 'type', 'echo', 'printf',
  'printenv', 'uname', 'date', 'id', 'whoami', 'rg', 'grep', 'egrep',
  'fgrep', 'ag', 'fd', 'uniq', 'cut', 'tr', 'diff', 'comm',
  'jq', 'yq', 'true', 'false', 'test', '[', 'readlink', 'md5', 'shasum', 'sha256sum',
]);

const ALWAYS_MUTATING_SHELL_CMDS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'chmod', 'chown', 'chgrp', 'touch', 'mkdir',
  'ln', 'unlink', 'truncate', 'install', 'patch', 'shred', 'mkfifo', 'mknod',
  'kill', 'pkill', 'killall', 'reboot', 'shutdown', 'halt', 'passwd', 'useradd', 'userdel',
  'eval', 'exec', 'source', '.', 'sh', 'bash', 'zsh', 'dash', 'fish', 'csh', 'tcsh',
]);

const READONLY_GIT_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree',
  'cat-file', 'blame', 'shortlog', 'describe', 'merge-base', 'grep', 'reflog',
  'rev-list', 'count-objects', 'check-ignore', 'symbolic-ref', 'for-each-ref',
]);

const PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'brew', 'cargo', 'apt', 'apt-get', 'yum', 'dnf']);
const READONLY_PKG_SUBCMDS = new Set([
  'list', 'ls', 'll', 'la', 'why', 'view', 'info', 'show', 'outdated', 'audit', 'licenses',
  'root', 'bin', 'prefix', 'help', 'search', 'doctor', 'config', 'explain', 'query', 'fund',
  'show-config', 'freeze', 'check',
]);

const MUTATING_DOCKER_SUBCMDS = new Set([
  'run', 'exec', 'rm', 'rmi', 'stop', 'kill', 'start', 'restart', 'pause',
  'unpause', 'build', 'push', 'pull', 'prune', 'cp', 'commit', 'tag', 'create', 'rename',
]);

const READONLY_COMPOSE_SUBCMDS = new Set([
  'ps', 'logs', 'config', 'ls', 'images', 'top', 'port', 'version', 'events',
]);

const MUTATING_KUBECTL_SUBCMDS = new Set([
  'apply', 'create', 'delete', 'edit', 'patch', 'replace', 'scale', 'autoscale',
  'rollout', 'cordon', 'uncordon', 'drain', 'taint', 'label', 'annotate', 'exec', 'cp', 'set', 'run',
]);

const MUTATING_SCRIPT_PATTERNS = [
  { re: /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rm(?:Sync)?|rmdir(?:Sync)?|unlink(?:Sync)?|mkdir(?:Sync)?|rename(?:Sync)?|copyFile(?:Sync)?|cp(?:Sync)?|chmod(?:Sync)?|chown(?:Sync)?|truncate(?:Sync)?|utimes(?:Sync)?|symlink(?:Sync)?|link(?:Sync)?|createWriteStream)\s*\(/, label: 'filesystem write API' },
  { re: /\b(?:Deno\.(?:write\w*|remove|mkdir|rename|chmod|chown|symlink|truncate)|Bun\.write|process\.kill)\b/, label: 'runtime mutation/process API' },
  { re: /\b(?:open|openSync|fopen)\s*\([^)]*,\s*(?:mode\s*=\s*)?['"`][rbtu]*[wax+]/i, label: 'file open in write mode' },
  { re: /\bfetch\s*\([^)]*method\s*:\s*['"`]\s*(?:POST|PUT|PATCH|DELETE)\s*['"`]/i, label: 'mutating HTTP fetch' },
  { re: /\b(?:os\.remove|os\.unlink|os\.rmdir|os\.removedirs|os\.rename|os\.replace|os\.makedirs|os\.mkdir|os\.chmod|os\.chown|os\.popen|os\.system|os\.spawn\w*|os\.exec\w*|pty\.spawn|shutil\.(?:rmtree|move|copy\w*|chown|make_archive|unpack_archive)|subprocess\.\w+)\s*\(/, label: 'Python filesystem/process mutation API' },
  { re: /\.(?:touch|unlink|rmdir|mkdir|rename|replace|chmod|symlink_to|hardlink_to|write_text|write_bytes)\s*\(/, label: 'Path write/mutation API' },
  { re: /\b(?:execSync|execFileSync|spawnSync|child_process)\b/, label: 'subprocess execution inside inline script' },
  { re: /\b(?:File\.write|File\.delete|FileUtils\.rm|FileUtils\.mv|FileUtils\.cp|FileUtils\.mkdir|File\.open\s*\([^)]*['"`][wax+]|IO\.popen|Open3\.|Kernel\.system)\b/, label: 'Ruby filesystem/process mutation API' },
  { re: /\b(?:system|exec)\s*[\(\s'"]/, label: 'shell execution inside inline script', langs: ['perl', 'ruby'] },
  { re: /\bopen\s*(?:\(\s*[^)]*,\s*['"`]\s*(?:>>?|\+>|[\|]|-\|)|\w+\s*,\s*['"`]\s*(?:>>?|\+>|[\|]))/i, label: 'Perl write/pipe file open', langs: ['perl'] },
  { re: /\b(?:unlink|rename|mkdir|rmdir|chmod|chown|symlink|truncate)\b/, label: 'filesystem mutation call', langs: ['perl'] },
  { re: /`[^`]+`|\bqx\s*[^\s]/, label: 'backtick/qx command execution', langs: ['perl', 'ruby'] },
];

function auditScriptBodyReadOnly(script, { lang = 'generic' } = {}) {
  if (typeof script !== 'string') return { allowed: true };
  for (const { re, label, langs } of MUTATING_SCRIPT_PATTERNS) {
    if (langs && !langs.includes(lang)) continue;
    if (re.test(script)) {
      return { allowed: false, reason: `inline script calls ${label}` };
    }
  }
  return { allowed: true };
}

/**
 * Inspect a `>` redirection at index `i` in `command`.
 * Harmless null/fd redirections (`>/dev/null`, `2>/dev/null`, `&>/dev/null`, `2>&1`, `1>&2`)
 * are allowed and skipped; real file redirections are rejected.
 */
function inspectRedirection(command, idx, currentBuf) {
  let end = idx + 1;
  if (command[end] === '>' || command[end] === '|') end += 1; // >> or >|
  while (end < command.length && (command[end] === ' ' || command[end] === '\t')) end += 1;

  // Read target token until delimiter (handle fd dup like >&1 / >&2 before stopping on &)
  let targetEnd = end;
  if (command[targetEnd] === '&' && /[0-9]/.test(command[targetEnd + 1] ?? '')) {
    targetEnd += 2;
  } else {
    while (targetEnd < command.length && !/[\s;|&)]/.test(command[targetEnd])) {
      targetEnd += 1;
    }
  }
  const target = command.slice(end, targetEnd);
  const harmless = target === '/dev/null' || target === '&1' || target === '&2';
  if (!harmless) {
    return { harmless: false, reason: `shell output redirection to "${target || 'file'}" is not allowed in read-only mode` };
  }

  // Strip an immediately preceding fd prefix like `2` or `&` (e.g. `2>/dev/null`, `&>/dev/null`)
  let trimmedCurrent = currentBuf;
  if (/(?:^|\s)[012&]$/.test(trimmedCurrent)) {
    trimmedCurrent = trimmedCurrent.slice(0, -1);
  }
  return { harmless: true, nextIndex: targetEnd - 1, trimmedCurrent };
}

/**
 * Extract balanced `$(...)` content starting at index `startIdx` (pointing at `$`).
 */
function extractCommandSubstitution(command, startIdx) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = startIdx + 1; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { ok: true, inner: command.slice(startIdx + 2, i), endIndex: i };
      }
    }
  }
  return { ok: false };
}

/**
 * Split a shell command into pipeline/list segments while respecting quotes.
 * Detects unquoted file redirections, background `&`, and command substitutions.
 */
function splitShellSegments(command, { allowSubshells = false } = {}) {
  const segments = [];
  const subshells = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1] ?? '';

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '$' && next === '(') {
        if (!allowSubshells) {
          return { ok: false, reason: 'shell command substitution is not allowed in strict read-only mode' };
        }
        const sub = extractCommandSubstitution(command, i);
        if (!sub.ok) return { ok: false, reason: 'unterminated command substitution' };
        subshells.push(sub.inner);
        current += command.slice(i, sub.endIndex + 1);
        i = sub.endIndex;
        continue;
      } else if (quote === '"' && ch === '`') {
        return { ok: false, reason: 'backtick command substitution is not allowed in read-only mode' };
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    // Output redirection (allow harmless >/dev/null, 2>/dev/null, &>/dev/null, 2>&1)
    if (ch === '>') {
      const redir = inspectRedirection(command, i, current);
      if (!redir.harmless) return { ok: false, reason: redir.reason };
      current = redir.trimmedCurrent;
      i = redir.nextIndex;
      continue;
    }
    if (ch === '<' && next === '(') {
      return { ok: false, reason: 'process substitution <(...) is not allowed in read-only mode' };
    }
    if (ch === '$' && next === '(') {
      if (!allowSubshells) {
        return { ok: false, reason: 'shell command substitution is not allowed in strict read-only mode' };
      }
      const sub = extractCommandSubstitution(command, i);
      if (!sub.ok) return { ok: false, reason: 'unterminated command substitution' };
      subshells.push(sub.inner);
      current += command.slice(i, sub.endIndex + 1);
      i = sub.endIndex;
      continue;
    }
    if (ch === '`') {
      return { ok: false, reason: 'backtick command substitution is not allowed in read-only mode' };
    }

    // Segment separators: &&, ||, ;, |, newline
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&' && next === '>') {
      const redir = inspectRedirection(command, i + 1, `${current}&`);
      if (!redir.harmless) return { ok: false, reason: redir.reason };
      current = redir.trimmedCurrent;
      i = redir.nextIndex;
      continue;
    }
    if (ch === '&') {
      return { ok: false, reason: 'background shell execution (&) is not allowed in read-only mode' };
    }
    if (ch === '|' || ch === ';' || ch === '\n') {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }

  if (quote) {
    return { ok: false, reason: 'unterminated shell quote cannot be verified as read-only' };
  }
  if (current.trim()) segments.push(current.trim());
  return { ok: true, segments: segments.filter(Boolean), subshells };
}

function tokenizeSegment(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function auditGitSegment(args) {
  let i = 0;
  while (i < args.length) {
    const tok = args[i];
    // `-c` / `--config-env` can inject arbitrary shell execution (e.g. `alias.status=!...`,
    // `core.fsmonitor`, `core.sshCommand`, `diff.external`). Always deny in read-only mode.
    if (tok === '-c' || tok.startsWith('-c') && tok.length > 2 && !tok.startsWith('--')
      || tok === '--config-env' || tok.startsWith('--config-env=')) {
      return { allowed: false, reason: 'git -c/--config-env can inject shell commands (e.g. alias.*=!)' };
    }
    if (tok === '-C' || tok === '--git-dir' || tok === '--work-tree') {
      i += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      i += 1;
      continue;
    }
    const sub = tok;
    const rest = args.slice(i + 1);

    // Block output-file flags and external-driver execution across ALL git subcommands
    for (const a of rest) {
      if (a === '--output' || a.startsWith('--output=')) {
        return { allowed: false, reason: `git ${sub} --output writes to disk` };
      }
      if (a === '--ext-diff') {
        return { allowed: false, reason: `git ${sub} --ext-diff can execute external binaries` };
      }
    }

    if (READONLY_GIT_SUBCMDS.has(sub)) return { allowed: true };
    if (sub === 'branch') {
      const mutating = rest.some((a) => /^(-[dDmMcCf]|--delete|--move|--copy|--force|--set-upstream|--unset-upstream)/.test(a));
      return mutating ? { allowed: false, reason: 'mutating git branch flag' } : { allowed: true };
    }
    if (sub === 'tag') {
      const mutating = rest.some((a) => /^(-[dafs]|--delete|--annotate|--force|--sign)/.test(a)) || rest.some((a) => !a.startsWith('-'));
      return mutating ? { allowed: false, reason: 'mutating git tag invocation' } : { allowed: true };
    }
    if (sub === 'remote') {
      const safe = rest.length === 0 || rest.every((a) => a === '-v' || a === '--verbose' || a === 'show');
      return safe ? { allowed: true } : { allowed: false, reason: 'mutating git remote subcommand' };
    }
    if (sub === 'stash') {
      const safe = rest[0] === 'list' || rest[0] === 'show';
      return safe ? { allowed: true } : { allowed: false, reason: 'mutating git stash subcommand' };
    }
    if (sub === 'config') {
      const safe = rest.some((a) => a === '--get' || a === '--get-all' || a === '--list' || a === '-l' || a === '--show-origin');
      const mutating = rest.some((a) => a === '--unset' || a === '--unset-all' || a === '--add' || a === '--replace-all');
      return safe && !mutating ? { allowed: true } : { allowed: false, reason: 'mutating git config invocation' };
    }
    return { allowed: false, reason: `git subcommand "${sub}" can modify state` };
  }
  return { allowed: true };
}

function auditAwkArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-i' || a.startsWith('-i') || a === '--include' || a.startsWith('--include=')) {
      return { allowed: false, reason: 'awk in-place/include option is not read-only' };
    }
    if (a === '-f' || a === '--file') {
      return { allowed: false, reason: 'awk external script file (-f) cannot be verified as read-only' };
    }
    // Check inline awk program text for shell execution, piped/file getline, or output redirection
    if (/\bsystem\s*\(/i.test(a)) {
      return { allowed: false, reason: 'awk system() can execute arbitrary shell commands' };
    }
    if (/\bgetline\b/.test(a)) {
      return { allowed: false, reason: 'awk getline can execute commands or read arbitrary pipes' };
    }
    if (/(?:print|printf)\b[^;]*(?:>>?|\|)/i.test(a) || /\|\s*["']/.test(a)) {
      return { allowed: false, reason: 'awk output redirection or command pipe is not read-only' };
    }
  }
  return { allowed: true };
}

function auditSortArgs(args) {
  for (const a of args) {
    if (a === '-o' || a === '--output' || a.startsWith('--output=')) {
      return { allowed: false, reason: 'sort -o/--output writes to disk' };
    }
    // Combined short flags like `-uo` or `-ofile`
    if (a.startsWith('-') && !a.startsWith('--') && /o/.test(a.slice(1))) {
      return { allowed: false, reason: `sort flag "${a}" writes output to disk` };
    }
  }
  return { allowed: true };
}

function auditSedArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-i' || a.startsWith('-i') || a.startsWith('--in-place')) {
      return { allowed: false, reason: 'sed in-place editing (-i) is not read-only' };
    }
    if (a === '-f' || a === '--file') {
      return { allowed: false, reason: 'sed external script file (-f) cannot be verified as read-only' };
    }
    // GNU sed `e` executes matched pattern space as shell command; `w <file>` writes to disk
    // (including addressed forms like `1e touch /tmp/x`, `$w out.txt`, `s/a/b/e`, `s/a/b/w out`).
    const hasSedSideEffect = (expr) =>
      /(?:^|[;\s}])(?:\d+(?:,(?:\d+|\$))?|\$|\/[^/]*\/)?\s*(?:e(?:\s|$)|w\s+\S)/i.test(expr)
      || /\/[gip0-9]*[ew](?:\s|$)/i.test(expr);

    if (a === '-e' && i + 1 < args.length) {
      if (hasSedSideEffect(args[i + 1])) {
        return { allowed: false, reason: 'sed e/w command can execute shell or write files' };
      }
      i += 1;
      continue;
    }
    if (!a.startsWith('-')) {
      if (hasSedSideEffect(a)) {
        return { allowed: false, reason: 'sed e/w command can execute shell or write files' };
      }
    }
  }
  return { allowed: true };
}

function isNodeRuntimeBinary(cmdRaw, cmd) {
  return cmd === 'node' || cmd === 'nodejs' || cmd === 'bun' || cmd === 'deno'
    || /NODE_EXECUTABLE|NODE_BINARY|NODE_BIN/i.test(cmdRaw);
}

function extractInlineScriptArg(args, flags) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (flags.includes(a) && i + 1 < args.length) {
      return args[i + 1];
    }
  }
  return null;
}

function auditTokens(tokens, mode, depth = 0) {
  if (depth > 4) {
    return { allowed: false, reason: 'nested command wrapper depth exceeded' };
  }

  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx += 1;
  }
  if (idx >= tokens.length) return { allowed: true };

  const cmdRaw = tokens[idx];
  const cmd = cmdRaw.includes('/') ? cmdRaw.slice(cmdRaw.lastIndexOf('/') + 1) : cmdRaw;
  const args = tokens.slice(idx + 1);

  // Wrapper commands that can launch an arbitrary command must recursively audit the inner command!
  if (cmd === 'env') {
    let j = 0;
    while (j < args.length) {
      const a = args[j];
      if (a === '--') { j += 1; break; }
      if (a === '-u' || a === '-C' || a === '-S' || a === '--unset' || a === '--chdir' || a === '--split-string') {
        if (a === '-S' || a === '--split-string') {
          return { allowed: false, reason: 'env -S string splitting cannot be safely verified as read-only' };
        }
        j += 2;
        continue;
      }
      if (a.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
        j += 1;
        continue;
      }
      break;
    }
    if (j >= args.length) return { allowed: true }; // plain `env` printing environment
    return auditTokens(args.slice(j), mode, depth + 1);
  }

  if (cmd === 'command' || cmd === 'nohup' || cmd === 'time') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) {
      if (args[j] === '--') { j += 1; break; }
      j += 1;
    }
    if (j >= args.length) return { allowed: true };
    return auditTokens(args.slice(j), mode, depth + 1);
  }

  if (cmd === 'nice' || cmd === 'timeout') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) {
      if (args[j] === '--') { j += 1; break; }
      if (args[j] === '-n' || args[j] === '-s' || args[j] === '-k') { j += 2; continue; }
      j += 1;
    }
    if (cmd === 'timeout' && j < args.length && /^\d+(?:\.\d+)?[smhd]?$/.test(args[j])) {
      j += 1; // duration argument
    }
    if (j >= args.length) return { allowed: true };
    return auditTokens(args.slice(j), mode, depth + 1);
  }

  if (cmd === 'xargs') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) {
      const a = args[j];
      if (a === '--') { j += 1; break; }
      if (['-I', '-L', '-n', '-P', '-d', '-E', '-J', '-s'].includes(a)) { j += 2; continue; }
      j += 1;
    }
    if (j >= args.length) return { allowed: true }; // defaults to `echo`
    return auditTokens(args.slice(j), mode, depth + 1);
  }

  if (SAFE_SHELL_CMDS.has(cmd)) {
    return { allowed: true };
  }

  if (ALWAYS_MUTATING_SHELL_CMDS.has(cmd)) {
    return { allowed: false, reason: `shell command "${cmd}" modifies filesystem, shell state, or processes` };
  }

  if (cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk' || cmd === 'nawk') {
    return auditAwkArgs(args);
  }

  if (cmd === 'sort') {
    return auditSortArgs(args);
  }

  if (cmd === 'tee') {
    const targets = args.filter((a) => !a.startsWith('-'));
    if (targets.length > 0 && targets.every((t) => t === '/dev/null')) return { allowed: true };
    return { allowed: false, reason: 'tee writes to files and is not read-only' };
  }

  if (cmd === 'dd') {
    const writes = args.some((a) => a.startsWith('of=') && a !== 'of=/dev/null');
    return writes ? { allowed: false, reason: 'dd with of= writes to disk' } : { allowed: true };
  }

  if (cmd === 'sed') {
    return auditSedArgs(args);
  }

  if (cmd === 'find') {
    const hasDelete = args.some((a) => /^-?(delete|fls|fprint|fprint0|fprintf)$/.test(a));
    if (hasDelete) return { allowed: false, reason: 'find with -delete/-fprint is not read-only' };
    for (let i = 0; i < args.length; i += 1) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i])) continue;
      if (mode === 'strict') return { allowed: false, reason: 'find with -exec is not allowed in strict mode' };
      const clause = [];
      let endIdx = -1;
      for (let j = i + 1; j < args.length; j += 1) {
        if (args[j] === ';' || args[j] === '+') {
          endIdx = j;
          break;
        }
        clause.push(args[j]);
      }
      if (endIdx === -1 || clause.length === 0) {
        return { allowed: false, reason: 'unterminated or empty find -exec clause' };
      }
      const clauseAudit = auditTokens(clause, mode, depth + 1);
      if (!clauseAudit.allowed) {
        return { allowed: false, reason: `find ${args[i]}: ${clauseAudit.reason}` };
      }
      i = endIdx;
    }
    return { allowed: true };
  }

  if (cmd === 'git') {
    return auditGitSegment(args);
  }

  // Node / Python / Ruby / Perl inspection vs execution
  if (isNodeRuntimeBinary(cmdRaw, cmd)) {
    const safeVersionOrCheck = args.length > 0 && (
      args.every((a) => a === '--version' || a === '-v' || a === '-V')
      || (cmd === 'node' && args[0] === '--check')
    );
    if (safeVersionOrCheck) return { allowed: true };
    if (mode === 'guarded') {
      const inline = extractInlineScriptArg(args, ['-e', '--eval', '-p', '--print', 'eval']);
      if (inline !== null) {
        return auditScriptBodyReadOnly(inline, { lang: 'js' });
      }
      if (args.includes('--check') || args.includes('--test')) return { allowed: true };
    }
    return { allowed: false, reason: `executing "${cmd}" can produce side effects` };
  }

  if (cmd === 'python' || cmd === 'python3' || cmd === 'ruby' || cmd === 'perl') {
    const safeVersion = args.length > 0 && args.every((a) => a === '--version' || a === '-v' || a === '-V');
    if (safeVersion) return { allowed: true };
    if (args.some((a) => a === '-i' || a.startsWith('-i'))) {
      return { allowed: false, reason: `${cmd} in-place editing (-i) is not read-only` };
    }
    if (mode === 'guarded') {
      const inline = extractInlineScriptArg(args, ['-c', '-e', '-E']);
      if (inline !== null) {
        const lang = cmd === 'perl' ? 'perl' : cmd === 'ruby' ? 'ruby' : 'python';
        return auditScriptBodyReadOnly(inline, { lang });
      }
    }
    return { allowed: false, reason: `executing "${cmd}" can produce side effects` };
  }

  // In strict mode, fail closed for anything outside the explicit allowlist above.
  if (mode === 'strict') {
    return { allowed: false, reason: `shell command "${cmd}" is not on the read-only allowlist` };
  }

  // Guarded mode (non-security guardrail): block known mutating subcommands/flags on
  // common developer CLIs while allowing read-only inspection commands.
  const isVersionOrHelpOnly = args.length > 0 && args.every((a) => /^(-v|-V|--version|-h|--help)$/.test(a));

  if (PKG_MANAGERS.has(cmd)) {
    const sub = args.find((a) => !a.startsWith('-')) || '';
    if (!sub) {
      return isVersionOrHelpOnly
        ? { allowed: true }
        : { allowed: false, reason: `${cmd} without an explicit read-only subcommand cannot be verified as read-only` };
    }
    if (!READONLY_PKG_SUBCMDS.has(sub) || (sub === 'audit' && args.includes('fix'))) {
      return { allowed: false, reason: `${cmd} ${sub} may run project scripts or mutate packages` };
    }
    if (sub === 'config' && args.some((a) => a === 'set' || a === 'delete')) {
      return { allowed: false, reason: `${cmd} config mutation is not read-only` };
    }
    return { allowed: true };
  }

  if (cmd === 'curl') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (((a === '-X' || a === '--request') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] || ''))
        || /^(?:-X|--request=)(?:POST|PUT|PATCH|DELETE)$/i.test(a)) {
        return { allowed: false, reason: `curl mutating HTTP method (${a})` };
      }
      if (/^(?:-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|-T|--upload-file|-o|--output|-O|--remote-name|-K|--config|-D|--dump-header|-c|--cookie-jar|--trace)/i.test(a)
        || a === '--next') {
        return { allowed: false, reason: `curl flag "${a}" writes data, reads config, or sends mutating payload` };
      }
    }
    return { allowed: true };
  }

  if (cmd === 'wget') {
    const toStdout = args.some((a, i) => (a === '-O' || a === '--output-document') && args[i + 1] === '-')
      || args.includes('--spider');
    return toStdout ? { allowed: true } : { allowed: false, reason: 'wget downloads files to disk' };
  }

  if (cmd === 'docker' || cmd === 'podman' || cmd === 'docker-compose') {
    if (cmd === 'docker-compose') {
      const nonFlags = args.filter((a) => !a.startsWith('-'));
      const composeSub = nonFlags[0] || '';
      if (!composeSub) {
        return isVersionOrHelpOnly
          ? { allowed: true }
          : { allowed: false, reason: 'docker-compose without a subcommand cannot be verified as read-only' };
      }
      if (!READONLY_COMPOSE_SUBCMDS.has(composeSub)) {
        return { allowed: false, reason: `docker-compose ${composeSub} can mutate containers/services` };
      }
      return { allowed: true };
    }
    const subIdx = args.findIndex((a) => !a.startsWith('-'));
    const sub = subIdx >= 0 ? args[subIdx] : '';
    if (!sub) {
      return isVersionOrHelpOnly
        ? { allowed: true }
        : { allowed: false, reason: `${cmd} without a subcommand cannot be verified as read-only` };
    }
    if (sub === 'compose') {
      const composeArgs = args.slice(subIdx + 1).filter((a) => !a.startsWith('-'));
      const composeSub = composeArgs.find((a) => !/[/.]/.test(a)) || composeArgs[0] || '';
      if (!composeSub || !READONLY_COMPOSE_SUBCMDS.has(composeSub)) {
        return { allowed: false, reason: `${cmd} compose ${composeSub || '(empty)'} can mutate containers/services` };
      }
      return { allowed: true };
    }
    if (MUTATING_DOCKER_SUBCMDS.has(sub)) {
      return { allowed: false, reason: `${cmd} ${sub} can mutate containers/images` };
    }
    return { allowed: true };
  }

  if (cmd === 'kubectl') {
    const sub = args.find((a) => !a.startsWith('-')) || '';
    if (!sub) {
      return isVersionOrHelpOnly
        ? { allowed: true }
        : { allowed: false, reason: 'kubectl without a subcommand cannot be verified as read-only' };
    }
    if (MUTATING_KUBECTL_SUBCMDS.has(sub)) {
      return { allowed: false, reason: `kubectl ${sub} mutates cluster state` };
    }
    return { allowed: true };
  }

  if (cmd === 'gh') {
    const nonFlags = args.filter((a) => !a.startsWith('-'));
    if (nonFlags.length === 0) {
      return isVersionOrHelpOnly
        ? { allowed: true }
        : { allowed: false, reason: 'gh without a subcommand cannot be verified as read-only' };
    }
    const action = nonFlags[1] || '';
    if (['create', 'edit', 'delete', 'close', 'merge', 'reopen', 'comment', 'review'].includes(action)) {
      return { allowed: false, reason: `gh ${nonFlags[0] || ''} ${action} mutates remote state` };
    }
    if (nonFlags[0] === 'api') {
      const mutating = args.some((a, i) => ((a === '-X' || a === '--method') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] || '')) || a === '-f' || a === '-F' || a === '--field' || a === '--raw-field');
      if (mutating) return { allowed: false, reason: 'gh api mutation is not read-only' };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

/**
 * Audit a shell command string for read-only safety.
 * @param {string} command
 * @param {{ mode?: 'guarded' | 'strict' }} [options]
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function auditShellCommandReadOnly(command, { mode = 'strict' } = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    return { allowed: false, reason: 'empty shell command' };
  }
  const effectiveMode = mode === 'strict' ? 'strict' : 'guarded';
  const split = splitShellSegments(command, { allowSubshells: effectiveMode === 'guarded' });
  if (!split.ok) return { allowed: false, reason: split.reason };

  for (const sub of split.subshells) {
    const subAudit = auditShellCommandReadOnly(sub, { mode: effectiveMode });
    if (!subAudit.allowed) {
      return { allowed: false, reason: `inside $(...): ${subAudit.reason}` };
    }
  }
  for (const seg of split.segments) {
    const check = auditTokens(tokenizeSegment(seg), effectiveMode, 0);
    if (!check.allowed) return check;
  }
  return { allowed: true };
}

function extractShellCommand(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'CommandLine', 'cmd', 'script', 'input']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key];
  }
  return '';
}

const MUTATING_SQL_RE = /\b(?:INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|TRIGGER|FUNCTION)|ALTER\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+(?:TABLE\s+)?\S|CREATE\s+(?:TABLE|DATABASE|SCHEMA|INDEX|USER|ROLE|VIEW)|GRANT\s+|REVOKE\s+|REPLACE\s+INTO|MERGE\s+INTO)\b/i;
const MUTATING_GQL_RE = /^\s*mutation\b/i;

function canonicalizeToolName(toolName) {
  return toolName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

function auditGenericToolArgsReadOnly(args, depth = 0) {
  if (!args || typeof args !== 'object' || depth > 2) return { allowed: true };
  if (Array.isArray(args)) {
    for (const item of args) {
      const check = auditGenericToolArgsReadOnly(item, depth + 1);
      if (!check.allowed) return check;
    }
    return { allowed: true };
  }
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === 'string') {
      if ((key === 'method' || key === 'httpMethod') && !/^(GET|HEAD|OPTIONS)$/i.test(val.trim())) {
        return { allowed: false, reason: `mutating HTTP method "${val.trim()}" is blocked` };
      }
      if (MUTATING_SQL_RE.test(val)) {
        return { allowed: false, reason: 'mutating SQL statement is blocked in read-only mode' };
      }
      if (MUTATING_GQL_RE.test(val)) {
        return { allowed: false, reason: 'GraphQL mutation is blocked in read-only mode' };
      }
    } else if (val && typeof val === 'object') {
      const check = auditGenericToolArgsReadOnly(val, depth + 1);
      if (!check.allowed) return check;
    }
  }
  return { allowed: true };
}

/**
 * Evaluate whether a tool call is allowed under a read-only gate (Plan phase or read-only Worker).
 *
 * @param {object} input
 * @param {string} input.name - Tool name
 * @param {object} [input.arguments] - Tool call arguments
 * @param {string[]} [input.extraAllowedTools] - User-configured extra read-only tool names
 * @param {boolean} [input.readOnlyHint] - Optional tool metadata read-only hint
 * @param {'strict' | 'guarded'} [input.mode] - Enforcement level (default `'strict'`)
 * @param {'plan' | 'worker-readonly'} [input.contextKind]
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function evaluateReadOnlyToolGate({
  name,
  arguments: args,
  extraAllowedTools = [],
  readOnlyHint = false,
  mode = 'strict',
  contextKind = 'plan',
}) {
  const toolName = String(name || '').trim();
  const normalized = toolName.toLowerCase();
  const canonical = canonicalizeToolName(toolName);
  const effectiveMode = mode === 'guarded' ? 'guarded' : 'strict';

  if (!toolName) {
    return { allowed: false, reason: 'unnamed tool denied in read-only mode' };
  }
  if (readOnlyHint === true || READONLY_TOOLS.has(normalized) || READONLY_TOOLS.has(canonical)) {
    return { allowed: true };
  }
  if (Array.isArray(extraAllowedTools) && extraAllowedTools.some((t) => {
    const clean = String(t).trim().toLowerCase();
    return clean === normalized || canonicalizeToolName(clean) === canonical;
  })) {
    return { allowed: true };
  }

  if (FETCH_TOOLS.has(canonical)) {
    const method = String(args?.method || 'GET').trim().toUpperCase();
    if (method === 'GET' || method === 'HEAD') return { allowed: true };
    return {
      allowed: false,
      reason: `HTTP ${method} via ${toolName} is blocked in ${contextKind === 'plan' ? 'Plan phase' : 'read-only Worker'}.`,
    };
  }

  if (SHELL_TOOLS.has(canonical)) {
    const cmd = extractShellCommand(args);
    const audit = auditShellCommandReadOnly(cmd, { mode: effectiveMode });
    if (audit.allowed) return { allowed: true };
    const guidance = contextKind === 'plan'
      ? 'Call orchestrator_handoff_to_executor (or orchestrator_dispatch_workers) to execute mutating shell commands.'
      : 'This worker is restricted to read-only inspection.';
    return {
      allowed: false,
      reason: `orchestrator read-only gate blocked ${toolName}: ${audit.reason}. ${guidance}`,
    };
  }

  if (CODE_TOOLS.has(canonical)) {
    if (effectiveMode === 'guarded') {
      const code = extractShellCommand(args) || (typeof args?.code === 'string' ? args.code : '');
      if (!code || !code.trim()) {
        return {
          allowed: false,
          reason: `orchestrator read-only gate blocked "${toolName}" (empty or unreadable code payload cannot be verified as read-only).`,
        };
      }
      const audit = auditScriptBodyReadOnly(code);
      if (audit.allowed) return { allowed: true };
      return {
        allowed: false,
        reason: `orchestrator read-only gate blocked ${toolName}: ${audit.reason}. Call orchestrator_handoff_to_executor to run mutating code.`,
      };
    }
    return {
      allowed: false,
      reason: `orchestrator read-only gate blocked "${toolName}" (code execution denied in strict mode).`,
    };
  }

  if (MUTATING_TOOLS.has(canonical)) {
    const guidance = contextKind === 'plan'
      ? 'Call orchestrator_handoff_to_executor first to delegate edits to Executor.'
      : 'This worker is restricted to read-only tools.';
    return {
      allowed: false,
      reason: `orchestrator read-only gate blocked "${toolName}" (write/edit tool). ${guidance}`,
    };
  }

  if (effectiveMode === 'guarded') {
    if (MUTATING_TOOL_NAME_RE.test(canonical)) {
      const guidance = contextKind === 'plan'
        ? 'Call orchestrator_handoff_to_executor first, or add safe read-only tools to planAllowedTools.'
        : 'This worker is restricted to read-only tools.';
      return {
        allowed: false,
        reason: `orchestrator read-only gate blocked "${toolName}" (looks like a mutating tool). ${guidance}`,
      };
    }
    const argAudit = auditGenericToolArgsReadOnly(args);
    if (!argAudit.allowed) {
      const guidance = contextKind === 'plan'
        ? 'Call orchestrator_handoff_to_executor first to perform mutations.'
        : 'This worker is restricted to read-only tools.';
      return {
        allowed: false,
        reason: `orchestrator read-only gate blocked "${toolName}": ${argAudit.reason}. ${guidance}`,
      };
    }
    return { allowed: true };
  }

  const guidance = contextKind === 'plan'
    ? 'Call orchestrator_handoff_to_executor first to delegate edits/side-effect tools to Executor, or add safe read-only tools to planAllowedTools.'
    : 'This worker is restricted to read-only tools.';
  return {
    allowed: false,
    reason: `orchestrator read-only gate blocked "${toolName}" (not on read-only allowlist). ${guidance}`,
  };
}
