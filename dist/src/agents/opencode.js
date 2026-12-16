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
 * - Instruction files such as AGENTS.md are sent as system text, which no tool hook sees.
 * - If `setup` throws, OpenCode runs without the plugin and says nothing, so setup must not throw half-way.
 * - `http.request` gives the final request to the model provider. Redacting it again catches whatever the other hooks miss.
 * - OpenCode's plugin API is still changing. A renamed tool hook is refused, and hushout then stops the model requests. A renamed
 *   session hook is accepted silently; `context` and `http.request` back each other up.
 */
import { join } from 'node:path';
import { countMarkers } from '../markers.js';
import { promptScanMode, secretFileMentions } from '../prompt.js';
import { createRedactor, redactDeep } from '../redact.js';
import { collectKnownSecrets } from '../secrets.js';
import { patchMarkers } from './codex.js';
import { isRecord } from './identify.js';
const MODEL_REQUESTS = ['context', 'compaction', 'generate', 'title'];
const redactorFor = (cwd, env) => createRedactor(collectKnownSecrets({ cwd, env }));
function redact(value, cwd, env, hits = new Map(), redactor) {
    try {
        return redactDeep(value, redactor ?? redactorFor(cwd, env), hits);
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
 * Redact the system text and messages of one model request in place: text and tool results. Reasoning and tool calls are left as they are, because
 * providers may sign or validate them. With prompt scanning off, text the user typed is left alone too.
 */
function redactMessages(e, cwd, env) {
    const typedToo = promptScanMode(env) === 'block';
    const slots = [];
    const system = e['system'];
    if (typeof system === 'string')
        slots.push({ holder: e, key: 'system' });
    else if (Array.isArray(system)) {
        system.forEach((part, i) => slots.push(isRecord(part) ? { holder: part, key: 'text' } : { holder: system, key: String(i) }));
    }
    for (const m of Array.isArray(e['messages']) ? e['messages'] : []) {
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
    if (slots.length === 0)
        return;
    const redactor = redactorFor(cwd, env);
    for (const { holder, key } of slots) {
        // Only replace what changed: a result can hold values that don't survive a copy.
        const hits = new Map();
        const clean = redact(holder[key], cwd, env, hits, redactor);
        if (hits.size > 0)
            holder[key] = clean;
    }
}
/** Where provider APIs carry conversation text. Everything else (model, ids, options, provider credentials) must stay as it is. */
const CONTENT = new Set(['system', 'instructions', 'messages', 'input', 'prompt', 'contents', 'systemInstruction', 'system_instruction']);
/** Parts written by the model: it only saw markers, and providers may have signed them or validate them as JSON. */
const FROM_MODEL = new Set(['thinking', 'redacted_thinking', 'reasoning', 'tool_use', 'function_call', 'custom_tool_call']);
const FROM_MODEL_KEYS = new Set(['role', 'type', 'tool_calls', 'function_call', 'functionCall', 'toolUse', 'reasoningContent', 'encrypted_content']);
/** Redact the conversation text of a provider request. Returns the same object if nothing matched. */
function redactBody(body, cwd, env) {
    if (typeof body === 'string')
        return redact(body, cwd, env);
    if (!isRecord(body))
        return body;
    const texts = [];
    const walk = (v, visit) => {
        if (typeof v === 'string')
            return /^data:[^,\s]*;base64,/.test(v) ? v : visit(v);
        if (Array.isArray(v))
            return v.map((x) => walk(x, visit));
        if (!isRecord(v) || FROM_MODEL.has(v['type']) || 'thoughtSignature' in v)
            return v;
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, FROM_MODEL_KEYS.has(k) ? x : walk(x, visit)]));
    };
    const content = (o, visit) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, CONTENT.has(k) ? walk(v, visit) : k === 'request' && isRecord(v) ? content(v, visit) : v]));
    content(body, (s) => (texts.push(s), s));
    const hits = new Map();
    const clean = redact(texts, cwd, env, hits);
    let i = 0;
    return hits.size ? content(body, () => clean[i++]) : body;
}
async function redactRequest(e, cwd, env) {
    // The final request doesn't say which text the user typed, so with prompt scanning off it is left to the other hooks.
    if (promptScanMode(env) !== 'block')
        return;
    const request = e['request'];
    if (!(request instanceof Request))
        throw new Error('hushout: withheld because this OpenCode version sends requests in a form hushout does not know.');
    const encoding = request.headers.get('content-encoding');
    if (encoding && encoding !== 'identity')
        throw new Error(`hushout: withheld because the request is compressed (${encoding}) and can't be checked.`);
    const text = await request.clone().text();
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        body = text;
    }
    const clean = redactBody(body, cwd, env);
    if (clean === body)
        return;
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    e['request'] = new Request(request, { headers, body: typeof clean === 'string' ? clean : JSON.stringify(clean) });
}
export function createPlugin(env = process.env) {
    return {
        id: 'hushout',
        setup: async (ctx) => {
            const dir = ctx.location?.directory;
            const cwd = typeof dir === 'string' ? dir : process.cwd();
            // Never let one refused hook end the setup: OpenCode would carry on without any of them.
            const refused = [];
            const on = async (domain, name, fn) => {
                try {
                    await ctx[domain].hook(name, fn);
                }
                catch {
                    refused.push(name);
                }
            };
            await on('tool', 'execute.before', async (e) => {
                const n = addedMarkers(e['tool'], e['input']);
                if (n > 0) {
                    throw new Error(`hushout: this ${e['tool']} call would write ${n} [REDACTED:...] marker(s) into a file. They stand for real secret values ` +
                        'you never saw, so writing them would destroy the real values. Change only the other lines.');
                }
            });
            await on('tool', 'execute.after', async (e) => {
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
            for (const request of MODEL_REQUESTS) {
                await on('session', request, async (e) => redactMessages(e, cwd, env));
            }
            await on('session', 'http.request', (e) => redactRequest(e, cwd, env));
            await on('session', 'prompt', async (e) => {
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
            if (refused.length > 0) {
                const message = `hushout: stopped, because this OpenCode version does not accept the hook(s) ${refused.join(', ')}. Update hushout, or remove it with \`hushout uninstall --agent opencode\`.`;
                console.error(message);
                for (const name of ['prompt', ...MODEL_REQUESTS, 'http.request']) {
                    await on('session', name, async () => {
                        throw new Error(message);
                    });
                }
            }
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
        { what: 'secrets in instruction files such as AGENTS.md', covered: 'yes' },
        { what: 'if the plugin throws', covered: 'yes', note: 'OpenCode withholds the output' },
        { what: 'if OpenCode does not load the plugin file at all', covered: 'no', note: 'OpenCode continues without a message' },
    ],
};
export default createPlugin();
