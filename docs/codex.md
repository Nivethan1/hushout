# Codex CLI on Windows

**Experimental.** This matrix covers Hushout built from source and Codex CLI 0.178.0 on Windows x64,
December 17, 2026. Each mock run used the real CLI or app server and a local Responses endpoint.
The endpoint saw every request sent to it. No production model was involved. The release on npm
can differ from this build. See [project status criteria](compatibility.md).

## Setup

Use a stable, trusted installation path. From a reviewed source build, run
`node dist/src/cli.js install --agent codex`. In Codex, run `/hooks`, inspect the exact commands
for PostToolUse, PreToolUse (apply_patch) and UserPromptSubmit and trust only the entries you reviewed.
Repeat after registration changes. Review changes to the executable itself even if the path stays the same.
Run `node dist/src/cli.js doctor --agent codex`. This checks the files and exercises synthetic decisions.
Only Codex can report actual activation. Keep these hooks synchronous. Avoid duplicate project and user registrations.
Remove the same scope with `node dist/src/cli.js uninstall --agent codex`.

## Observed boundaries

| Path | Model request | Local evidence |
|---|---|---|
| Successful command, failed command, known hex value | Trusted hook replaced each with redacted feedback | Original in CLI events and rollout |
| Prompt containing a synthetic token | App server reported Hushout blocked it, zero model requests | No general history guarantee |
| Patch adding a marker | Hushout denied it before writing | No file created |
| Ordinary patch in read-only sandbox | Codex rejected it independently | No file created |
| Partial output of a long command, interactive command or child with inherited output | **Exposed** on an early return, even if a later result is filtered | Original in events and rollout |
| Those commands started with `hushout exec --` | Markers and context through polling | No test value found in events or rollout |
| MCP text and structured response, success | Trusted hook replaced the result | Original in events and rollout |
| MCP tool result with `isError: true` | **Exposed** with trusted hooks | Original in events and rollout |
| MCP server filtered success and error before returning | Marker and context for each | No test value found in events or scanned home files |
| Explicit stdin prefilter with `hushout redact` | Marker and context | Marker in rollout |

A failed command here printed output and exited nonzero. An approval rejection or failure to start
is a different event. PostToolUse feedback can lose the tool's exit status and interrupt code mode.
Patch protection concerns new Hushout markers. Shell writes, arbitrary file APIs, secrets already in tool
arguments, attachments, terminal echo, detached processes and other agents' transcripts remain outside it.
The interactive fixture sent a harmless reply. Never type a credential at an interactive prompt.

## Choosing a path

- When output might be sensitive, explicitly review the **entire** command, including arguments,
  and start it with `hushout exec -- <program> [args...]` if permitted. Never approve the wrapper as
  a blanket prefix or use it to retry a denied command. It filters stdout and stderr separately.
  It cannot cover output sent elsewhere, or a value split across separate streams.
- For a one-off task, prefilter text before passing it on stdin. Consider `codex exec --ephemeral --disable shell_tool -`
  when shell access is unnecessary. In the lab this omitted the shell and polling tools. Other tools may still be
  available. Ephemeral mode alone sent raw data and emitted raw MCP events, though no test value was found
  in the fresh home. It does not scrub terminal capture, external logs or existing records.
- `history.persistence="none"` alone left the test prompt in rollout JSONL and SQLite write-ahead logs.
  Run `hushout scan --agent codex` from the relevant project to check selected files in CODEX_HOME
  (default ~/.codex). The command reads current and archived sessions, history, session index, the default
  TUI log and versioned state, thread_history and logs SQLite files, WALs and journals. It reports file counts
  only. Exit 0 means no match in checked data, 1 possible exposure (even if some records were unavailable), 2 incomplete or no selected files.
  This is a raw UTF-8 search with 8 KiB overlap, without opening a database connection. Other locations,
  encodings, fragmented values, changing files and unrecognised secrets may escape detection. Stale data
  and false positives can be counted. Rotate exposed credentials. No records are modified.
- If you operate an MCP server, pass **one** JSON tool result through `hushout redact --mcp-result`
  before returning it. Use stdin and read the filtered JSON on stdout. On any error return a generic
  error without raw content. Do this for both success and failure. The filter accepts text content,
  optional structuredContent and isError. It can change keys, types expected by downstream consumers
  or numeric precision. Validate your result schema. Do not wrap a JSON-RPC stream or a third-party server.
  Binary content and other envelopes are unsupported. Structured fields are recognised only under a few
  names (`password`, `api_key`, `access_token` and similar) and only with letters, digits and `_+.~/=-`; values from `.env`
  and known token formats are redacted anywhere. Other credentials in structured data can pass.

## Why a completion hook cannot fix every return

[Codex hooks](https://developers.openai.com/codex/hooks/) allow blocking feedback after a tool runs.
[0.178.0 command handling](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/core/src/tools/context.rs#L501-L506)
skips feedback while a process ID is present.
[A later poll](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/core/src/tools/handlers/unified_exec/write_stdin.rs#L142-L155)
can deliver the final hook. There is no safe duration threshold. Request hooks are diagnostic.
Hushout does not rewrite commands or grant approvals. See [Codex settings](https://developers.openai.com/codex/config-reference/),
[non-interactive runs](https://developers.openai.com/codex/noninteractive/) and
[app-server events](https://developers.openai.com/codex/app-server/).

## Repeat the synthetic checks

Build with Node 22+ in an isolated checkout. Use an absolute native executable path. The first two probes
create fresh local homes under node_modules. They leave synthetic evidence for inspection.

```powershell
npm.cmd run build
node scripts/codex-loopback.mjs $codex
node scripts/codex-boundaries.mjs $codex
```

For trusted tests use a new, unsigned-in lab home and a separate empty project directory outside
the system temp folder. Use this lab-only config.toml before starting Codex.

```toml
model = "mock"
model_provider = "mock"
sandbox_mode = "read-only"
[features]
prefer_mxc = true
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:9/v1"
wire_api = "responses"
requires_openai_auth = false
```

Set CODEX_HOME to that home in a dedicated terminal, install the hooks from this checkout, then start
Codex in the project, review `/hooks` and quit. Use a ready Windows sandbox. No trust or sandbox setup
is automated. Run from the same checkout.

```powershell
node scripts/codex-trusted.mjs $codex $env:CODEX_HOME $project
```

The script requires trusted entries pointing to this build and checks the prompt decision through
the local app server. It exercises only synthetic fixtures in a fresh project subdirectory.
A zero exit includes deliberate controls labelled **observed gap**. Inspect every row. A model name
on patch tests selects client tool metadata only. All model traffic goes to loopback.
