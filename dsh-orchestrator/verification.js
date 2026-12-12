import { posix, win32 } from 'node:path';

/** Runners whose commands never count as an edit even when they redirect output. */
const CHECK_RUNNERS = /^(?:npm|pnpm|yarn|bun|node|deno|go|cargo|mvn|mvnw|gradle|gradlew|python3?|pytest|uv|poetry|make|dotnet|npx|bunx|tsc|eslint|jest|vitest)$/;

/** File-writing commands; a miss here only skips a nudge, never a real check. */
const WRITE_RUNNERS = /^(?:cp|mv|rm|rmdir|mkdir|touch|tee|ln|install|patch|dd|truncate|sed|perl|ruby)$/;

/** Git subcommands that rewrite working-tree files. */
const GIT_WRITE_SUBCOMMANDS = /^(?:apply|am|checkout|restore|reset|stash|merge|rebase|cherry-pick|revert|clean|mv|rm|switch|pull)$/;

const DEV_NULL_RE = /^(?:\/dev\/null|nul)$/i;

function tokenizeWords(command) {
  const args = [];
  const token = /(?:"[^"]*"|'[^']*'|[^\s'"])+([ \t]+|$)/y;
  const part = /"([^"]*)"|'([^']*)'|([^\s'"]+)/g;
  while (token.lastIndex < command.length) {
    const match = token.exec(command);
    if (!match) return null;
    const rawWord = match[0].slice(0, match[0].length - match[1].length);
    args.push(rawWord.replace(part, (_, dq, sq, bare) => dq ?? sq ?? bare));
  }
  return args;
}

function stripRedirects(cmd) {
  let writesFile = false;
  const redir = /("[^"]*"|'[^']*')|([0-9]*)(>>?|<<<?)(&?[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s'"<>|;&]*)))/g;
  const rest = cmd.replace(redir, (full, quoted, fd, op, rhs, dq, sq, bare) => {
    if (quoted) return full;
    if (op.startsWith('>')) {
      const target = dq ?? sq ?? bare;
      if (!rhs.trimStart().startsWith('&') && target && !DEV_NULL_RE.test(target) && (fd === '' || fd === '1')) {
        writesFile = true;
      }
    }
    return ' ';
  });
  return { rest, writesFile };
}

const SIMPLE_CHECKS = [
  /^node\s+(?:--test|(?:\.\/)?tests?\/run-tests\.[cm]?js)(?:\s|$)/,
  /^(?:(?:npx|bunx)\s+)?(?:jest|vitest|tsc|eslint)(?:\s|$)/,
  /^(?:(?:uv|poetry)\s+run\s+)?(?:python3?\s+-m\s+)?(?:pytest|unittest)(?:\s|$)/,
  /^go\s+(?:test|build|vet)(?:\s|$)/,
  /^cargo\s+(?:test|build|check|clippy)(?:\s|$)/,
  /^(?:make\s+(?:test|check)|dotnet\s+(?:test|build))(?:\s|$)/,
];

function packageCheck(args, directory) {
  const [runner, ...rest] = args;
  const scope = [];
  while (rest.length) {
    const option = /^(--filter|-C|--dir|--prefix)(?:=(.+))?$/.exec(rest[0]);
    if (!option) break;
    rest.shift();
    const value = option[2] ?? rest.shift();
    if (!value || value.startsWith('-')) return null;
    if (option[1] === '--filter') scope.push('--filter', value);
    else directory(value);
  }
  if (rest[0] === 'run') rest.shift();
  if (/^(?:test(?::[\w.-]+)?|build|lint|check|typecheck)$/.test(rest[0])) {
    return [runner, ...scope, ...rest];
  }
  if (rest[0] === 'exec') rest.shift();
  if (/^(?:jest|vitest|tsc|eslint)$/.test(rest[0])) return [runner, ...scope, ...rest];
  return null;
}

function javaCheck(args, maven) {
  const tasks = maven
    ? /^(?:test|verify|compile|test-compile|package|integration-test)$/
    : /^:?(?:[\w.-]+:)*(?:test|check|build|assemble|integrationTest|compileJava|test[A-Z]\w*)$/;
  const options = maven
    ? /^(?:-pl|--projects|-f|--file|-P|--activate-profiles|-s|--settings|-T|--threads)$/
    : /^(?:-p|--project-dir|--tests|--max-workers)$/;
  const normalized = [args[0]];
  let found = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (maven && /^-D(?:skipTests|maven\.test\.skip)(?:=(?!false$).*)?$/.test(arg)) return null;
    if (!maven && /^(?:-x|--exclude-task)(?:=|$)/.test(arg)) return null;
    if (options.test(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('-')) return null;
      normalized.push(arg, value);
    } else if (arg === 'clean' || arg === '-q' || arg === '--quiet') {
      continue;
    } else if (arg.startsWith('-')) {
      normalized.push(arg);
    } else if (tasks.test(arg)) {
      normalized.push(arg);
      found = true;
    } else {
      return null;
    }
  }
  return found ? normalized : null;
}

export function verificationKeys(shell, cwd, raw) {
  if (typeof raw !== 'string' || typeof cwd !== 'string' || !cwd) return null;
  const path = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  let dir = path.resolve(cwd);
  const changeDir = value => { dir = path.resolve(dir, value); };
  // Only accept literal words, one optional directory change and stderr merging.
  let command = raw.trim().replace(/[ \t]+2>&1$/, '');
  const cd = /^cd[ \t]+(?:"([^"]+)"|'([^']+)'|([\w./@~:\\-]+))[ \t]*&&[ \t]*/.exec(command);
  if (cd) {
    const target = cd[1] ?? cd[2] ?? cd[3];
    if (/[`$\n\r]/.test(target)) return null;
    changeDir(target);
    command = command.slice(cd[0].length);
  }
  if (/[;&|`\n\r<>$()]/.test(command)) return null;
  command = command.replace(/^(?:[A-Za-z_]\w*=(?:[\w./:@+-]+|"[^"]*"|'[^']*')[ \t]+)+/, '');
  const args = tokenizeWords(command);
  if (!args) return null;
  const runner = args[0];
  let check;
  if (/^(?:npm|pnpm|yarn|bun)$/.test(runner)) {
    check = packageCheck(args, changeDir);
  } else if (/^(?:\.[\\/])?mvnw?(?:\.cmd)?$/.test(runner)) {
    check = javaCheck(args, true);
  } else if (/^(?:\.[\\/])?gradlew?(?:\.bat)?$/.test(runner)) {
    check = javaCheck(args, false);
  } else if (SIMPLE_CHECKS.some(pattern => pattern.test(command))) {
    if (runner === 'npx' || runner === 'bunx') check = args.slice(1);
    else if (/^python3?$/.test(runner) && args[1] === '-m') check = args.slice(2);
    else check = args;
  }
  if (!check) return null;

  const base = [shell, dir];
  const selectors = [];
  const isGradle = /gradlew?/.test(runner);
  const isMaven = /mvnw?/.test(runner);
  const pytest = args.includes('pytest') && /^(?:pytest|python3?|uv|poetry)$/.test(runner);
  for (let i = 0; i < check.length; i++) {
    const arg = check[i];
    if (pytest && /^(?:-v+|-q+|--verbose|--quiet)$/.test(arg)) continue;
    if (arg === '--verbose' && /^(?:npm|pnpm|yarn|bun|npx|bunx|jest|vitest|cargo)$/.test(runner)) continue;
    if ((pytest && arg === '-k') || (isGradle && arg === '--tests')) {
      if (!check[i + 1]) return null;
      selectors.push(arg, check[++i]);
    } else if (pytest && arg.startsWith('-k=')) {
      if (arg.length <= 3) return null;
      selectors.push('-k', arg.slice(3));
    } else if (pytest && /^-k./.test(arg)) {
      selectors.push('-k', arg.slice(2));
    } else if (isGradle && arg.startsWith('--tests=')) {
      if (arg.length <= 8) return null;
      selectors.push('--tests', arg.slice(8));
    } else if (isMaven && arg.startsWith('-Dtest=')) {
      if (arg.length <= 7) return null;
      selectors.push(arg);
    } else {
      base.push(arg);
    }
  }
  const broad = JSON.stringify(base);
  return selectors.length ? { check: JSON.stringify([...base, ...selectors]), broad } : { check: broad };
}

/**
 * Whether a successful foreground shell command changed files, so it counts as a repair round.
 * A verification command is never an edit: it is recorded as a check instead, which keeps a
 * build that writes artifacts from arming the very edit it is verifying. A miss only skips a
 * nudge; an arbitrary script that writes files cannot be told apart statically.
 */
export function isWriteCommand(shell, cwd, raw) {
  if (typeof raw !== 'string' || typeof cwd !== 'string' || !cwd) return false;
  if (verificationKeys(shell, cwd, raw)) return false;
  let command = raw.trim().replace(/\r\n/g, '\n');

  const nl = command.indexOf('\n');
  if (nl !== -1) {
    const header = command.slice(0, nl);
    const hd = /^((?:[^'"]|"[^"]*"|'[^']*')*?)<<(-?)[ \t]*(?:"([A-Za-z_]\w*)"|'([A-Za-z_]\w*)'|\\?([A-Za-z_]\w*))(.*)$/.exec(header);
    const delim = hd && (hd[3] ?? hd[4] ?? hd[5]);
    if (!delim) return false;
    const lines = command.slice(nl + 1).split('\n');
    const isEnd = line => (hd[2] === '-' ? line.replace(/^\t+/, '') : line) === delim;
    if (lines.findIndex(isEnd) !== lines.length - 1) return false;
    command = `${hd[1]} ${hd[6]}`.trim();
  }

  command = command.replace(/[ \t]+2>&1$/, '');
  const cd = /^cd[ \t]+(?:"([^"]+)"|'([^']+)'|([\w./@~:\\-]+))[ \t]*&&[ \t]*/.exec(command);
  if (cd) {
    // Only a literal target is trusted; an expanded one hides where the command ran.
    if (/[`$\n\r]/.test(cd[1] ?? cd[2] ?? cd[3])) return false;
    command = command.slice(cd[0].length);
  }
  command = command.replace(/^(?:[A-Za-z_]\w*=(?:[\w./:@+-]+|"[^"]*"|'[^']*')[ \t]+)+/, '');
  if (!/^(?:[^'"]|"[^"]*"|'[^']*')*$/.test(command)) return false;
  if (/`|\$\(/.test(command.replace(/'[^']*'/g, ''))) return false;

  const unquoted = command.replace(/"[^"]*"|'[^']*'/g, m => ' '.repeat(m.length));
  // A compound command mixes concerns; only a single simple command (or single pipe to tee) is attributed.
  if (/[;\n\r]|\|\||(?:^|[^<>])&(?![0-9])/.test(unquoted)) return false;

  const firstPipe = unquoted.indexOf('|');
  if (firstPipe !== -1) {
    if (unquoted.indexOf('|', firstPipe + 1) !== -1) return false;
    const leftArgs = tokenizeWords(stripRedirects(command.slice(0, firstPipe)).rest.trim());
    const rightArgs = tokenizeWords(stripRedirects(command.slice(firstPipe + 1)).rest.trim());
    if (!leftArgs?.[0] || CHECK_RUNNERS.test(leftArgs[0]) || rightArgs?.[0] !== 'tee' || rightArgs.includes('--dry-run')) {
      return false;
    }
    return rightArgs.slice(1).some(a => !a.startsWith('-') && !DEV_NULL_RE.test(a));
  }

  // Redirection writes a file, but a build/test runner owns its own output files.
  const { rest, writesFile } = stripRedirects(command);
  const args = tokenizeWords(rest.trim());
  if (!args) return false;
  const runner = args[0];
  if (!runner) return writesFile;
  if (CHECK_RUNNERS.test(runner)) return false;
  if (writesFile) return true;

  if (runner === 'git') {
    let idx = 1;
    while (idx < args.length && args[idx].startsWith('-')) {
      if (/^(?:-C|-c|--git-dir|--work-tree)$/.test(args[idx])) idx += 2;
      else idx += 1;
    }
    const sub = args[idx] ?? '';
    if (!GIT_WRITE_SUBCOMMANDS.test(sub)) return false;
    const tail = args.slice(idx + 1);
    if (tail.includes('--dry-run')) return false;
    if (sub === 'stash') return !/^(?:list|show|create|store|drop|clear)$/.test(tail[0] ?? '');
    if (sub === 'apply' && tail.some(a => /^--(?:check|stat|numstat|summary)$/.test(a))) return false;
    if ((sub === 'clean' || sub === 'rm' || sub === 'mv') && tail.some(a => /^-[a-zA-Z]*n/.test(a))) return false;
    return true;
  }

  if (!WRITE_RUNNERS.test(runner) || args.includes('--dry-run')) return false;
  if (runner === 'tee') return args.slice(1).some(a => !a.startsWith('-') && !DEV_NULL_RE.test(a));
  if (/^(?:sed|perl|ruby)$/.test(runner)) return args.slice(1).some(arg => /^-[a-zA-Z]*i/.test(arg));
  return true;
}
