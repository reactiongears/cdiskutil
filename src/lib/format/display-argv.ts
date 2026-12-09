/**
 * Display-only shell quoting for the argv lines the confirmation sheet shows. The output is for
 * reading: it is never re-parsed and never sent back to main, which runs its own argv unchanged.
 * Pure: no I/O, no platform imports.
 */

/** Characters a POSIX shell passes through unquoted. */
const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;
const DEL = 0x7f;
const SPACE = 0x20;

function isControl(code: number): boolean {
  return code < SPACE || code === DEL;
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (isControl(text.charCodeAt(i))) return true;
  }
  return false;
}

/** Escapes for the body of a `$'...'` string, so control characters cannot hide or break a line. */
function escapeAnsiC(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (char === '\\') out += '\\\\';
    else if (char === "'") out += "\\'";
    else if (char === '\n') out += '\\n';
    else if (char === '\t') out += '\\t';
    else if (char === '\r') out += '\\r';
    else if (isControl(code)) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += char;
  }
  return out;
}

function quoteArg(arg: string): string {
  if (arg === '') return "''";
  if (SAFE_ARG.test(arg)) return arg;
  if (hasControlChar(arg)) return `$'${escapeAnsiC(arg)}'`;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** One command as a shell-looking line: arguments joined by spaces, quoted where a shell would. */
export function displayArgv(argv: readonly string[]): string {
  return argv.map(quoteArg).join(' ');
}

/** One display line per command. */
export function displayArgvLines(argv: readonly (readonly string[])[]): string[] {
  return argv.map(displayArgv);
}
