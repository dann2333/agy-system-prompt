#!/usr/bin/env node
/**
 * Companion CLI for `agy-system-prompt` (Antigravity CLI persistent system prompt plugin).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  getConfigHome,
  listProfiles,
  loadEffectivePrompt,
  loadGlobalConfig,
  PLUGIN_NAME,
  readJsonSafe,
  resolveProfileFile,
  VALID_STRATEGIES,
} from "./lib/config.mjs";
import { formatSystemMessage, handleHookEvent, shortDigest } from "./lib/engine.mjs";
import { removeNativeRule, resolveRuleTargetPath, syncNativeRule } from "./lib/rule-sync.mjs";
import { renderTemplate } from "./lib/template.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function getVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
    return manifest.version || "1.0.0";
  } catch {
    return "1.0.0";
  }
}

function writeJsonFile(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function ensureGlobalConfig(configHome) {
  const configPath = path.join(configHome, "config.json");
  if (!fs.existsSync(configPath)) {
    writeJsonFile(configPath, DEFAULT_CONFIG);
  }
  const { config } = loadGlobalConfig(configHome);
  return { config, configPath };
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          ["file", "cwd", "profile", "bin-dir", "mode"].includes(key) &&
          next !== undefined &&
          !next.startsWith("-")
        ) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else if (arg === "-w") {
      flags.workspace = true;
    } else if (arg === "-f") {
      flags.force = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function printHelp() {
  const version = getVersion();
  process.stdout.write(`agy-system-prompt v${version} — Persistent System Prompt Plugin for Antigravity CLI

Usage:
  agy-system-prompt <command> [options]

Commands:
  init [--workspace] [--force]
      Initialize global config (~/.gemini/config/agy-system-prompt/) or
      workspace prompt (.agents/system-prompt.md).

  set <text> | --file <path> | --stdin [--workspace]
      Set the global or workspace system prompt content.

  append <text> [--workspace]
      Append text to the global or workspace system prompt.

  clear [--workspace]
      Clear the global or workspace system prompt file.

  edit [--workspace] [--profile <name>]
      Open the prompt file in $VISUAL / $EDITOR.

  add-file <path> [--workspace]
  remove-file <path> [--workspace]
      Register or remove an external prompt file path.

  show [--raw] [--json] [--cwd <dir>]
      Preview the resolved prompt, active sources, digest, and token estimate.

  status [--json] [--cwd <dir>]
      Show plugin configuration, strategy, profiles, sources, and rule sync status.

  enable | disable
      Enable or disable prompt injection in global config.json.

  config get [key]
  config set <key> <value>
      Inspect or update configuration keys:
      strategy (auto|every-turn|rule-only|hybrid), includeSubagents, wrapTag,
      reinjectOnChange, reinjectEveryNTurns, renderTemplates, postCompactNote,
      workspaceAutoDiscover, debug.

  profile list
  profile create <name> [<text> | --file <path>] [--force]
  profile use <name>
  profile clear
  profile show <name>
  profile delete <name>
      Manage reusable named system prompt profiles.

  sync-rule [--workspace] [--remove]
      Sync (or remove) the resolved prompt as an Antigravity native always_on rule.

  test-compact [--cwd <dir>] [--json]
      Run an offline end-to-end simulation covering SessionStart, normal turns,
      /compact, auto-compaction, and /rewind to verify persistence.

  install-cli [--bin-dir <dir>]
      Symlink this CLI to ~/.local/bin/agy-system-prompt (or --bin-dir).

Environment variables (session overrides for \`agy\`):
  AGY_SYSTEM_PROMPT                   Inline system prompt for this session
  AGY_SYSTEM_PROMPT_FILE              Prompt file path(s) for this session
  AGY_SYSTEM_PROMPT_PROFILE           Activate a named profile for this session
  AGY_SYSTEM_PROMPT_MODE              append (default) | prepend | replace
  AGY_SYSTEM_PROMPT_STRATEGY          auto | every-turn | rule-only | hybrid
  AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS 1/true to also inject into subagents
  AGY_SYSTEM_PROMPT_DISABLED          1/true to bypass injection for this session
  AGY_SYSTEM_PROMPT_HOME              Override config directory
  AGY_SYSTEM_PROMPT_DEBUG             1/true to log hook decisions to debug.jsonl
`);
}

function cmdInit(flags, cwd, configHome) {
  if (flags.workspace) {
    const wsFile = path.join(cwd, ".agents", "system-prompt.md");
    if (fs.existsSync(wsFile) && !flags.force) {
      process.stdout.write(`Workspace prompt already exists: ${wsFile}\nUse --force to overwrite.\n`);
      return 0;
    }
    fs.mkdirSync(path.dirname(wsFile), { recursive: true });
    fs.writeFileSync(
      wsFile,
      [
        "# Workspace Persistent System Prompt",
        "",
        "<!-- Edit these instructions. They are injected before session start and automatically re-injected after /compact or auto-compaction. -->",
        "",
        "- Follow this repository's architecture and test conventions strictly.",
        "- Verify changes by running the relevant tests before claiming completion.",
        "",
      ].join("\n"),
      "utf8"
    );
    process.stdout.write(`Initialized workspace prompt: ${wsFile}\n`);
    return 0;
  }

  fs.mkdirSync(path.join(configHome, "profiles"), { recursive: true });
  const configPath = path.join(configHome, "config.json");
  const promptPath = path.join(configHome, "prompt.md");

  if (!fs.existsSync(configPath) || flags.force) {
    writeJsonFile(configPath, DEFAULT_CONFIG);
    process.stdout.write(`Wrote config: ${configPath}\n`);
  } else {
    process.stdout.write(`Config exists: ${configPath}\n`);
  }

  if (!fs.existsSync(promptPath) || flags.force) {
    fs.writeFileSync(
      promptPath,
      [
        "# Persistent System Prompt",
        "",
        "<!-- Add your standing instructions below. They are injected at SessionStart and preserved after /compact and auto-compaction. -->",
        "",
      ].join("\n"),
      "utf8"
    );
    process.stdout.write(`Wrote prompt: ${promptPath}\n`);
  } else {
    process.stdout.write(`Prompt exists: ${promptPath}\n`);
  }

  process.stdout.write(
    `\nNext steps:\n  1. Set your prompt:  agy-system-prompt set "Always answer in Chinese and verify edits with tests."\n  2. Preview prompt:   agy-system-prompt show\n  3. Verify compact:   agy-system-prompt test-compact\n`
  );
  return 0;
}

function resolvePromptTarget(flags, cwd, configHome) {
  if (flags.workspace) {
    return path.join(cwd, ".agents", "system-prompt.md");
  }
  ensureGlobalConfig(configHome);
  return path.join(configHome, "prompt.md");
}

function cmdSet(positionals, flags, cwd, configHome) {
  let content = "";
  if (flags.stdin) {
    content = fs.readFileSync(0, "utf8");
  } else if (typeof flags.file === "string") {
    const srcPath = path.resolve(cwd, flags.file);
    if (!fs.existsSync(srcPath)) {
      process.stderr.write(`Error: file not found: ${srcPath}\n`);
      return 1;
    }
    content = fs.readFileSync(srcPath, "utf8");
  } else if (positionals.length > 0) {
    content = positionals.join(" ");
  } else {
    process.stderr.write("Error: provide prompt text, --file <path>, or --stdin.\n");
    return 1;
  }

  const target = resolvePromptTarget(flags, cwd, configHome);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const normalized = content.endsWith("\n") ? content : `${content}\n`;
  fs.writeFileSync(target, normalized, "utf8");
  process.stdout.write(`Updated ${target} (${Buffer.byteLength(normalized, "utf8")} bytes)\n`);
  return 0;
}

function cmdAppend(positionals, flags, cwd, configHome) {
  const text = positionals.join(" ").trim();
  if (!text) {
    process.stderr.write("Error: provide text to append.\n");
    return 1;
  }
  const target = resolvePromptTarget(flags, cwd, configHome);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8").trimEnd() : "";
  const next = existing ? `${existing}\n\n${text}\n` : `${text}\n`;
  fs.writeFileSync(target, next, "utf8");
  process.stdout.write(`Appended to ${target} (${Buffer.byteLength(next, "utf8")} bytes)\n`);
  return 0;
}

function cmdClear(flags, cwd, configHome) {
  const target = resolvePromptTarget(flags, cwd, configHome);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "", "utf8");
  process.stdout.write(`Cleared ${target}\n`);
  return 0;
}

function cmdEdit(flags, cwd, configHome) {
  let target;
  if (typeof flags.profile === "string") {
    const existing = resolveProfileFile(configHome, flags.profile);
    target = existing || path.join(configHome, "profiles", `${flags.profile}.md`);
  } else {
    target = resolvePromptTarget(flags, cwd, configHome);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, "", "utf8");
  }
  const editor =
    process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
  const res = spawnSync(editor, [target], { stdio: "inherit", shell: true });
  return res.status ?? 0;
}

function cmdFileList(action, positionals, flags, cwd, configHome) {
  const rawFile = positionals[0];
  if (!rawFile) {
    process.stderr.write(`Error: specify a file path to ${action === "add" ? "add" : "remove"}.\n`);
    return 1;
  }

  let cfgPath;
  let obj;
  if (flags.workspace) {
    cfgPath = path.join(cwd, ".agents", "system-prompt.json");
    const { data } = readJsonSafe(cfgPath);
    obj = data ? { ...data } : { mode: "append", promptFiles: [] };
    if (!Array.isArray(obj.promptFiles)) obj.promptFiles = [];
  } else {
    const ensured = ensureGlobalConfig(configHome);
    cfgPath = ensured.configPath;
    obj = { ...ensured.config };
    if (!Array.isArray(obj.promptFiles)) obj.promptFiles = [];
  }

  if (action === "add") {
    if (!obj.promptFiles.includes(rawFile)) {
      obj.promptFiles.push(rawFile);
    }
    writeJsonFile(cfgPath, obj);
    process.stdout.write(`Added "${rawFile}" to ${cfgPath}\n`);
  } else {
    const before = obj.promptFiles.length;
    obj.promptFiles = obj.promptFiles.filter((f) => f !== rawFile);
    writeJsonFile(cfgPath, obj);
    if (obj.promptFiles.length === before) {
      process.stdout.write(`Entry "${rawFile}" was not present in ${cfgPath}\n`);
    } else {
      process.stdout.write(`Removed "${rawFile}" from ${cfgPath}\n`);
    }
  }
  return 0;
}

function cmdShow(flags, cwd, configHome) {
  const effective = loadEffectivePrompt({
    cwd,
    workspacePaths: [cwd],
    configHome,
  });

  const rendered = effective.config.renderTemplates
    ? renderTemplate(effective.rawText, {
        cwd,
        workspacePaths: [cwd],
        modelName: "<active-model>",
        conversationId: "<conversation-id>",
        event: "session_start",
      })
    : effective.rawText;

  const digest = rendered ? shortDigest(rendered) : null;
  const formatted = rendered
    ? formatSystemMessage({
        body: rendered,
        digest,
        reason: "session_start",
        wrapTag: effective.config.wrapTag,
        postCompactNote: effective.config.postCompactNote,
      })
    : "";

  const approxTokens = Math.ceil(formatted.length / 4);

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          enabled: effective.enabled,
          strategy: effective.config.strategy,
          digest,
          approxTokens,
          sources: effective.sources,
          warnings: effective.warnings,
          rawText: effective.rawText,
          formattedMessage: formatted,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (flags.raw) {
    if (rendered) process.stdout.write(`${rendered}\n`);
    return 0;
  }

  process.stdout.write(`Enabled:       ${effective.enabled}\n`);
  process.stdout.write(`Strategy:      ${effective.config.strategy}\n`);
  process.stdout.write(`Config Home:   ${effective.configHome}\n`);
  process.stdout.write(`Digest:        ${digest || "(empty)"}\n`);
  process.stdout.write(`Approx Tokens: ~${approxTokens} (${formatted.length} chars)\n`);
  process.stdout.write(`Sources (${effective.sources.length}):\n`);
  if (effective.sources.length === 0) {
    process.stdout.write("  (none — run `agy-system-prompt init` or `agy-system-prompt set \"...\"`)\n");
  } else {
    for (const s of effective.sources) {
      process.stdout.write(`  - [${s.kind}] ${s.label}${s.path ? ` (${s.path})` : ""} — ${s.chars} chars\n`);
    }
  }
  if (effective.warnings.length > 0) {
    process.stdout.write(`Warnings:\n`);
    for (const w of effective.warnings) {
      process.stdout.write(`  ! ${w}\n`);
    }
  }
  if (formatted) {
    process.stdout.write(`\n--- Rendered System Message (SessionStart preview) ---\n${formatted}\n`);
  }
  return 0;
}

function cmdStatus(flags, cwd, configHome) {
  const effective = loadEffectivePrompt({
    cwd,
    workspacePaths: [cwd],
    configHome,
  });
  const profiles = listProfiles(configHome);
  const globalRulePath = resolveRuleTargetPath({ scope: "global" });
  const wsRulePath = resolveRuleTargetPath({ scope: "workspace", cwd });

  const payload = {
    version: getVersion(),
    enabled: effective.enabled,
    configHome: effective.configHome,
    configPath: effective.configPath,
    strategy: effective.config.strategy,
    activeProfile: effective.config.activeProfile,
    availableProfiles: profiles.map((p) => p.name),
    includeSubagents: effective.config.includeSubagents,
    reinjectOnChange: effective.config.reinjectOnChange,
    reinjectEveryNTurns: effective.config.reinjectEveryNTurns,
    renderTemplates: effective.config.renderTemplates,
    wrapTag: effective.config.wrapTag,
    sources: effective.sources,
    promptChars: effective.rawText.length,
    approxTokens: Math.ceil(effective.rawText.length / 4),
    nativeRuleSynced: {
      global: fs.existsSync(globalRulePath) ? globalRulePath : null,
      workspace: fs.existsSync(wsRulePath) ? wsRulePath : null,
    },
    warnings: effective.warnings,
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`agy-system-prompt v${payload.version}\n`);
  process.stdout.write(`  Status:             ${payload.enabled ? "enabled" : "disabled"}\n`);
  process.stdout.write(`  Strategy:           ${payload.strategy}\n`);
  process.stdout.write(`  Config Home:        ${payload.configHome}\n`);
  process.stdout.write(`  Active Profile:     ${payload.activeProfile || "(none)"}\n`);
  process.stdout.write(
    `  Profiles:           ${payload.availableProfiles.length ? payload.availableProfiles.join(", ") : "(none)"}\n`
  );
  process.stdout.write(`  Include Subagents:  ${payload.includeSubagents}\n`);
  process.stdout.write(`  Reinject on Change: ${payload.reinjectOnChange}\n`);
  process.stdout.write(
    `  Periodic Reinject:  ${payload.reinjectEveryNTurns > 0 ? `every ${payload.reinjectEveryNTurns} turns` : "off"}\n`
  );
  process.stdout.write(`  Wrap Tag:           ${payload.wrapTag || "(disabled)"}\n`);
  process.stdout.write(`  Prompt Size:        ${payload.promptChars} chars (~${payload.approxTokens} tokens)\n`);
  process.stdout.write(`  Active Sources:     ${payload.sources.length}\n`);
  for (const s of payload.sources) {
    process.stdout.write(`    - ${s.label}${s.path ? ` (${s.path})` : ""}\n`);
  }
  process.stdout.write(
    `  Synced Native Rule: global=${payload.nativeRuleSynced.global || "no"}, workspace=${payload.nativeRuleSynced.workspace || "no"}\n`
  );
  if (payload.warnings.length > 0) {
    process.stdout.write(`  Warnings:\n`);
    for (const w of payload.warnings) {
      process.stdout.write(`    ! ${w}\n`);
    }
  }
  return 0;
}

function cmdToggle(enabled, configHome) {
  const { config, configPath } = ensureGlobalConfig(configHome);
  config.enabled = enabled;
  writeJsonFile(configPath, config);
  process.stdout.write(`agy-system-prompt ${enabled ? "enabled" : "disabled"} (${configPath})\n`);
  return 0;
}

function parseTypedConfigValue(key, rawValue) {
  const boolKeys = new Set([
    "enabled",
    "workspaceAutoDiscover",
    "includeSubagents",
    "reinjectOnChange",
    "renderTemplates",
    "debug",
  ]);
  const intKeys = new Set(["reinjectEveryNTurns"]);
  const strKeys = new Set(["strategy", "wrapTag", "postCompactNote", "separator", "prompt"]);

  if (boolKeys.has(key)) {
    const lower = rawValue.toLowerCase();
    if (["true", "1", "yes", "on"].includes(lower)) return { ok: true, value: true };
    if (["false", "0", "no", "off"].includes(lower)) return { ok: true, value: false };
    return { ok: false, error: `Key "${key}" expects a boolean (true/false).` };
  }
  if (intKeys.has(key)) {
    const num = Number(rawValue);
    if (!Number.isInteger(num) || num < 0) {
      return { ok: false, error: `Key "${key}" expects a non-negative integer.` };
    }
    return { ok: true, value: num };
  }
  if (key === "strategy") {
    if (!VALID_STRATEGIES.has(rawValue)) {
      return {
        ok: false,
        error: `Invalid strategy "${rawValue}". Expected one of: ${[...VALID_STRATEGIES].join(", ")}`,
      };
    }
    return { ok: true, value: rawValue };
  }
  if (strKeys.has(key)) {
    return { ok: true, value: rawValue };
  }
  if (key === "activeProfile") {
    return { ok: true, value: rawValue === "null" || rawValue === "" ? null : rawValue };
  }
  return { ok: false, error: `Unknown config key "${key}".` };
}

function cmdConfig(positionals, configHome) {
  const sub = positionals[0] || "get";
  const { config, configPath } = ensureGlobalConfig(configHome);

  if (sub === "get") {
    const key = positionals[1];
    if (!key) {
      process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
      return 0;
    }
    if (!(key in config)) {
      process.stderr.write(`Error: unknown config key "${key}".\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(config[key])}\n`);
    return 0;
  }

  if (sub === "set") {
    const key = positionals[1];
    const rawValue = positionals.slice(2).join(" ");
    if (!key || positionals.length < 3) {
      process.stderr.write("Usage: agy-system-prompt config set <key> <value>\n");
      return 1;
    }
    const parsed = parseTypedConfigValue(key, rawValue);
    if (!parsed.ok) {
      process.stderr.write(`Error: ${parsed.error}\n`);
      return 1;
    }
    config[key] = parsed.value;
    writeJsonFile(configPath, config);
    process.stdout.write(`Set ${key} = ${JSON.stringify(parsed.value)} in ${configPath}\n`);
    return 0;
  }

  process.stderr.write(`Unknown config subcommand "${sub}". Use "get" or "set".\n`);
  return 1;
}

function cmdProfile(positionals, flags, cwd, configHome) {
  const sub = positionals[0] || "list";
  const profilesDir = path.join(configHome, "profiles");

  if (sub === "list") {
    const { config } = loadGlobalConfig(configHome);
    const profiles = listProfiles(configHome);
    if (profiles.length === 0) {
      process.stdout.write(`No profiles found in ${profilesDir}\n`);
      return 0;
    }
    for (const p of profiles) {
      const marker = config.activeProfile === p.name ? "*" : " ";
      process.stdout.write(`${marker} ${p.name} (${p.path})\n`);
    }
    return 0;
  }

  if (sub === "create") {
    const name = positionals[1];
    if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
      process.stderr.write("Error: provide a valid profile name (without path separators).\n");
      return 1;
    }
    const target = path.join(profilesDir, `${name}.md`);
    if (fs.existsSync(target) && !flags.force) {
      process.stderr.write(`Error: profile "${name}" already exists (${target}). Use --force to overwrite.\n`);
      return 1;
    }
    let body = "";
    if (typeof flags.file === "string") {
      const src = path.resolve(cwd, flags.file);
      if (!fs.existsSync(src)) {
        process.stderr.write(`Error: file not found: ${src}\n`);
        return 1;
      }
      body = fs.readFileSync(src, "utf8");
    } else if (positionals.length > 2) {
      body = positionals.slice(2).join(" ");
    } else {
      body = `# Profile: ${name}\n\n`;
    }
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.writeFileSync(target, body.endsWith("\n") ? body : `${body}\n`, "utf8");
    process.stdout.write(`Created profile "${name}": ${target}\n`);
    return 0;
  }

  if (sub === "use") {
    const name = positionals[1];
    if (!name) {
      process.stderr.write("Usage: agy-system-prompt profile use <name>\n");
      return 1;
    }
    const existing = resolveProfileFile(configHome, name);
    if (!existing) {
      process.stderr.write(`Error: profile "${name}" not found in ${profilesDir}\n`);
      return 1;
    }
    const { config, configPath } = ensureGlobalConfig(configHome);
    config.activeProfile = name;
    writeJsonFile(configPath, config);
    process.stdout.write(`Activated profile "${name}" (${existing})\n`);
    return 0;
  }

  if (sub === "clear") {
    const { config, configPath } = ensureGlobalConfig(configHome);
    config.activeProfile = null;
    writeJsonFile(configPath, config);
    process.stdout.write("Cleared active profile.\n");
    return 0;
  }

  if (sub === "show") {
    const name = positionals[1];
    if (!name) {
      process.stderr.write("Usage: agy-system-prompt profile show <name>\n");
      return 1;
    }
    const existing = resolveProfileFile(configHome, name);
    if (!existing) {
      process.stderr.write(`Error: profile "${name}" not found.\n`);
      return 1;
    }
    process.stdout.write(fs.readFileSync(existing, "utf8"));
    return 0;
  }

  if (sub === "delete") {
    const name = positionals[1];
    if (!name) {
      process.stderr.write("Usage: agy-system-prompt profile delete <name>\n");
      return 1;
    }
    const existing = resolveProfileFile(configHome, name);
    if (!existing) {
      process.stderr.write(`Error: profile "${name}" not found.\n`);
      return 1;
    }
    fs.unlinkSync(existing);
    const { config, configPath } = ensureGlobalConfig(configHome);
    if (config.activeProfile === name) {
      config.activeProfile = null;
      writeJsonFile(configPath, config);
    }
    process.stdout.write(`Deleted profile "${name}".\n`);
    return 0;
  }

  process.stderr.write(
    `Unknown profile subcommand "${sub}". Use list, create, use, clear, show, or delete.\n`
  );
  return 1;
}

function cmdSyncRule(flags, cwd, configHome) {
  const scope = flags.workspace ? "workspace" : "global";
  if (flags.remove) {
    const res = removeNativeRule({ scope, cwd });
    process.stdout.write(
      res.removed
        ? `Removed synced rule: ${res.targetPath}\n`
        : `No synced rule found at: ${res.targetPath}\n`
    );
    return 0;
  }

  const res = syncNativeRule({ scope, cwd, configHome });
  if (!res.ok) {
    for (const w of res.warnings) process.stderr.write(`Error: ${w}\n`);
    return 1;
  }
  process.stdout.write(`Synced native always_on rule (${scope}): ${res.targetPath} (${res.bytes} bytes)\n`);
  for (const w of res.warnings) {
    process.stdout.write(`  Warning: ${w}\n`);
  }
  return 0;
}

function cmdTestCompact(flags, cwd, configHome) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-system-prompt-sim-"));
  const transcriptPath = path.join(tmpDir, "transcript.jsonl");
  const artifactDirectoryPath = path.join(tmpDir, "artifacts");
  const conversationId = "sim-conversation-0001";

  const env = { ...process.env };
  const effective = loadEffectivePrompt({ cwd, workspacePaths: [cwd], configHome, env });
  const usingFallbackPrompt = !effective.rawText;
  if (usingFallbackPrompt) {
    env.AGY_SYSTEM_PROMPT = "Simulated persistent system prompt for compaction verification.";
  }

  const appendRecord = (rec) => {
    fs.appendFileSync(transcriptPath, `${JSON.stringify(rec)}\n`, "utf8");
  };

  const results = [];
  const basePayload = {
    conversationId,
    rootConversationId: conversationId,
    workspacePaths: [cwd],
    cwd,
    transcriptPath,
    artifactDirectoryPath,
    modelName: "gemini-3.6-flash-medium",
  };

  try {
    // Step 1: SessionStart
    const r1 = handleHookEvent({ ...basePayload, hookEventName: "SessionStart" }, { env, configHome });
    results.push({
      step: "1. SessionStart",
      expectedInject: true,
      injected: r1.decision.injected,
      reason: r1.decision.reason,
      ok: r1.decision.injected && r1.decision.reason === "session_start",
    });
    if (r1.output.injectSteps?.[0]?.systemMessage) {
      appendRecord({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: r1.output.injectSteps[0].systemMessage.systemMessage,
      });
    }

    // Step 2: Normal turn 1 (PreInvocation, invocationNum 0) -> MUST NOT duplicate
    appendRecord({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Hello" });
    const r2 = handleHookEvent(
      { ...basePayload, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 2, lastUserInput: "Hello" },
      { env, configHome }
    );
    results.push({
      step: "2. Normal Turn PreInvocation (no duplicate)",
      expectedInject: false,
      injected: r2.decision.injected,
      reason: r2.decision.reason,
      ok: !r2.decision.injected,
    });

    // Step 3: Manual `/compact` writes CHECKPOINT at step 12, then next user message arrives
    appendRecord({ step_index: 12, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Compacted summary..." });
    appendRecord({ step_index: 13, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Continue work" });
    const r3 = handleHookEvent(
      {
        ...basePayload,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 14,
        lastUserInput: "Continue work",
      },
      { env, configHome }
    );
    results.push({
      step: "3. Post-/compact PreInvocation (must re-inject)",
      expectedInject: true,
      injected: r3.decision.injected,
      reason: r3.decision.reason,
      ok: r3.decision.injected && r3.decision.reason === "post_compact",
    });
    if (r3.output.injectSteps?.[0]?.systemMessage) {
      appendRecord({
        step_index: 14,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: r3.output.injectSteps[0].systemMessage.systemMessage,
      });
    }

    // Step 4: Follow-up tool invocation in same turn (invocationNum 1) -> MUST NOT duplicate
    const r4 = handleHookEvent(
      {
        ...basePayload,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        initialNumSteps: 16,
        lastUserInput: "Continue work",
      },
      { env, configHome }
    );
    results.push({
      step: "4. Post-compact tool follow-up (no duplicate)",
      expectedInject: false,
      injected: r4.decision.injected,
      reason: r4.decision.reason,
      ok: !r4.decision.injected,
    });

    // Step 5: Mid-turn auto-compaction writes CHECKPOINT at step 25 before invocationNum 2
    appendRecord({ step_index: 25, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Auto-compacted..." });
    const r5 = handleHookEvent(
      {
        ...basePayload,
        hookEventName: "PreInvocation",
        invocationNum: 2,
        initialNumSteps: 26,
        lastUserInput: "Continue work",
      },
      { env, configHome }
    );
    results.push({
      step: "5. Mid-turn auto-compaction (must re-inject)",
      expectedInject: true,
      injected: r5.decision.injected,
      reason: r5.decision.reason,
      ok: r5.decision.injected && r5.decision.reason === "post_compact",
    });

    // Step 6: `/rewind` regresses initialNumSteps from 26 down to 5 -> must recover
    const r6 = handleHookEvent(
      {
        ...basePayload,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 5,
        lastUserInput: "Retry earlier step",
      },
      { env, configHome }
    );
    results.push({
      step: "6. Conversation /rewind recovery (must re-inject)",
      expectedInject: true,
      injected: r6.decision.injected,
      reason: r6.decision.reason,
      ok: r6.decision.injected && r6.decision.reason === "rewind_recovery",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const allPassed = results.every((r) => r.ok);

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ passed: allPassed, usingFallbackPrompt, steps: results }, null, 2)}\n`
    );
    return allPassed ? 0 : 1;
  }

  if (usingFallbackPrompt) {
    process.stdout.write("Note: No prompt configured yet; ran simulation with a temporary sample prompt.\n\n");
  }
  for (const r of results) {
    const icon = r.ok ? "PASS" : "FAIL";
    process.stdout.write(
      `[${icon}] ${r.step} -> injected=${r.injected} (reason=${r.reason})\n`
    );
  }
  process.stdout.write(`\nSummary: ${allPassed ? "ALL 6 CHECKS PASSED" : "SOME CHECKS FAILED"}\n`);
  return allPassed ? 0 : 1;
}

function cmdInstallCli(flags) {
  const binDir =
    typeof flags["bin-dir"] === "string"
      ? path.resolve(flags["bin-dir"])
      : path.join(os.homedir(), ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const linkPath = path.join(binDir, PLUGIN_NAME);
  const target = path.join(PLUGIN_ROOT, "scripts", "cli.mjs");

  try {
    fs.chmodSync(target, 0o755);
  } catch {
    // ignore on platforms without chmod
  }

  if (fs.existsSync(linkPath) || fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
    fs.unlinkSync(linkPath);
  }
  fs.symlinkSync(target, linkPath);
  process.stdout.write(`Linked CLI: ${linkPath} -> ${target}\n`);

  const pathDirs = (process.env.PATH || "").split(path.delimiter).map((p) => path.resolve(p));
  if (!pathDirs.includes(binDir)) {
    process.stdout.write(
      `Note: ${binDir} is not currently in your PATH. Add:\n  export PATH="${binDir}:$PATH"\n`
    );
  }
  return 0;
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.version || positionals[0] === "version") {
    process.stdout.write(`${getVersion()}\n`);
    return 0;
  }
  if (flags.help || positionals.length === 0 || positionals[0] === "help") {
    printHelp();
    return 0;
  }

  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const configHome = getConfigHome(process.env);
  const [command, ...rest] = positionals;

  switch (command) {
    case "init":
      return cmdInit(flags, cwd, configHome);
    case "set":
      return cmdSet(rest, flags, cwd, configHome);
    case "append":
      return cmdAppend(rest, flags, cwd, configHome);
    case "clear":
      return cmdClear(flags, cwd, configHome);
    case "edit":
      return cmdEdit(flags, cwd, configHome);
    case "add-file":
      return cmdFileList("add", rest, flags, cwd, configHome);
    case "remove-file":
      return cmdFileList("remove", rest, flags, cwd, configHome);
    case "show":
      return cmdShow(flags, cwd, configHome);
    case "status":
      return cmdStatus(flags, cwd, configHome);
    case "enable":
      return cmdToggle(true, configHome);
    case "disable":
      return cmdToggle(false, configHome);
    case "config":
      return cmdConfig(rest, configHome);
    case "profile":
      return cmdProfile(rest, flags, cwd, configHome);
    case "sync-rule":
      return cmdSyncRule(flags, cwd, configHome);
    case "test-compact":
      return cmdTestCompact(flags, cwd, configHome);
    case "install-cli":
      return cmdInstallCli(flags);
    default:
      process.stderr.write(`Unknown command: "${command}"\nRun "agy-system-prompt --help" for usage.\n`);
      return 1;
  }
}

process.exitCode = main();
