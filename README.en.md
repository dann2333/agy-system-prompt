# agy-system-prompt

[中文文档](./README.md)

A zero-dependency, cross-platform **Google Antigravity CLI (`agy`) plugin** (also compatible with Antigravity App and IDE):

- **Fixedly reads `~/.gemini/system-prompt.md` and injects the entire file verbatim**: Works out of the box with zero configuration—or point to any other fixed filename under `~/.gemini/` (e.g. `~/.gemini/inject.md`). The entire UTF-8 file is injected byte-for-byte with **no 24 KB truncation cap, no wrapper tags, and no template mutation**.
- **Injects before session start**: Uses Antigravity's native `SessionStart` lifecycle hook to inject the full file as a `systemMessage` before the first model call.
- **Survives `/compact` and automatic compaction**: Antigravity fires `SessionStart` only once per conversation, so earlier injected steps are summarized away when compaction writes a `CHECKPOINT`. `agy-system-prompt` pairs `SessionStart` with a fast `PreInvocation` watcher that inspects `transcript.jsonl` checkpoints, `initialNumSteps`, and `/compact` commands—**emitting `{}` with zero duplication on normal turns, and immediately re-injecting the entire file verbatim after any manual `/compact`, mid-turn auto-compaction, `/rewind`, or on-disk file edit**.

## How It Works

```text
New Session
  │
  ▼
SessionStart Hook ──▶ Read ~/.gemini/system-prompt.md in full, verbatim
  │                   ──▶ Return injectSteps: [{ systemMessage }] before first model call
  ▼
Subsequent Turns & Tool Loops (PreInvocation)
  │
  ├─ No new CHECKPOINT / no rewind / file unchanged ──▶ Return {} (zero token overhead)
  │
  ├─ New CHECKPOINT in transcript.jsonl (/compact or auto-compaction)
  ├─ Explicit /compact command
  ├─ Trajectory step regression or transcript truncation (/rewind)
  └─ Injection file modified on disk (SHA-256 changed)
        │
        ▼
      Re-inject the entire file verbatim before the next model invocation
```

## Installation

Requires `agy` (Antigravity CLI) and Node.js 18+ (zero runtime dependencies).

### 1. Install directly from GitHub

```bash
agy plugin install https://github.com/dann2333/agy-system-prompt
agy plugin list
```

### 2. Write your fixed prompt file at `~/.gemini/system-prompt.md`

No extra config is required—create or edit `~/.gemini/system-prompt.md`:

```bash
cat > ~/.gemini/system-prompt.md <<'EOF'
Write your full persistent system prompt here.
The entire file is injected verbatim at SessionStart and automatically re-injected after /compact.
EOF
```

### 3. (Optional) Link the companion CLI onto your `PATH`

```bash
node ~/.gemini/config/plugins/agy-system-prompt/scripts/cli.mjs install-cli
```

Usage:

```bash
agy-system-prompt show                         # Inspect path, size, SHA-256 digest, and full content
agy-system-prompt use inject.md                # Switch fixed file to ~/.gemini/inject.md
agy-system-prompt set --file ./my-prompt.md    # Write full file contents verbatim
agy-system-prompt edit                         # Open in $VISUAL / $EDITOR
agy-system-prompt test-compact                 # Offline end-to-end compaction simulation
```

Inside any `agy` session, you can also run `/system-prompt`.

## Optional Configuration (`~/.gemini/agy-system-prompt.json`)

```json
{
  "enabled": true,
  "file": "system-prompt.md",
  "includeSubagents": false,
  "reinjectOnChange": true,
  "reinjectEveryNTurns": 0,
  "debug": false
}
```

- `file`: Fixed filename relative to `~/.gemini/` (default `"system-prompt.md"`), or a `~/` / absolute path.
- `includeSubagents`: Inject into subagents (`rootConversationId !== conversationId`) when `true` (default `false`).
- `reinjectOnChange`: Automatically re-inject when the file's SHA-256 changes mid-session (default `true`).
- `reinjectEveryNTurns`: Optional periodic reinforcement every N user turns (`0` disables).
- `debug`: Log hook decisions to `~/.gemini/agy-system-prompt.debug.jsonl`.

### Environment Overrides

- `AGY_SYSTEM_PROMPT_FILE`: Override the injection file for one session (relative names resolve under `~/.gemini/`).
- `AGY_SYSTEM_PROMPT_DISABLED=1`: Bypass injection for one session.
- `AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS=1`: Also inject into subagents for one session.
- `AGY_SYSTEM_PROMPT_DEBUG=1`: Enable debug logging.
- `AGY_GEMINI_DIR`: Override the `~/.gemini` directory path.

## Testing

```bash
npm test
npm run sim
agy plugin validate --strict .
```

## License

[MIT](./LICENSE)
