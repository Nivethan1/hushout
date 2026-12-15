/**
 * OpenCode. Experimental. Behaviour below was observed on 2.5.1 (Windows) by recording the requests sent to the model.
 *
 * OpenCode has no command hooks; a plugin runs inside its process (Bun). `hushout install --agent opencode` writes a small file that
 * loads this module, so there is no process start per tool call.
 *
 * - Tool results and the error text of failed tools can both be replaced.
 * - If a plugin throws, OpenCode withholds the output (and refuses the prompt), so failures are closed, unlike command hooks.
 * - A text file attached with `--file` is pasted into the prompt text, where the plugin sees it.
 * - When a background command finishes, OpenCode adds its output as a message, not as a tool result. Only the hooks that run before a
 *   model request see it, so the outgoing messages are redacted as well. That is also a second chance for anything missed earlier.
 * - OpenCode's plugin API is still changing; a renamed hook would silently stop running.
 */
import { join } from 'node:path';
import { countMarkers } from '../markers.js';
import { promptScanMode, secretFileMentions } from '../prompt.js';
import { createRedactor, redactDeep } from '../redact.js';
import { collectKnownSecrets } from '../secrets.js';
import { patchMarkers } from './codex.js';
import { isRecord } from './identify.js';
function redact(value, cwd, env, hits = new Map()) {
    try {
        return redactDeep(value, createRedactor(collectKnownSecrets({ cwd, env })), hits);
    }
    catch (err) {
        if (env['HUSHOUT_FAIL_OPEN'] === '1')
            return value;
        // Thrown out of the hook, so OpenCode shows this instead of the output.
        throw new Error(`hushout: withheld because redaction failed: ${err.message}`);
    }
}
/** `file:///p/%2Eenv?start=1` → `file:///p/.env` */
function plainPath(uri) {
    const path = uri.replace(/[?#].*$/, '');
    try {
        return decodeURIComponent(path);
    }
    catch {
        return path;
    }
}
function addedMarkers(tool, input) {
    if (!isRecord(input))
        return 0;
    if (tool === 'write')
        return countMarkers(input['content']);
    if (tool === 'edit')
        return countMarkers(input['newString']) - countMarkers(input['oldString']);
    const patch = input['patchText'] ?? input['patch'];
    return typeof patch === 'string' ? patchMarkers(patch) : 0;
}
/**
 * Redact the messages of one model request in place: text and tool results. Reasoning and tool calls are left as they are, because
 * providers may sign or validate them. With prompt scanning off, text the user typed is left alone too.
 */
function redactMessages(messages, cwd, env) {
    if (!Array.isArray(messages))
        return;
    const typedToo = promptScanMode(env) === 'block';
    const slots = [];
    for (const m of messages) {
        if (!isRecord(m))
            continue;
        const typed = m['role'] === 'user' && !(isRecord(m['metadata']) && 'source' in m['metadata']);
        if (typed && !typedToo)
            continue;
        if (typeof m['content'] === 'string')
            slots.push({ holder: m, key: 'content' });
        for (const part of Array.isArray(m['content']) ? m['content'] : []) {
            if (!isRecord(part))
                continue;
            if (part['type'] === 'text')
                slots.push({ holder: part, key: 'text' });
            if (part['type'] === 'tool-result')
                slots.push({ holder: part, key: 'result' });
        }
    }
    const clean = redact(slots.map(({ holder, key }) => holder[key]), cwd, env);
    slots.forEach(({ holder, key }, i) => (holder[key] = clean[i]));
}
export function createPlugin(env = process.env) {
    return {
        id: 'hushout',
        setup: async (ctx) => {
            const dir = ctx.location?.directory;
            const cwd = typeof dir === 'string' ? dir : process.cwd();
            await ctx.tool.hook('execute.before', async (e) => {
                const n = addedMarkers(e['tool'], e['input']);
                if (n > 0) {
                    throw new Error(`hushout: this ${e['tool']} call would write ${n} [REDACTED:...] marker(s) into a file. They stand for real secret values ` +
                        'you never saw, so writing them would destroy the real values. Change only the other lines.');
                }
            });
            await ctx.tool.hook('execute.after', async (e) => {
                // Only replace what changed: a result can hold values that don't survive a copy.
                const hits = new Map();
                const result = redact(e['result'], cwd, env, hits);
                if (hits.size > 0)
                    e['result'] = result;
                const error = e['error'];
                hits.clear();
                // `message` is named because it isn't enumerable on Error objects.
                const clean = redact(isRecord(error) ? { ...error, message: error['message'] } : error, cwd, env, hits);
                if (hits.size > 0)
                    e['error'] = clean;
            });
            for (const request of ['context', 'compaction', 'generate', 'title']) {
                await ctx.session.hook(request, async (e) => redactMessages(e['messages'], cwd, env));
            }
            await ctx.session.hook('prompt', async (e) => {
                const prompt = e['prompt'];
                // "warn" and "off" both mean: send what I typed. OpenCode has no way to attach a warning.
                if (!isRecord(prompt) || promptScanMode(env) !== 'block')
                    return;
                const names = (Array.isArray(prompt['files']) ? prompt['files'] : []).flatMap((f) => isRecord(f) ? ['name', 'filename', 'path', 'uri', 'url'].map((k) => f[k]).filter((v) => typeof v === 'string') : []);
                const secret = names.map(plainPath).find((n) => secretFileMentions(`@"${n}"`).length > 0);
                if (secret)
                    throw new Error(`hushout: prompt not sent, because it attaches a secret file (${secret}).`);
                if (typeof prompt['text'] === 'string')
                    prompt['text'] = redact(prompt['text'], cwd, env);
            });
        },
    };
}
export const opencode = {
    agent: 'opencode',
    label: 'OpenCode',
    setup: {
        format: 'opencode',
        userFile: ({ home, env }) => join(env['OPENCODE_CONFIG_DIR'] || join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'opencode'), 'plugins', 'hushout.js'),
        projectFile: ({ cwd }) => join(cwd, '.opencode', 'plugins', 'hushout.js'),
        next: 'Restart OpenCode to load the plugin.',
    },
    capabilities: [
        { what: 'output of successful tools, including file reads', covered: 'yes' },
        { what: 'output of failed commands and errors of failed tools', covered: 'yes' },
        { what: 'output of background and long-running commands', covered: 'yes' },
        { what: 'secrets typed into a prompt or attached with --file', covered: 'yes', note: 'the value is replaced; the prompt is sent' },
        { what: 'writing [REDACTED:...] markers into files', covered: 'partly', note: 'file tools only, not shell commands' },
        { what: 'if the plugin throws', covered: 'yes', note: 'OpenCode withholds the output' },
    ],
};
export default createPlugin();
