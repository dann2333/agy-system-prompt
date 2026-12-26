---
name: system-prompt
description: >-
  Inspect, edit, switch, or test the fixed ~/.gemini/system-prompt.md file
  injected verbatim by the agy-system-prompt plugin before session start and
  preserved across /compact and auto-compaction.
---

# Persistent System Prompt Manager (`/system-prompt`)

Help the user inspect, edit, switch, or verify the fixed injection file under
`~/.gemini/` managed by `agy-system-prompt` (default: `~/.gemini/system-prompt.md`).

## Locating the CLI

```bash
if command -v agy-system-prompt >/dev/null 2>&1; then
  CLI="agy-system-prompt"
else
  CLI="node ~/.gemini/config/plugins/agy-system-prompt/scripts/cli.mjs"
fi
```

## Common Workflows

1. **Inspect current fixed file and status**:
   - Run `$CLI status` and `$CLI show`.
   - Report the resolved file path (default `~/.gemini/system-prompt.md`),
     file size, SHA-256 digest, and enabled state.

2. **Initialize or update the fixed file**:
   - Create starter file: `$CLI init`
   - Replace full contents: `$CLI set "<prompt text>"` or `$CLI set --file /path/to/prompt.md`
   - Switch to a different fixed filename under `~/.gemini/`: `$CLI use inject.md`
     (writes `{"file": "inject.md"}` into `~/.gemini/agy-system-prompt.json`).

3. **Verify verbatim compaction persistence**:
   - Run `$CLI test-compact` to confirm the entire file is injected verbatim at
     `SessionStart` and re-injected verbatim after `/compact`, mid-turn
     auto-compaction, and `/rewind` without duplicating on normal turns.
