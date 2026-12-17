/**
 * OpenAI Codex CLI. Experimental. Behaviour below was observed on 0.177.4 (Windows) by recording the requests sent to the model.
 *
 * - PostToolUse runs for successful and failed commands. `decision: block` replaces the output with `reason`. Claude Code's
 *   `updatedToolOutput` is ignored, and including it makes Codex ignore the block too, so never send both.
 * - Codex treats the replacement as a tool error and drops the exit status, which is not in the payload either. In "code mode" the
 *   tool call throws, which ends the model's script. `replaceOutput` therefore says that the command did run.
 * - Output a command prints while it is still running (including an early yield) reaches the model WITHOUT any hook.
 * - A hook that crashes or times out lets the original output through.
 */
import { join } from 'node:path';
import { redactStructuredOutput } from '../mcp.js';
import { markers } from '../markers.js';
import { isRecord } from './identify.js';
/** Only an identical marker removed in the same change can offset an addition. */
export function patchMarkers(patch) {
    const removed = new Map();
    let added = 0;
    for (const line of patch.split('\n')) {
        if (!line.startsWith('+') && !line.startsWith('-')) {
            removed.clear(); // file, hunk or unchanged context
            continue;
        }
        for (const marker of markers(line)) {
            const available = removed.get(marker) ?? 0;
            if (line.startsWith('-'))
                removed.set(marker, available + 1);
            else if (available)
                removed.set(marker, available - 1);
            else
                added++;
        }
    }
    return added;
}
export const redactCodexOutput = redactStructuredOutput;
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
        { what: 'completed command output (success)', covered: 'yes', note: 'Codex shows it to the model as a hook error without the exit status' },
        { what: 'completed command output (failure)', covered: 'yes' },
        { what: 'partial output, interactive polling and background commands', covered: 'no', note: 'Codex runs no hook for partial output; start such commands with `hushout exec -- <command>`' },
        { what: 'local transcripts and history', covered: 'no', note: 'raw values may remain in rollouts and SQLite. Run hushout scan --agent codex. For one-off jobs consider codex exec --ephemeral' },
        { what: 'MCP tool results', covered: 'partly', note: 'Codex 0.178.0 exposed MCP errors (isError). Filter text results on the server with hushout redact --mcp-result' },
        { what: 'writing [REDACTED:...] markers into files', covered: 'partly', note: 'apply_patch only, not shell commands' },
        { what: 'if the hook crashes or times out', covered: 'no', note: 'Codex lets the original output through' },
    ],
    parse,
    renderOutput: redactCodexOutput,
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
