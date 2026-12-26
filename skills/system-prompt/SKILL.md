---
name: system-prompt
description: >-
  Inspect, edit, switch profiles, or test persistent system prompts managed by
  the agy-system-prompt plugin. Use when the user wants to configure system
  prompts that inject before session start and survive /compact and
  auto-compaction.
---

# Persistent System Prompt Manager (`/system-prompt`)

Help the user inspect, configure, or verify their persistent system prompts for
Antigravity CLI using the bundled `agy-system-prompt` CLI tool.

## Locating the CLI

Prefer `agy-system-prompt` if installed on `PATH`; otherwise run the bundled
script directly with Node.js:

```bash
if command -v agy-system-prompt >/dev/null 2>&1; then
  CLI="agy-system-prompt"
else
  CLI="node ~/.gemini/config/plugins/agy-system-prompt/scripts/cli.mjs"
fi
```

## Common Workflows

1. **Inspect active prompt, sources, and strategy**:
   - Run `$CLI status` and `$CLI show`.
   - Summarize which layers are active (global config, profiles, workspace
     `.agents/system-prompt.md`, and session env vars), total size, and active
     compaction persistence strategy (`auto`, `every-turn`, `hybrid`, or
     `rule-only`).

2. **Initialize or update prompts**:
   - Global prompt: `$CLI init` then `$CLI set "<prompt text>"` (or edit
     `~/.gemini/config/agy-system-prompt/prompt.md`).
   - Workspace prompt: `$CLI init --workspace` then `$CLI set --workspace "<prompt text>"`
     (writes `.agents/system-prompt.md` in the project root).
   - Register additional files: `$CLI add-file /path/to/prompt.md`.

3. **Switch or create named profiles**:
   - List profiles: `$CLI profile list`
   - Create profile: `$CLI profile create <name> "<prompt text>"`
   - Activate profile: `$CLI profile use <name>`
   - Deactivate profile: `$CLI profile clear`

4. **Verify compaction persistence**:
   - Run `$CLI test-compact` to simulate `SessionStart`, normal turns (verifying
     zero duplicate injections), manual `/compact`, mid-turn auto-compaction,
     and `/rewind` recovery.

5. **Optional native `always_on` rule sync**:
   - If the user also wants Antigravity's native `always_on` rule layer (under
     `~/.gemini/config/rules/agy-system-prompt.md`), run `$CLI sync-rule` and
     optionally switch strategy with `$CLI config set strategy hybrid` or
     `rule-only`.
