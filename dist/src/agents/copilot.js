/**
 * GitHub Copilot CLI. Experimental. Behaviour below was observed on 1.0.127 (Windows) by recording the requests sent to the model.
 *
 * Copilot runs hooks from two places, with different payloads, and can run both for one call:
 * - its own hook files (`~/.copilot/hooks/*.json`, `.github/hooks/*.json`): camelCase fields, no event name;
 * - a project's `.claude/settings.json`: Claude Code's event names, but the output is in `tool_result`.
 * Both honour the same answers (`modifiedResult` for output, `decision: block` for prompts), but a denied tool call is written
 * differently.
 *
 * - Failed shell commands go through postToolUse, so they can be redacted. So does output the model asks for while a command runs.
 * - BUT when a background command finishes after the model ended its turn, Copilot adds its full output to the conversation by
 *   itself, without running any hook. That output reaches the model unredacted.
 * - Other failed tools send postToolUseFailure, which can't be replaced, only annotated. Copilot shortens the error for the hook (the
 *   model saw a full path, the hook only "Path does not exist"), so hushout can miss a secret there.
 * - A hook that crashes or times out lets the original output through, silently.
 */
import { join } from 'node:path';
import { countMarkers } from '../markers.js';
import { EVENT_HINT } from './adapter.js';
import { patchMarkers } from './codex.js';
import { isRecord } from './identify.js';
const viaClaudeSettings = (p) => typeof p['hook_event_name'] === 'string';
/** Tool arguments are an object, or a JSON string in some versions. */
function toolArgs(p) {
    const a = p['toolArgs'] ?? p['tool_input'];
    if (typeof a !== 'string')
        return a;
    try {
        return JSON.parse(a);
    }
    catch {
        return a;
    }
}
function addedMarkers(tool, args) {
    if (tool === 'apply_patch') {
        const patch = isRecord(args) ? (args['patch'] ?? args['input'] ?? args['command']) : args;
        return typeof patch === 'string' ? patchMarkers(patch) : 0;
    }
    if (!isRecord(args))
        return 0;
    switch (tool) {
        case 'create':
        case 'Write':
            return countMarkers(args['file_text']);
        case 'edit':
        case 'Edit':
            return countMarkers(args['new_str']) - countMarkers(args['old_str']);
        default:
            return 0;
    }
}
function parse(p) {
    const name = p['toolName'] ?? p['tool_name'];
    const tool = typeof name === 'string' ? name : 'tool';
    const result = p['toolResult'] ?? p['tool_result'];
    if (result !== undefined || p[EVENT_HINT] === 'postToolUse') {
        const text = isRecord(result) ? (result['textResultForLlm'] ?? result['text_result_for_llm']) : undefined;
        return text === undefined ? { kind: 'unrecognised' } : { kind: 'output', tool, output: text };
    }
    if (p['error'] !== undefined)
        return { kind: 'failure', tool, error: p['error'] };
    if (typeof p['prompt'] === 'string')
        return { kind: 'prompt', prompt: p['prompt'] };
    if (p['hook_event_name'] === 'PostToolUse')
        return { kind: 'unrecognised' };
    const args = toolArgs(p);
    return args === undefined ? { kind: 'none' } : { kind: 'write', tool, markers: addedMarkers(tool, args) };
}
export const copilot = {
    agent: 'copilot',
    label: 'GitHub Copilot CLI',
    // Not attached in non-interactive runs (observed). Interactive runs are untested, so prompts with @secret-files are blocked.
    attachesMentions: true,
    setup: {
        format: 'copilot',
        userFile: ({ home, env }) => join(env['COPILOT_HOME'] || join(home, '.copilot'), 'hooks', 'hushout.json'),
        projectFile: ({ cwd }) => join(cwd, '.github', 'hooks', 'hushout.json'),
        events: {
            postToolUse: { timeout: 30 },
            postToolUseFailure: { timeout: 30 },
            preToolUse: { timeout: 10 },
            userPromptSubmitted: { timeout: 10 },
        },
        next: 'Restart Copilot CLI to load them. Hooks in a project run only if Copilot trusts that folder.',
        sample: (text, cwd) => ({
            sessionId: 'doctor',
            timestamp: 0,
            cwd,
            toolName: 'bash',
            toolArgs: { command: 'doctor' },
            toolResult: { resultType: 'success', textResultForLlm: text },
        }),
    },
    capabilities: [
        { what: 'output of successful tools, including file views', covered: 'yes' },
        { what: 'output of failed shell commands', covered: 'yes' },
        {
            what: 'output of commands that outlive their first wait (about 30 s) or run in the background',
            covered: 'partly',
            note: 'redacted when the model reads it, NOT when Copilot adds it by itself after the command finishes; start such commands with `hushout exec -- <command>`',
        },
        { what: 'errors of other failed tools', covered: 'no', note: 'Copilot does not let hooks replace them, and can hide the full text from hushout' },
        { what: 'secrets typed into a prompt', covered: 'yes', note: "the prompt is blocked; Copilot's documentation does not promise this" },
        { what: 'writing [REDACTED:...] markers into files', covered: 'partly', note: 'file tools only, not shell commands' },
        { what: 'if the hook crashes or times out', covered: 'no', note: 'Copilot lets the original output through, without a message' },
    ],
    parse,
    replaceOutput: (output, _note, p) => {
        const original = (p['toolResult'] ?? p['tool_result']);
        return {
            modifiedResult: {
                resultType: original['resultType'] ?? original['result_type'] ?? 'success',
                textResultForLlm: typeof output === 'string' ? output : JSON.stringify(output),
            },
        };
    },
    // Top level in both formats: Copilot ignores Claude Code's hookSpecificOutput here.
    warnFailure: (note) => ({ additionalContext: note }),
    blockPrompt: (reason) => ({ decision: 'block', reason }),
    warnPrompt: () => undefined,
    stopWrite: (reason, p) => {
        const deny = { permissionDecision: 'deny', permissionDecisionReason: reason };
        return viaClaudeSettings(p) ? { hookSpecificOutput: { hookEventName: 'PreToolUse', ...deny } } : deny;
    },
};
