/**
 * OpenAI Codex CLI. Experimental. Behaviour below was observed on 0.177.4 (Windows) by recording the requests sent to the model.
 *
 * - PostToolUse runs for successful and failed commands. `decision: block` replaces the output with `reason`. Claude Code's
 *   `updatedToolOutput` is ignored, and including it makes Codex ignore the block too, so never send both.
 * - Codex treats the replacement as a tool error and drops the exit status, which is not in the payload either. In "code mode" the
 *   tool call throws, which ends the model's script. `replaceOutput` therefore says that the command did run.
 * - Output a command prints while it is still running (after about 10 s) reaches the model WITHOUT any hook.
 * - A hook that crashes or times out lets the original output through.
 */
import { join } from 'node:path';
import { countMarkers } from '../markers.js';
import { isRecord } from './identify.js';
/** Markers an apply_patch call would add: on added lines, minus those on removed lines. */
export function patchMarkers(patch) {
    let n = 0;
    for (const line of patch.split('\n')) {
        if (line.startsWith('+'))
            n += countMarkers(line);
        else if (line.startsWith('-'))
            n -= countMarkers(line);
    }
    return n;
}
function parse(p) {
    const tool = typeof p['tool_name'] === 'string' ? p['tool_name'] : 'tool';
    switch (p['hook_event_name']) {
        case 'PostToolUse':
            return p['tool_response'] === undefined ? { kind: 'unrecognised' } : { kind: 'output', tool, output: p['tool_response'] };
        case 'UserPromptSubmit':
            return typeof p['prompt'] === 'string' ? { kind: 'prompt', prompt: p['prompt'] } : { kind: 'none' };
        case 'PreToolUse': {
            const input = p['tool_input'];
            const patch = isRecord(input) ? input['command'] : undefined;
            return tool === 'apply_patch' && typeof patch === 'string' ? { kind: 'write', tool, markers: patchMarkers(patch) } : { kind: 'none' };
        }
        default:
            return { kind: 'none' };
    }
}
export const codex = {
    agent: 'codex',
    label: 'OpenAI Codex',
    attachesMentions: false,
    setup: {
        format: 'claude',
        userFile: ({ home, env }) => join(env['CODEX_HOME'] || join(home, '.codex'), 'hooks.json'),
        projectFile: ({ cwd }) => join(cwd, '.codex', 'hooks.json'),
        events: {
            PostToolUse: { timeout: 30 },
            PreToolUse: { matcher: 'apply_patch', timeout: 10 },
            UserPromptSubmit: { timeout: 10 },
        },
        next: 'Codex runs new hooks only after you approve them: start codex, run /hooks, and trust the hushout entries. Repeat after updates that change them.',
        sample: (text, cwd) => ({
            session_id: 'doctor',
            turn_id: 'doctor',
            transcript_path: null,
            cwd,
            hook_event_name: 'PostToolUse',
            tool_name: 'Bash',
            tool_input: { command: 'doctor' },
            tool_response: text,
        }),
    },
    capabilities: [
        { what: 'output of successful commands', covered: 'yes', note: 'Codex shows it to the model as a hook error without the exit status' },
        { what: 'output of failed commands', covered: 'yes' },
        { what: 'output of commands still running after about 10 s', covered: 'no', note: 'Codex runs no hook for partial output; start such commands with `hushout exec -- <command>`' },
        { what: 'secrets typed into a prompt', covered: 'yes', note: 'the prompt is blocked' },
        { what: 'writing [REDACTED:...] markers into files', covered: 'partly', note: 'apply_patch only, not shell commands' },
        { what: 'if the hook crashes or times out', covered: 'no', note: 'Codex lets the original output through' },
    ],
    parse,
    replaceOutput: (output, note) => ({
        decision: 'block',
        reason: '[hushout: the tool call ran. This is its output with secret values replaced, not an error. Its exit status is not available.]\n' +
            (typeof output === 'string' ? output : JSON.stringify(output)),
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note },
    }),
    blockPrompt: (reason) => ({ decision: 'block', reason }),
    warnPrompt: (note) => ({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } }),
    stopWrite: (reason) => ({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }),
};
