/**
 * Hook payloads captured from live runs on 2026-12-15 (Copilot CLI 1.0.127, Codex CLI 0.177.4, OpenCode 2.5.1, Windows), with ids and
 * paths replaced. The secret is passed in, so this file holds no token-shaped text.
 */
const log = (secret: string) => `10:01 deploy started\n10:01 using GITHUB_TOKEN=${secret}\n10:02 deploy finished OK\n`;
const codexBase = (cwd: string) => ({
  session_id: 's1',
  turn_id: 't1',
  transcript_path: '/home/u/.codex/sessions/2026/12/15/rollout-2026-12-15T16-12-08-s1.jsonl',
  cwd,
  model: 'gpt-x',
  permission_mode: 'default',
});

export const PAYLOADS = {
  claude: (secret: string, cwd: string) => ({
    session_id: 's1',
    transcript_path: '/home/u/.claude/projects/p/s1.jsonl',
    cwd,
    permission_mode: 'default',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'cat deploy.log' },
    tool_response: { stdout: log(secret), stderr: '', interrupted: false, isImage: false },
    tool_use_id: 'toolu_1',
  }),
  /** Copilot CLI running the hooks in a project's `.claude/settings.json`. */
  copilotCompat: (secret: string, cwd: string) => ({
    hook_event_name: 'PostToolUse',
    session_id: 's1',
    timestamp: '2026-12-15T21:14:39.686Z',
    cwd,
    tool_use_id: 'call_1',
    tool_name: 'Bash',
    tool_input: { command: 'cat deploy.log', description: 'Read the log' },
    tool_result: { result_type: 'success', text_result_for_llm: log(secret) + '<shellId: 0 completed with exit code 0>' },
  }),
  copilotCompatPrompt: (secret: string, cwd: string) => ({
    hook_event_name: 'UserPromptSubmit',
    session_id: 's1',
    timestamp: '2026-12-15T21:14:36.241Z',
    cwd,
    prompt: `my token is ${secret}`,
  }),
  /** Copilot CLI's own hook files (`.github/hooks/*.json`). */
  copilotNative: (secret: string, cwd: string) => ({
    sessionId: 's1',
    timestamp: 1797369256033,
    cwd,
    toolName: 'powershell',
    toolArgs: { command: 'cat deploy.log' },
    toolCallId: 'call_1',
    toolResult: { resultType: 'success', textResultForLlm: log(secret) },
  }),
  copilotNativePrompt: (secret: string, cwd: string) => ({
    sessionId: 's1',
    timestamp: 1797369256033,
    cwd,
    prompt: `my token is ${secret}`,
  }),
  codex: (secret: string, cwd: string) => ({
    ...codexBase(cwd),
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'cat deploy.log' },
    tool_response: log(secret),
    tool_use_id: 'exec-1',
  }),
  codexPrompt: (secret: string, cwd: string) => ({
    ...codexBase(cwd),
    hook_event_name: 'UserPromptSubmit',
    prompt: `my token is ${secret}`,
  }),
  /** What an OpenCode plugin sees after a tool call (OpenCode runs no command hooks of its own). */
  opencode: (secret: string, _cwd: string) => ({
    tool: 'shell',
    input: { command: 'cat deploy.log' },
    status: 'completed',
    result: { output: { exit: 0 }, content: [{ type: 'text', text: log(secret) }] },
  }),
};
