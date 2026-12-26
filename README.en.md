# agy-system-prompt

[中文文档](./README.md)

A zero-dependency, cross-platform **Google Antigravity CLI (`agy`) plugin** (also compatible with Antigravity App and IDE) that:

- **Injects custom system prompts before a session starts** via Antigravity's native `SessionStart` lifecycle hook (`injectSteps: [{ systemMessage }]`).
- **Survives `/compact` and automatic compaction without getting compacted away**: Antigravity's `SessionStart` hook only fires once per session, so earlier injected trajectory steps are summarized or dropped when compaction writes a `CHECKPOINT`. `agy-system-prompt` pairs `SessionStart` with a fast `PreInvocation` watcher that inspects `transcript.jsonl` checkpoints, `initialNumSteps`, and `/compact` commands—**emitting `{}` with zero duplication on normal turns, and immediately re-injecting verbatim right after any manual `/compact`, mid-turn auto-compaction, `/rewind`, or on-disk prompt edit**.
- **Supports layered configuration & ergonomic CLI workflows**: global prompts, workspace `.agents/system-prompt.md` auto-discovery, named profiles, one-off CLI environment variables (`AGY_SYSTEM_PROMPT="..." agy`), safe dynamic template variables, an in-chat `/system-prompt` skill, and optional native `always_on` rule synchronization.

## How It Works

```text
New Session
  │
  ▼
SessionStart Hook ──▶ Resolve layers (global / workspace / profile / env)
  │                   ──▶ Return injectSteps: [{ systemMessage }] before first model call
  ▼
Subsequent Turns & Tool Loops (PreInvocation)
  │
  ├─ No new CHECKPOINT / no rewind / unchanged digest ──▶ Return {} (zero token overhead)
  │
  ├─ New CHECKPOINT detected in transcript.jsonl (/compact or auto-compaction)
  ├─ Explicit /compact command or armed bare /compact flag
  ├─ Trajectory step regression or transcript truncation (/rewind)
  └─ Prompt edited on disk (hot-reload)
        │
        ▼
      Re-inject verbatim systemMessage immediately before the next model invocation
```

## Installation

Requires `agy` (Antigravity CLI) and Node.js 18+ (zero external runtime dependencies).

### 1. Install directly from GitHub

```bash
agy plugin install https://github.com/dann2333/agy-system-prompt
agy plugin list
```

You can also install from a local checkout (`agy plugin install ./agy-system-prompt`) or copy the folder to `.agents/plugins/agy-system-prompt/` for a single repository.

### 2. (Optional) Link the companion CLI onto your `PATH`

```bash
node ~/.gemini/config/plugins/agy-system-prompt/scripts/cli.mjs install-cli
```

Inside any `agy` session, you can also invoke `/system-prompt` to manage prompts interactively.

## Quick Start

### Global persistent system prompt

```bash
agy-system-prompt init
agy-system-prompt set "Always verify code changes by running tests before reporting completion."
agy-system-prompt show
agy-system-prompt test-compact
```

### Per-workspace prompt (VCS-friendly)

```bash
agy-system-prompt init --workspace
# Creates .agents/system-prompt.md
```

Discovery walks up from `cwd` to the nearest `.git` / `.jj` root (ordered root → subdirectory) and merges `.agents/system-prompt.md` and `.agents/system-prompt.json` (supporting `"mode": "append" | "prepend" | "replace"`).

### One-off session overrides via CLI environment variables

```bash
# Inline prompt for a single agy session (survives /compact automatically)
AGY_SYSTEM_PROMPT="Act as a strict security reviewer. Cite exact file paths and line numbers." agy

# Load prompt from file(s)
AGY_SYSTEM_PROMPT_FILE="./prompts/audit.md" agy

# Replace global prompt instead of appending
AGY_SYSTEM_PROMPT_MODE=replace AGY_SYSTEM_PROMPT="Respond in JSON only." agy

# Activate a saved profile for this session
AGY_SYSTEM_PROMPT_PROFILE=reviewer agy

# Bypass injection for a single session
AGY_SYSTEM_PROMPT_DISABLED=1 agy
```

### Named profiles

```bash
agy-system-prompt profile create reviewer "Focus on race conditions, edge cases, and backwards compatibility."
agy-system-prompt profile list
agy-system-prompt profile use reviewer
agy-system-prompt profile clear
```

## Persistence Strategies

Configure via `agy-system-prompt config set strategy <value>` or `AGY_SYSTEM_PROMPT_STRATEGY`:

| Strategy | Behavior |
| :--- | :--- |
| `auto` (default) | Injects at `SessionStart`, stays silent (`{}`) on normal turns, and automatically re-injects after `/compact`, auto-compaction, `/rewind`, missed `SessionStart`, or prompt edits. |
| `every-turn` | Injects at `SessionStart` and before every user turn (`invocationNum == 0`), plus mid-turn if auto-compaction occurs. |
| `hybrid` | Pairs with `agy-system-prompt sync-rule`: native `always_on` rule provides the baseline while hooks reinforce right after every compaction checkpoint. |
| `rule-only` | Hooks stay silent; relies solely on the `always_on` rule written by `agy-system-prompt sync-rule`. |

Optional periodic reinforcement in `auto` mode:

```bash
agy-system-prompt config set reinjectEveryNTurns 10
```

## Configuration

Stored at `~/.gemini/config/agy-system-prompt/config.json` (override with `AGY_SYSTEM_PROMPT_HOME`):

```json
{
  "enabled": true,
  "strategy": "auto",
  "activeProfile": null,
  "prompt": "",
  "promptFiles": ["prompt.md"],
  "workspaceAutoDiscover": true,
  "includeSubagents": false,
  "reinjectOnChange": true,
  "reinjectEveryNTurns": 0,
  "renderTemplates": true,
  "wrapTag": "persistent_system_prompt",
  "postCompactNote": "Context compaction occurred. The following persistent system instructions remain strictly in effect.",
  "separator": "\n\n---\n\n",
  "debug": false
}
```

### Dynamic Template Variables

Supported placeholders (unknown `{{...}}` tokens are preserved verbatim):
`{{cwd}}`, `{{workspace}}`, `{{workspace_name}}`, `{{model}}`, `{{git_branch}}`, `{{date}}`, `{{iso_date}}`, `{{conversation_id}}`, `{{event}}`.

## Verification & Testing

```bash
npm test                               # Run unit, integration, and schema validation tests
npm run sim                            # Run offline compaction & rewind simulation
agy plugin validate --strict .         # Validate with Antigravity CLI
```

## License

[MIT](./LICENSE)
