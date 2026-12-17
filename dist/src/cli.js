#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, agentInfo, AGENTS } from './agents/registry.js';
import { hooksFile, installAgent, runAgentDoctor, uninstallAgent } from './agents/setup.js';
import { runDoctor } from './doctor.js';
import { execRedacted } from './exec.js';
import { readStdin, runHookText } from './hook.js';
import { claudeHookCommand, install, uninstall } from './install.js';
import { createRedactor, summarize } from './redact.js';
import { runShell } from './shell.js';
import { scanTranscripts } from './scan.js';
import { collectKnownSecrets } from './secrets.js';
const HELP = `hushout: redact secrets from AI coding-agent tool output

Usage:
  hushout doctor
      Check that hushout is installed and working here. Prints names, never secret values.
  hushout install [--user|--project|--local] [--settings <file>]
      Add the hooks to Claude Code settings (default: --user, ~/.claude/settings.json).
      --protect-shell (EXPERIMENTAL): also redact the output of failed, background and timed-out Bash commands, which hooks can't change.
  hushout uninstall [--user|--project|--local] [--settings <file>]
      Remove the hooks. Other settings are left untouched.
  hushout install|uninstall --agent <name> [--user|--project]
  hushout doctor --agent <name>
      EXPERIMENTAL support for another agent (${AGENTS.map((a) => a.agent).join(', ')}). It has known gaps: doctor lists them.
  hushout hook [--agent <name>]
      Hook entry point. Reads the hook event JSON on stdin (used by Claude Code, the default agent).
  hushout exec -- <command> [args...]
      EXPERIMENTAL. Run a command and redact its output while it runs, before an agent sees any of it. Keeps the exit status.
      For commands whose output skips hooks in some agents: long-running, background or failing ones.
  hushout redact [--cwd <dir>]
      Redact stdin to stdout using the same rules. Handy for testing or piping logs.
  hushout scan [<dir>]
      Read-only: count secrets already stored in agent transcripts (default ~/.claude/projects).
      Prints rule names and counts, never values.
  hushout --version | --help
`;
function arg(args, name) {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}
/** Options each command accepts: `true` takes a value, `false` is a flag. Commands not listed take no options. */
const OPTIONS = {
    install: { '--user': false, '--project': false, '--local': false, '--settings': true, '--command': true, '--agent': true, '--protect-shell': false },
    uninstall: { '--user': false, '--project': false, '--local': false, '--settings': true, '--agent': true },
    redact: { '--cwd': true },
    scan: {},
    doctor: { '--agent': true },
};
/**
 * Validate a command's arguments before it does anything. Commands that change settings must never act on a typo:
 * `hushout install --help` used to install into ~/.claude/settings.json, and `--settings` without a value fell back to it.
 * Returns an error message, or undefined if the arguments are fine.
 */
function checkArgs(cmd, args) {
    const allowed = OPTIONS[cmd];
    if (!allowed)
        return undefined;
    let positionals = 0;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith('-')) {
            positionals++;
            continue;
        }
        if (cmd === 'install' && a === '--wrap-secret-commands') {
            return '--wrap-secret-commands was removed in 0.5.0, because it could stop your own deny rules from blocking a command. Run `hushout install` without it; see "Failed commands" in the README';
        }
        if (!(a in allowed))
            return `unknown option "${a}" for "${cmd}"`;
        if (allowed[a]) {
            const v = args[i + 1];
            if (v === undefined || v.startsWith('-') || v.trim() === '')
                return `${a} needs a value`;
            i++;
        }
    }
    if (positionals > (cmd === 'scan' ? 1 : 0))
        return `too many arguments for "${cmd}"`;
    const scopes = ['--user', '--project', '--local', '--settings'].filter((s) => args.includes(s));
    if (scopes.length > 1)
        return `choose one of ${scopes.join(', ')}`;
    if (args.includes('--protect-shell') && args.includes('--project')) {
        return '--protect-shell writes paths of this computer, so it does not belong in shared project settings; use --user or --local';
    }
    const agent = arg(args, '--agent');
    if (agent !== undefined) {
        const names = ['claude', ...AGENTS.map((a) => a.agent)];
        if (!names.includes(agent))
            return `--agent must be one of ${names.join(', ')}`;
        const claudeOnly = ['--local', '--settings', '--command', '--protect-shell'].find((o) => args.includes(o));
        if (agent !== 'claude' && claudeOnly)
            return `${claudeOnly} works only with Claude Code`;
    }
    return undefined;
}
function settingsPath(args) {
    const explicit = arg(args, '--settings');
    if (explicit)
        return resolve(explicit);
    if (args.includes('--project'))
        return resolve('.claude', 'settings.json');
    if (args.includes('--local'))
        return resolve('.claude', 'settings.local.json');
    return join(homedir(), '.claude', 'settings.json');
}
function version() {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return pkg.version;
}
const setupContext = () => ({ home: homedir(), env: process.env, cwd: process.cwd() });
/** `--agent` for the hook. A bad value is an error rather than a fallback: a misconfigured hook must not look like it works. */
function hookAgent(args) {
    if (!args.includes('--agent'))
        return undefined;
    const name = arg(args, '--agent') ?? '';
    const names = ['claude', ...ADAPTERS.map((a) => a.agent)];
    if (!names.includes(name))
        throw new Error(`--agent must be one of ${names.join(', ')}. Nothing was checked or redacted.`);
    return name;
}
async function main(argv) {
    const [cmd, ...args] = argv;
    if (cmd === 'exec') {
        // hushout takes no options here: the rest is the command. `--` is optional because PowerShell removes it from npm's .ps1 launchers.
        const [command, ...rest] = args[0] === '--' ? args.slice(1) : args;
        if (!command || (args[0] !== '--' && command.startsWith('-'))) {
            console.error('hushout: usage: hushout exec -- <command> [args...]. Nothing was run.');
            return 2;
        }
        return execRedacted(command, rest);
    }
    if (cmd === 'shell') {
        // Started by the launcher that `install --protect-shell` writes. The one argument is a whole command line.
        if (args.length !== 1) {
            console.error('hushout: "shell" is used by Claude Code and takes one command line. Nothing was run. To run a command yourself, use `hushout exec`.');
            return 2;
        }
        return runShell(args[0]);
    }
    if (cmd !== undefined && cmd !== 'hook' && (args.includes('--help') || args.includes('-h'))) {
        console.log(HELP);
        return 0;
    }
    const problem = cmd === undefined ? undefined : checkArgs(cmd, args);
    if (problem) {
        console.error(`hushout: ${problem}. Nothing was changed.\n\n${HELP}`);
        return 2;
    }
    switch (cmd) {
        case 'hook': {
            const { output, warning, exitCode } = runHookText(await readStdin(), process.env, undefined, hookAgent(args), arg(args, '--event'));
            if (output)
                process.stdout.write(JSON.stringify(output));
            if (warning)
                process.stderr.write(warning + '\n');
            return exitCode ?? 0;
        }
        case 'doctor': {
            const cli = realpathSync(fileURLToPath(import.meta.url));
            const adapter = agentInfo(arg(args, '--agent'));
            const checks = adapter ? await runAgentDoctor(adapter, setupContext(), cli) : runDoctor({ cwd: process.cwd(), cli });
            const icon = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
            for (const c of checks)
                console.log(`[${icon[c.level]}] ${c.message}`);
            const failed = checks.filter((c) => c.level === 'fail').length;
            const fine = adapter ? 'no setup problems found. The gaps listed above remain.' : 'everything looks right.';
            console.log(`\nhushout doctor: ${failed ? `${failed} problem(s) found.` : fine}`);
            return failed ? 1 : 0;
        }
        case 'install': {
            const adapter = agentInfo(arg(args, '--agent'));
            if (adapter) {
                const file = hooksFile(adapter, args.includes('--project') ? 'project' : 'user', setupContext());
                const cli = realpathSync(fileURLToPath(import.meta.url));
                console.log(`hushout: ${installAgent(adapter, file, cli)} hooks in ${file}`);
                console.log(`EXPERIMENTAL: ${adapter.label} support has known gaps. Run \`hushout doctor --agent ${adapter.agent}\` to see them.`);
                console.log(adapter.setup.next);
                return 0;
            }
            const path = settingsPath(args);
            const protectShell = args.includes('--protect-shell');
            const shellFront = realpathSync(fileURLToPath(new URL('./shell-front.js', import.meta.url)));
            const result = install(path, arg(args, '--command') ?? claudeHookCommand(realpathSync(fileURLToPath(import.meta.url))), { shellFront, protectShell });
            console.log(`hushout: ${result} hooks in ${path}`);
            if (protectShell)
                console.log('EXPERIMENTAL: Bash commands now start through hushout. Every command takes a little longer; `hushout uninstall` turns it off.');
            console.log('Restart Claude Code (or run /hooks) to load them, then run `hushout doctor` to check.');
            return 0;
        }
        case 'uninstall': {
            const adapter = agentInfo(arg(args, '--agent'));
            const path = adapter ? hooksFile(adapter, args.includes('--project') ? 'project' : 'user', setupContext()) : settingsPath(args);
            const n = adapter ? uninstallAgent(adapter, path) : uninstall(path);
            console.log(n ? `hushout: removed ${n} hook(s) from ${path}` : `hushout: no hushout hook found in ${path}`);
            return 0;
        }
        case 'redact': {
            const hits = new Map();
            const known = collectKnownSecrets({ cwd: arg(args, '--cwd') ?? process.cwd() });
            process.stdout.write(createRedactor(known).string(await readStdin(), hits));
            if (hits.size)
                process.stderr.write(`hushout: redacted ${summarize(hits)}\n`);
            return 0;
        }
        case 'scan': {
            const root = resolve(args[0] ?? join(homedir(), '.claude', 'projects'));
            const known = collectKnownSecrets({ cwd: process.cwd() });
            const reports = scanTranscripts(root, known);
            if (!reports.length) {
                console.log(`hushout: no secrets found in transcripts under ${root}`);
                return 0;
            }
            let total = 0;
            for (const r of reports) {
                const n = [...r.hits.values()].reduce((a, b) => a + b, 0);
                total += n;
                console.log(`${r.file}\n  ${summarize(r.hits)}`);
            }
            console.log(`\nhushout: ${total} secret occurrence(s) in ${reports.length} transcript file(s).`);
            console.log('Rotate any real credential listed above; deleting a transcript does not un-send it.');
            return 1;
        }
        case '--version':
        case '-v':
            console.log(version());
            return 0;
        case undefined:
        case '--help':
        case '-h':
            console.log(HELP);
            return 0;
        default:
            console.error(`hushout: unknown command "${cmd}"\n\n${HELP}`);
            return 2;
    }
}
main(process.argv.slice(2)).then(
// exitCode, not exit(): exit() can truncate large piped stdout writes on POSIX.
(code) => {
    process.exitCode = code;
}, (err) => {
    console.error(`hushout: ${err.message}`);
    process.exitCode = 1;
});
