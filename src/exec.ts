/**
 * `hushout exec -- <command>`: run a command and redact its output as it is printed.
 *
 * Hooks only see output an agent chooses to show them. Codex sends what a long command has printed so far, and Copilot CLI adds the
 * output of a finished background command, without running any hook; Claude Code doesn't let hooks change failed commands. Output that
 * is redacted before it leaves the command is safe on all of those paths.
 *
 * The user or the model types `hushout exec` openly. hushout never rewrites commands into this form by itself: Codex checks its rules
 * and its dangerous-command list against the rewritten command, so a rewrite would hide the real command from them (observed, see
 * docs/agent-adapters.md).
 *
 * If redaction fails, the rest of that stream is withheld. If a secrets file exists but can't be read, hushout says so and goes on.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Readable, Writable } from 'node:stream';
import { createRedactor, summarize, type Hits } from './redact.js';
import { collectKnownSecrets, type KnownSecret } from './secrets.js';
import { StreamRedactor } from './stream.js';

const IDLE_MS = 1000;

const MSYS_DLL = [Buffer.from('msys-2.0.dll'), Buffer.from('cygwin1.dll')];

/**
 * Programs of Git Bash, MSYS2 and Cygwin read their command line by their own rules, not the ones Node quotes for: they halve pairs of
 * backslashes, drop single quotes and expand wildcards in unquoted words. `bash -c "\\$(x)"` would then run `$(x)`, a different command
 * from the one the agent's permission rules approved. They link the MSYS or Cygwin runtime; Git's bin\bash.exe and bin\sh.exe pass their
 * command line on to one.
 */
export function isMsysProgram(file: string): boolean {
  if (/^(?:bash|sh)\.exe$/i.test(basename(file)) && existsSync(join(dirname(file), '..', 'usr', 'bin', 'msys-2.0.dll'))) return true;
  try {
    if (lstatSync(file).size > 64 * 1024 * 1024) return false;
    const bytes = readFileSync(file);
    return MSYS_DLL.some((name) => bytes.includes(name));
  } catch {
    return false;
  }
}

/** One argument as MSYS and Cygwin read it back exactly: in double quotes, with backslashes and quotes escaped. */
export const msysQuote = (arg: string) => '"' + arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/**
 * Windows only starts .exe files directly; npm, npx and most tools are .cmd files, which need cmd.exe. Looks only in PATH, never in the
 * current folder, so a file in a repository can't stand in for a tool.
 */
export function windowsCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv, msys = isMsysProgram): { file: string; args: string[]; verbatim: boolean; argv0?: string } {
  const isFile = (p: string) => {
    try {
      return !lstatSync(p).isDirectory(); // lstat: Store apps (winget, python) are links that stat can't follow
    } catch {
      return false;
    }
  };
  const exts = ['.exe', '.com', '.cmd', '.bat'];
  const withExt = (base: string) => (exts.includes(extname(base).toLowerCase()) ? [base] : exts.map((e) => base + e));
  const path = env['PATH'] ?? Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const bases = /[\\/]/.test(command) ? [resolve(command)] : path.split(delimiter).filter(isAbsolute).map((dir) => join(dir, command));
  const file = bases.flatMap(withExt).find(isFile);
  if (!file) throw new Error(`command not found: ${command}`);
  if (!/\.(cmd|bat)$/i.test(file)) {
    if (!msys(file)) return { file, args: [...args], verbatim: false };
    return { file, args: [args.map(msysQuote).join(' ')], verbatim: true, argv0: msysQuote(file) };
  }
  // cmd.exe expands and splits these even inside quotes, so there is no safe way to pass them on.
  const unsafe = [file, ...args].find((a) => /["%!^&|<>\r\n]/.test(a));
  if (unsafe !== undefined) {
    throw new Error(`${command} is a .cmd file, and cmd.exe would change an argument that contains one of " % ! ^ & | < >. Run the underlying program instead.`);
  }
  const quoted = [file, ...args].map((a) => `"${a.replace(/(\\+)$/, '$1$1')}"`).join(' ');
  // A full path: a bare `cmd.exe` could be one from the current folder.
  const cmd = win32.join(env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
  return { file: cmd, args: ['/d', '/s', '/c', `"${quoted}"`], verbatim: true };
}

/** Copy `from` to `to`, redacted. Resolves when everything has been written. */
export function pump(from: Readable, to: Writable, redactor: StreamRedactor): Promise<void> {
  const decoder = new StringDecoder('utf8');
  let failed = false;
  let timer: NodeJS.Timeout | undefined;
  const step = (fn: () => string) => {
    if (failed) return;
    let out: string;
    try {
      out = fn();
    } catch (err) {
      failed = true;
      out = `\n[hushout: the rest of this output was withheld because redaction failed: ${(err as Error).message}]\n`;
    }
    if (out && !to.write(out)) {
      from.pause();
      to.once('drain', () => from.resume());
    }
  };
  // The reader is gone: stop reading, so that the command notices a closed pipe, as it would without hushout.
  to.on('error', () => from.destroy());
  return new Promise((done) => {
    from.on('data', (chunk: Buffer) => {
      clearTimeout(timer);
      step(() => redactor.push(decoder.write(chunk)));
      timer = setTimeout(() => step(() => redactor.idle()), IDLE_MS);
    });
    from.on('close', () => {
      clearTimeout(timer);
      step(() => redactor.push(decoder.end()) + redactor.end());
      done();
    });
    from.on('error', () => from.destroy());
  });
}

export async function execRedacted(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let known: KnownSecret[];
  let child: ChildProcess;
  try {
    const onUnreadable = (path: string) =>
      void process.stderr.write(`hushout: warning: can't read ${path}, so its values are only redacted if their format is known.\n`);
    known = collectKnownSecrets({ cwd: process.cwd(), env, onUnreadable });
    const run = process.platform === 'win32' ? windowsCommand(command, args, env) : { file: command, args: [...args], verbatim: false };
    child = spawn(run.file, run.args, { stdio: ['inherit', 'pipe', 'pipe'], env, windowsVerbatimArguments: run.verbatim, ...(run.argv0 && { argv0: run.argv0 }) });
    // Ctrl-C in a terminal reaches the command directly; anything sent only to hushout is passed on.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(signal, () => {
        if (signal !== 'SIGINT' || !process.stdin.isTTY) child.kill(signal);
      });
    }
    await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT' || /command not found/.test((err as Error).message);
    process.stderr.write(`hushout: the command was not run: ${missing ? `command not found: ${command}` : (err as Error).message}\n`);
    return missing ? 127 : 126;
  }
  const exit = new Promise<[number | null, NodeJS.Signals | null]>((done) => child.once('exit', (code, signal) => done([code, signal])));
  const redactor = createRedactor(known);
  const streams = [new StreamRedactor(redactor, known), new StreamRedactor(redactor, known)] as const;
  await Promise.all([pump(child.stdout!, process.stdout, streams[0]), pump(child.stderr!, process.stderr, streams[1])]);
  const [code, signal] = await exit;

  const hits: Hits = new Map(streams[0].hits);
  for (const [id, n] of streams[1].hits) hits.set(id, (hits.get(id) ?? 0) + n);
  if (hits.size > 0) {
    process.stderr.write(`hushout: redacted ${summarize(hits)}. The [REDACTED:...] markers are intentional; the command itself ran normally.\n`);
  }
  // 128 + signal number, as shells report it.
  return code ?? 128 + (signal ? constants.signals[signal] : 0);
}
