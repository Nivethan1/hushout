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
import { spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import { constants } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createRedactor, summarize } from './redact.js';
import { collectKnownSecrets } from './secrets.js';
import { StreamRedactor } from './stream.js';
const IDLE_MS = 1000;
const MSYS_DLL = /^(?:msys-2\.0|cygwin1)\.dll$/i;
/** Git Bash keeps 8186 characters of an argument and drops the rest without a word. Cygwin's limit was not measured. */
const MSYS_MAX_ARG = 8000;
/** Names of the DLLs a Windows program imports, read from its import table. Empty if the file is not a program or can't be read. */
export function importedDlls(file) {
    let fd;
    try {
        fd = openSync(file, 'r');
        const read = (pos, len) => {
            const b = Buffer.alloc(len);
            return b.subarray(0, readSync(fd, b, 0, len, pos));
        };
        const dos = read(0, 64);
        if (dos.length < 64 || dos.toString('latin1', 0, 2) !== 'MZ')
            return [];
        const pe = dos.readUInt32LE(0x3c);
        const head = read(pe, 24 + 240);
        if (head.length < 24 + 112 || head.toString('latin1', 0, 4) !== 'PE\0\0')
            return [];
        const sections = head.readUInt16LE(6);
        const optional = head.readUInt16LE(20);
        const magic = head.readUInt16LE(24);
        const dir = 24 + (magic === 0x20b ? 112 : 96) + 8; // data directory 1: imports
        if (dir + 4 > head.length || sections > 96)
            return [];
        const importRva = head.readUInt32LE(dir);
        const table = read(pe + 24 + optional, sections * 40);
        const offset = (rva) => {
            for (let i = 0; i + 40 <= table.length; i += 40) {
                const [size, va, raw] = [Math.max(table.readUInt32LE(i + 8), table.readUInt32LE(i + 16)), table.readUInt32LE(i + 12), table.readUInt32LE(i + 20)];
                if (rva >= va && rva < va + size)
                    return raw + rva - va;
            }
            return -1;
        };
        const names = [];
        for (let at = offset(importRva), n = 0; importRva && at >= 0 && n < 256; at += 20, n++) {
            const entry = read(at, 20);
            if (entry.length < 20 || entry.every((b) => b === 0))
                break;
            const name = offset(entry.readUInt32LE(12));
            if (name >= 0)
                names.push(read(name, 256).toString('latin1').split('\0')[0]);
        }
        return names;
    }
    catch {
        return [];
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
/**
 * Programs of Git Bash, MSYS2 and Cygwin read their command line by their own rules, not the ones Node quotes for: they halve pairs of
 * backslashes, drop single quotes and expand wildcards in unquoted words. `bash -c "\\$(x)"` would then run `$(x)`, a different command
 * from the one the agent's permission rules approved. They link the MSYS or Cygwin runtime; Git's bin\bash.exe and bin\sh.exe pass their
 * command line on to one.
 */
export function isMsysProgram(file) {
    if (/^(?:bash|sh)\.exe$/i.test(basename(file)) && existsSync(join(dirname(file), '..', 'usr', 'bin', 'msys-2.0.dll')))
        return true;
    return importedDlls(file).some((name) => MSYS_DLL.test(name));
}
/** One argument as MSYS and Cygwin read it back exactly: in double quotes, with backslashes and quotes escaped. */
export const msysQuote = (arg) => '"' + arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
/**
 * Windows only starts .exe files directly; npm, npx and most tools are .cmd files, which need cmd.exe. Looks only in PATH, never in the
 * current folder, so a file in a repository can't stand in for a tool.
 */
export function windowsCommand(command, args, env, msys = isMsysProgram) {
    const isFile = (p) => {
        try {
            return !lstatSync(p).isDirectory(); // lstat: Store apps (winget, python) are links that stat can't follow
        }
        catch {
            return false;
        }
    };
    const exts = ['.exe', '.com', '.cmd', '.bat'];
    const withExt = (base) => (exts.includes(extname(base).toLowerCase()) ? [base] : exts.map((e) => base + e));
    const path = env['PATH'] ?? Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
    const bases = /[\\/]/.test(command) ? [resolve(command)] : path.split(delimiter).filter(isAbsolute).map((dir) => join(dir, command));
    const file = bases.flatMap(withExt).find(isFile);
    if (!file)
        throw new Error(`command not found: ${command}`);
    if (!/\.(cmd|bat)$/i.test(file)) {
        if (!msys(file))
            return { file, args: [...args], verbatim: false };
        // Refuse rather than run something other than what was written.
        const runtime = Object.entries(env).find(([k, v]) => /^(?:MSYS|CYGWIN)$/i.test(k) && /(?:^|\s)noglob\b/i.test(v ?? ''));
        if (runtime)
            throw new Error(`${runtime[0]} contains noglob, which changes how ${basename(file)} reads its arguments. Remove it, or run the command without hushout exec.`);
        if (args.some((a) => a.length > MSYS_MAX_ARG)) {
            throw new Error(`an argument is longer than ${MSYS_MAX_ARG} characters, and ${basename(file)} would cut it short. Put it in a file instead.`);
        }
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
export function pump(from, to, redactor) {
    const decoder = new StringDecoder('utf8');
    let failed = false;
    let timer;
    const step = (fn) => {
        if (failed)
            return;
        let out;
        try {
            out = fn();
        }
        catch (err) {
            failed = true;
            out = `\n[hushout: the rest of this output was withheld because redaction failed: ${err.message}]\n`;
        }
        if (out && !to.write(out)) {
            from.pause();
            to.once('drain', () => from.resume());
        }
    };
    // The reader is gone: stop reading, so that the command notices a closed pipe, as it would without hushout.
    to.on('error', () => from.destroy());
    return new Promise((done) => {
        from.on('data', (chunk) => {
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
export async function execRedacted(command, args, env = process.env) {
    let known;
    let child;
    try {
        const onUnreadable = (path) => void process.stderr.write(`hushout: warning: can't read ${path}, so its values are only redacted if their format is known.\n`);
        known = collectKnownSecrets({ cwd: process.cwd(), env, onUnreadable });
        const run = process.platform === 'win32' ? windowsCommand(command, args, env) : { file: command, args: [...args], verbatim: false };
        child = spawn(run.file, run.args, { stdio: ['inherit', 'pipe', 'pipe'], env, windowsVerbatimArguments: run.verbatim, ...(run.argv0 && { argv0: run.argv0 }) });
        // Ctrl-C in a terminal reaches the command directly; anything sent only to hushout is passed on.
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
            process.on(signal, () => {
                if (signal !== 'SIGINT' || !process.stdin.isTTY)
                    child.kill(signal);
            });
        }
        await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
    }
    catch (err) {
        const missing = err.code === 'ENOENT' || /command not found/.test(err.message);
        process.stderr.write(`hushout: the command was not run: ${missing ? `command not found: ${command}` : err.message}\n`);
        return missing ? 127 : 126;
    }
    const exit = new Promise((done) => child.once('exit', (code, signal) => done([code, signal])));
    const redactor = createRedactor(known);
    const streams = [new StreamRedactor(redactor, known), new StreamRedactor(redactor, known)];
    await Promise.all([pump(child.stdout, process.stdout, streams[0]), pump(child.stderr, process.stderr, streams[1])]);
    const [code, signal] = await exit;
    const hits = new Map(streams[0].hits);
    for (const [id, n] of streams[1].hits)
        hits.set(id, (hits.get(id) ?? 0) + n);
    if (hits.size > 0) {
        process.stderr.write(`hushout: redacted ${summarize(hits)}. The [REDACTED:...] markers are intentional; the command itself ran normally.\n`);
    }
    // 128 + signal number, as shells report it.
    return code ?? 128 + (signal ? constants.signals[signal] : 0);
}
