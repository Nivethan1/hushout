# Roadmap

hushout is a **beta** (0.x). v1.0 will mean "stable within a clearly declared scope", not "complete protection": hushout reduces
accidental exposure and documents exactly what it can't cover. There's no date. v1.0 ships when the criteria below are met.

## v1.0 criteria

| Criterion | Status |
|---|---|
| No known critical or high-severity defects within the declared scope | ✅ |
| Automated tests pass on Windows, macOS and Linux with Node 22, 24 and 26 | ✅ CI |
| Live Claude Code sessions verified on Windows, macOS **and** Linux | ⏳ Windows. On macOS and Linux the real agent runs against a mock model in CI; [test reports](try-it.md) with a real model wanted |
| Interactive write-back approval prompt confirmed by hand, wording recorded | ⏳ verified in headless sessions only |
| Install, upgrade and uninstall verified for the plugin and npm | ✅ (Windows) |
| Worst-case performance linear, benchmarks published | ✅ [benchmarks](benchmarks.md) |
| Threat model, architecture and limitations documented | ✅ [threat model](threat-model.md), [architecture](architecture.md) |
| npm packages built in CI from the tested tag, with provenance | ✅ from 0.2.0 (see SECURITY.md) |
| Core behaviour stable (commands, marker format, hook output) for 2+ minor releases | ⏳ |
| Predictable configuration, if a config file is added ([#12](https://github.com/Nivethan1/hushout/issues/12)) | ⏳ design open |
| Feedback from independent users addressed | ❌ none yet |
| At least one outside contribution merged | ❌ none yet |

## Next

- **Failed commands:** gather feedback on the experimental `hushout exec` (README). The older `--wrap-secret-commands` option was removed
  in 0.5.0 because it could stop deny rules from matching.
- **Live macOS/Linux verification** via [test reports](try-it.md).
- **Prompt protection** ([#21](https://github.com/Nivethan1/hushout/issues/21)): shipped in 0.4.0 (blocks prompts with secrets or
  `@`-attached secret files). Next: feedback on false positives, and whether pasted images can be covered.
- **Configuration** ([#12](https://github.com/Nivethan1/hushout/issues/12)): settings exist since 0.4.0 (README, "Configuration");
  still to do: extra patterns and an ignore list.
- **OpenAI Codex**: equal priority with Claude Code; what is missing for **Supported** is in [compatibility.md](compatibility.md).
- **GitHub Copilot CLI** ([#18](https://github.com/Nivethan1/hushout/issues/18)), the other agent whose hooks can replace tool output.
- **More secret sources and formats** ([good first issues](https://github.com/Nivethan1/hushout/labels/good%20first%20issue)).

## Later

- Other transformations (split or partly printed values) if they can be done without false positives.
- `.env` discovery in monorepo subdirectories ([#10](https://github.com/Nivethan1/hushout/issues/10)).
- Streaming `scan` for very large transcripts ([#20](https://github.com/Nivethan1/hushout/issues/20)).

## Not planned

- Network features, telemetry or accounts. hushout stays local, dependency-free and offline.
- Claims of complete protection. Limits that come from the host agent are documented, not hidden.
