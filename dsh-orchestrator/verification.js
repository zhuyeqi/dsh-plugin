import { posix, win32 } from 'node:path';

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
  const args = [];
  const token = /(?:"[^"]*"|'[^']*'|[^\s'"])+([ \t]+|$)/y;
  const part = /"([^"]*)"|'([^']*)'|([^\s'"]+)/g;
  while (token.lastIndex < command.length) {
    const match = token.exec(command);
    if (!match) return null;
    const rawWord = match[0].slice(0, match[0].length - match[1].length);
    args.push(rawWord.replace(part, (_, dq, sq, bare) => dq ?? sq ?? bare));
  }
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
