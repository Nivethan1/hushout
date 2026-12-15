/**
 * Claude Code hooks: PostToolUse (redact), PostToolUseFailure (warn) and PreToolUse (guard against writing markers back).
 *
 * Reads the hook event JSON from stdin. If the tool output contains secrets,
 * prints a `hookSpecificOutput.updatedToolOutput` with the same shape but the
 * secrets replaced, so the model never sees them.
 *
 * Docs: https://code.claude.com/docs/en/hooks (PostToolUse → updatedToolOutput)
 *
 * Failure policy: fail CLOSED. If redaction throws, the output is withheld
 * (every string replaced with a notice) unless HUSHOUT_FAIL_OPEN=1.
 */
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { identifyAgent, isRecord, type Agent } from './agents/identify.js';
import { adapterFor } from './agents/registry.js';
import { runAgentHook } from './agents/run.js';
import { EVENT_HINT } from './agents/adapter.js';
import { countMarkers } from './markers.js';
import { createRedactor, redactDeep, summarize, withholdDeep, type Hits } from './redact.js';
import { collectKnownSecrets } from './secrets.js';
import { scanPrompt } from './prompt.js';
import { wrapCommand } from './wrap.js';

export interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  /** UserPromptSubmit: the text the user submitted. */
  prompt?: unknown;
  /** PostToolUseFailure: description of what went wrong (may include the command's output). */
  error?: unknown;
  cwd?: string;
}

/**
 * PostToolUseFailure (e.g. a Bash command that exits non-zero) CANNOT replace what Claude sees.
 * Claude Code only honours output replacement on PostToolUse. The best we can do is detect the
 * exposure and tell the model (and, through it, the user) so the credential can be rotated.
 */
function runFailureHook(input: HookInput, env: NodeJS.ProcessEnv, home?: string): HookResult {
  const hits: Hits = new Map();
  try {
    const known = collectKnownSecrets({ cwd: input.cwd ?? process.cwd(), env, home });
    redactDeep([input.error, input.tool_response], createRedactor(known), hits);
  } catch {
    return { hits };
  }
  if (hits.size === 0) return { hits };
  return {
    hits,
    output: {
      hookSpecificOutput: {
        hookEventName: 'PostToolUseFailure',
        additionalContext:
          `hushout WARNING: this failed ${input.tool_name ?? 'tool'} call's output contained secret values (${summarize(hits)}) ` +
          'that could NOT be redacted, because Claude Code does not allow hooks to replace the output of failed tool calls. ' +
          'Do not repeat, quote, store, transmit or use these values; refer to them only by variable name. ' +
          'Tell the user that these credentials were exposed to the model in this session so they can rotate them.',
      },
    },
  };
}

export interface HookResult {
  /** JSON to print on stdout, or undefined to print nothing (no change). */
  output?: object;
  hits: Hits;
  /** Message for stderr when hushout could not protect this call. Names only, never values. */
  warning?: string;
  /** Exit status for the hook process (default 0). */
  exitCode?: number;
}

function readExisting(path: unknown, cwd: string | undefined): string {
  if (typeof path !== 'string') return '';
  try {
    const p = isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path);
    return statSync(p).size <= 10 * 1024 * 1024 ? readFileSync(p, 'utf8') : '';
  } catch {
    return '';
  }
}

/**
 * How many [REDACTED:...] markers a file-writing tool call would ADD. Markers already in the file (or in the text
 * an edit replaces) don't count, so editing docs or tests that mention markers is not affected.
 */
export function addedMarkers(toolName: string | undefined, toolInput: unknown, cwd?: string): number {
  if (!toolInput || typeof toolInput !== 'object') return 0;
  const i = toolInput as Record<string, unknown>;
  switch (toolName) {
    case 'Write':
      return countMarkers(i['content']) - countMarkers(readExisting(i['file_path'], cwd));
    case 'Edit':
      return countMarkers(i['new_string']) - countMarkers(i['old_string']);
    case 'MultiEdit':
      return Array.isArray(i['edits'])
        ? i['edits'].reduce(
            (n: number, e: Record<string, unknown>) => n + countMarkers(e?.['new_string']) - countMarkers(e?.['old_string']),
            0,
          )
        : 0;
    case 'NotebookEdit':
      return countMarkers(i['new_source']);
    default:
      return 0;
  }
}

/**
 * PreToolUse guard: the model only ever saw [REDACTED:...] markers, so if it rewrites a file with them, the real
 * secret in that file would be replaced by the marker text. Ask the user before such a write instead of letting it
 * silently destroy a credential.
 */
function runWriteGuard(input: HookInput): HookResult {
  const added = addedMarkers(input.tool_name, input.tool_input, input.cwd);
  if (added <= 0) return { hits: new Map() };
  return {
    hits: new Map(),
    output: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason:
          `hushout: this ${input.tool_name} would write ${added} [REDACTED:...] marker(s) into the file. ` +
          'Those markers stand for real secret values the model never saw, so writing them would replace the real ' +
          'values. Approve only if the markers belong in the file (for example, documentation).',
      },
    },
  };
}

/** Experimental, opt-in: see src/wrap.ts. Never decides permission; Claude Code checks the rewritten command as usual. */
function runBashWrap(input: HookInput, env: NodeJS.ProcessEnv, home?: string): HookResult {
  const none = { hits: new Map() };
  if (env['HUSHOUT_WRAP_SECRET_COMMANDS'] !== '1') return none;
  const i = input.tool_input as Record<string, unknown> | undefined;
  if (!i || i['run_in_background'] === true) return none;
  let names: string[] = [];
  try {
    names = [...new Set(collectKnownSecrets({ cwd: input.cwd ?? process.cwd(), env, home }).map((k) => k.name))];
  } catch {
    /* file-based triggers still apply */
  }
  const wrapped = wrapCommand(i['command'], names);
  if (!wrapped) return none;
  return { hits: new Map(), output: { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...i, command: wrapped } } } };
}

/** UserPromptSubmit: see src/prompt.ts. Messages name rules and files, never values. */
function runPromptScan(input: HookInput, env: NodeJS.ProcessEnv, home?: string): HookResult {
  if (typeof input.prompt !== 'string') return { hits: new Map() };
  const { mode, hits, files } = scanPrompt(input.prompt, input.cwd ?? process.cwd(), env, home);
  if (hits.size === 0 && files.length === 0) return { hits };
  const what = [
    hits.size ? `what looks like a secret value (${summarize(hits)})` : '',
    files.length ? `an attached secret file (${files.map((f) => '@' + f).join(', ')}), whose content Claude Code sends without hushout seeing it` : '',
  ]
    .filter(Boolean)
    .join(' and ');
  if (mode === 'warn') {
    return {
      hits,
      output: {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext:
            `hushout WARNING: the user's prompt contains ${what}. Do not repeat, quote, store or transmit secret values; refer to ` +
            'them by name. Remind the user that these values were sent to the model and may need rotating.',
        },
      },
    };
  }
  return {
    hits,
    output: {
      decision: 'block',
      // Keeps the prompt out of Claude Code's block message. Only honoured inside hookSpecificOutput (verified on 2.1.339).
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
      reason:
        `hushout: this prompt was NOT sent, because it contains ${what}. ` +
        (files.length ? 'Ask Claude to read the file instead (e.g. "check .env"), so hushout can redact the values. ' : '') +
        (hits.size ? 'Remove the value and refer to it by name (e.g. "the STRIPE_SECRET_KEY in .env"). ' : '') +
        'Claude Code may still keep the prompt in local history. To allow such prompts, set HUSHOUT_PROMPT_SCAN=warn or off.',
    },
  };
}

const AGENT_NAMES: Record<Agent, string> = {
  claude: 'Claude Code',
  copilot: 'GitHub Copilot CLI',
  codex: 'OpenAI Codex',
  unknown: 'an agent hushout does not recognise',
};

/**
 * A payload reached a hook that can't answer it: another agent's, or a format that changed. hushout can't redact it, and must not look as if it had.
 *
 * Exit status, from live runs: 2 is the only one whose message both Copilot CLI (shown to the user) and Codex (replaces the
 * output) surface, so it is used when a secret was found. Printing a warning does NOT hide the output in Copilot.
 * Without a secret the status is 1, which never changes what the agent does with the output.
 */
function runForeignPayload(input: HookInput, agent: Agent, expected: Agent, env: NodeJS.ProcessEnv, home?: string): HookResult {
  const hits: Hits = new Map();
  const { tool_input: _call, toolArgs: _args, ...rest } = input as Record<string, unknown>;
  const isToolOutput = input.hook_event_name === 'PostToolUse' || rest[EVENT_HINT] === 'postToolUse' || 'toolResult' in rest || 'result' in rest;
  let scanned = true;
  try {
    const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
    redactDeep(rest, createRedactor(collectKnownSecrets({ cwd, env, home })), hits);
  } catch {
    scanned = false;
  }
  const who = `hushout: this hook data came from ${AGENT_NAMES[agent]}, not ${AGENT_NAMES[expected]}, so hushout could NOT redact it.`;
  if (hits.size === 0 && scanned) {
    return { hits, exitCode: 1, warning: `${who} Do not rely on hushout in this agent.` };
  }
  const found = hits.size ? `It contains secret values (${summarize(hits)})` : 'It could not be checked for secrets';
  return {
    hits,
    // Only tool output: on other events status 2 would block the user's prompt or tool call.
    exitCode: isToolOutput ? 2 : 1,
    warning: `${who} ${found}, which the model may have seen. Rotate any real credential; do not rely on hushout in this agent.`,
  };
}

const MALFORMED: HookResult = {
  hits: new Map(),
  // Status 1, not 2: the event is unknown, and 2 could block a prompt or a tool call.
  exitCode: 1,
  warning: 'hushout: hook input was not a valid JSON object; nothing was checked or redacted.',
};

/** Parse the raw hook input and run the hook. Never echoes the input: it may contain secrets. */
export function runHookText(raw: string, env: NodeJS.ProcessEnv = process.env, home?: string, expected?: Agent, event?: string): HookResult {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return MALFORMED;
  }
  if (!isRecord(input)) return MALFORMED;
  // For agents whose payloads don't say which event they are; the installed command does.
  return runHook(event && typeof input['hook_event_name'] !== 'string' ? { ...input, [EVENT_HINT]: event } : input, env, home, expected);
}

/**
 * `expected` is the agent named with `--agent`. It matters when an agent changes its format: without it the payload would be taken
 * for Claude Code's and answered in a way the agent ignores; with it, hushout notices and warns. `claude` skips the guessing.
 */
export function runHook(input: HookInput, env: NodeJS.ProcessEnv = process.env, home?: string, expected?: Agent): HookResult {
  const hits: Hits = new Map();
  const agent = expected === 'claude' ? 'claude' : identifyAgent(input);
  if (expected && agent !== expected) return runForeignPayload(input, agent, expected, env, home);
  const adapter = adapterFor(agent);
  if (adapter) return runAgentHook(adapter, input as Record<string, unknown>, env, home) ?? runForeignPayload(input, 'unknown', agent, env, home);
  if (agent !== 'claude') return runForeignPayload(input, agent, 'claude', env, home);
  if (input.hook_event_name === 'UserPromptSubmit') return runPromptScan(input, env, home);
  if (input.hook_event_name === 'PreToolUse') return input.tool_name === 'Bash' ? runBashWrap(input, env, home) : runWriteGuard(input);
  if (input.hook_event_name === 'PostToolUseFailure') return runFailureHook(input, env, home);
  if (input.hook_event_name !== 'PostToolUse' || input.tool_response === undefined) return { hits };

  try {
    const known = collectKnownSecrets({ cwd: input.cwd ?? process.cwd(), env, home });
    const redacted = redactDeep(input.tool_response, createRedactor(known), hits);
    if (hits.size === 0) return { hits };
    return {
      hits,
      output: {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          updatedToolOutput: redacted,
          additionalContext:
            `hushout redacted secret values from this ${input.tool_name ?? 'tool'} output (${summarize(hits)}). ` +
            'The [REDACTED:...] markers are intentional. Refer to these values by variable name; do not try to print, ' +
            'decode or reconstruct them, and never write the markers back into a file (edit only the other lines).',
        },
      },
    };
  } catch (err) {
    if (env['HUSHOUT_FAIL_OPEN'] === '1') return { hits };
    const msg = `[hushout: output withheld because redaction failed: ${(err as Error).message}]`;
    return {
      hits,
      output: {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          updatedToolOutput: withholdDeep(input.tool_response, msg),
        },
      },
    };
  }
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
