#!/usr/bin/env node
/**
 * Companion CLI for `agy-system-prompt`.
 * Manages the fixed injection file under `~/.gemini/` (default: `~/.gemini/system-prompt.md`).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  DEFAULT_INJECT_FILENAME,
  loadConfig,
  loadInjectionFile,
  PLUGIN_NAME,
  resolveInjectFilePath,
} from "./lib/config.mjs";
import { handleHookEvent, shortDigest } from "./lib/engine.mjs";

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
        if (["file", "bin-dir"].includes(key) && next !== undefined && !next.startsWith("-")) {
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
  process.stdout.write(`agy-system-prompt v${version} — Fixed ~/.gemini/ System Prompt Injector for Antigravity CLI

Reads a fixed injection file under ~/.gemini/ (default: ~/.gemini/${DEFAULT_INJECT_FILENAME})
and injects its entire content verbatim before session start and after every /compact
or auto-compaction.

Usage:
  agy-system-prompt <command> [options]

Commands:
  init [--file <name-or-path>] [--force]
      Create ~/.gemini/${DEFAULT_INJECT_FILENAME} (or the specified file under ~/.gemini/).

  path
      Print the resolved path of the fixed injection file.

  use <name-or-path>
      Switch the fixed injection file in ~/.gemini/agy-system-prompt.json.
      Relative names resolve under ~/.gemini/ (e.g. "inject.md" -> ~/.gemini/inject.md).

  set <text> | --file <src-path> | --stdin
      Replace the contents of the fixed injection file.

  edit
      Open the fixed injection file in $VISUAL / $EDITOR.

  show [--raw] [--json]
      Display the fixed file path, byte/token size, SHA-256 digest, and full contents.

  status [--json]
      Show plugin enabled status, fixed file path, size, and configuration.

  enable | disable
      Enable or disable injection in ~/.gemini/agy-system-prompt.json.

  config get [key]
  config set <key> <value>
      Inspect or update ~/.gemini/agy-system-prompt.json keys:
      enabled, file, includeSubagents, reinjectOnChange, reinjectEveryNTurns, debug.

  test-compact [--json]
      Run an offline end-to-end simulation (SessionStart -> normal turn -> /compact
      -> follow-up -> mid-turn auto-compaction -> /rewind) verifying full verbatim injection.

  install-cli [--bin-dir <dir>]
      Symlink this CLI to ~/.local/bin/agy-system-prompt (or --bin-dir).

Environment variables:
  AGY_SYSTEM_PROMPT_FILE              Temporarily override the injection file for one session
  AGY_SYSTEM_PROMPT_DISABLED          1/true to bypass injection for one session
  AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS 1/true to also inject into subagents
  AGY_SYSTEM_PROMPT_DEBUG             1/true to log hook decisions to ~/.gemini/agy-system-prompt.debug.jsonl
  AGY_GEMINI_DIR                      Override ~/.gemini directory path
`);
}

function cmdInit(flags) {
  const { config, geminiDir, configPath } = loadConfig();
  let targetSpec = config.file;
  if (typeof flags.file === "string" && flags.file.trim()) {
    targetSpec = flags.file.trim();
    const updated = { ...config, file: targetSpec };
    writeJsonFile(configPath, updated);
    process.stdout.write(`Updated config: ${configPath} (file = "${targetSpec}")\n`);
  }

  const filePath = resolveInjectFilePath(targetSpec, geminiDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (fs.existsSync(filePath) && !flags.force) {
    process.stdout.write(`Injection file already exists: ${filePath}\nUse --force to overwrite.\n`);
    return 0;
  }

  fs.writeFileSync(
    filePath,
    [
      "# Persistent System Prompt",
      "",
      "Edit this file with the instructions you want injected verbatim before every",
      "Antigravity CLI session starts and automatically re-injected after /compact.",
      "",
    ].join("\n"),
    "utf8"
  );
  process.stdout.write(`Initialized injection file: ${filePath}\n`);
  return 0;
}

function cmdPath() {
  const loaded = loadInjectionFile();
  process.stdout.write(`${loaded.filePath}\n`);
  return 0;
}

function cmdUse(positionals) {
  const targetSpec = positionals[0];
  if (!targetSpec || !targetSpec.trim()) {
    process.stderr.write("Usage: agy-system-prompt use <filename-under-.gemini-or-path>\n");
    return 1;
  }
  const { config, geminiDir, configPath } = loadConfig();
  const next = { ...config, file: targetSpec.trim() };
  writeJsonFile(configPath, next);
  const resolved = resolveInjectFilePath(next.file, geminiDir);
  process.stdout.write(`Fixed injection file set to: ${resolved}\n`);
  if (!fs.existsSync(resolved)) {
    process.stdout.write(`Note: file does not exist yet. Create it with \`agy-system-prompt edit\` or \`agy-system-prompt set "..."\`.\n`);
  }
  return 0;
}

function cmdSet(positionals, flags) {
  let content = "";
  if (flags.stdin) {
    content = fs.readFileSync(0, "utf8");
  } else if (typeof flags.file === "string") {
    const srcPath = path.resolve(process.cwd(), flags.file);
    if (!fs.existsSync(srcPath)) {
      process.stderr.write(`Error: source file not found: ${srcPath}\n`);
      return 1;
    }
    content = fs.readFileSync(srcPath, "utf8");
  } else if (positionals.length > 0) {
    content = positionals.join(" ");
  } else {
    process.stderr.write("Error: provide text, --file <src-path>, or --stdin.\n");
    return 1;
  }

  const loaded = loadInjectionFile();
  fs.mkdirSync(path.dirname(loaded.filePath), { recursive: true });
  fs.writeFileSync(loaded.filePath, content, "utf8");
  process.stdout.write(
    `Wrote ${Buffer.byteLength(content, "utf8")} bytes verbatim to ${loaded.filePath}\n`
  );
  return 0;
}

function cmdEdit() {
  const loaded = loadInjectionFile();
  fs.mkdirSync(path.dirname(loaded.filePath), { recursive: true });
  if (!fs.existsSync(loaded.filePath)) {
    fs.writeFileSync(loaded.filePath, "", "utf8");
  }
  const editor =
    process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
  const res = spawnSync(editor, [loaded.filePath], { stdio: "inherit", shell: true });
  return res.status ?? 0;
}

function cmdShow(flags) {
  const loaded = loadInjectionFile();
  const digest = loaded.hasContent ? shortDigest(loaded.content) : null;
  const approxTokens = Math.ceil(loaded.content.length / 4);

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          enabled: loaded.enabled,
          filePath: loaded.filePath,
          exists: loaded.exists,
          bytes: loaded.bytes,
          chars: loaded.content.length,
          approxTokens,
          digest,
          warnings: loaded.warnings,
          content: loaded.content,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (flags.raw) {
    if (loaded.content) process.stdout.write(loaded.content);
    return 0;
  }

  process.stdout.write(`Enabled:       ${loaded.enabled}\n`);
  process.stdout.write(`File:          ${loaded.filePath}\n`);
  process.stdout.write(`Exists:        ${loaded.exists}\n`);
  process.stdout.write(`Size:          ${loaded.bytes} bytes (~${approxTokens} tokens)\n`);
  process.stdout.write(`Digest:        ${digest || "(empty)"}\n`);
  for (const w of loaded.warnings) {
    process.stdout.write(`Warning:       ${w}\n`);
  }
  if (!loaded.exists) {
    process.stdout.write(`\nFile not found. Create it with:\n  agy-system-prompt init\n`);
  } else if (!loaded.hasContent) {
    process.stdout.write(`\nFile is empty.\n`);
  } else {
    process.stdout.write(`\n--- Full Verbatim Content ---\n${loaded.content}`);
    if (!loaded.content.endsWith("\n")) process.stdout.write("\n");
  }
  return 0;
}

function cmdStatus(flags) {
  const loaded = loadInjectionFile();
  const digest = loaded.hasContent ? shortDigest(loaded.content) : null;
  const payload = {
    version: getVersion(),
    enabled: loaded.enabled,
    geminiDir: loaded.geminiDir,
    configPath: loaded.configPath,
    filePath: loaded.filePath,
    exists: loaded.exists,
    hasContent: loaded.hasContent,
    bytes: loaded.bytes,
    approxTokens: Math.ceil(loaded.content.length / 4),
    digest,
    includeSubagents: loaded.config.includeSubagents,
    reinjectOnChange: loaded.config.reinjectOnChange,
    reinjectEveryNTurns: loaded.config.reinjectEveryNTurns,
    debug: loaded.config.debug,
    warnings: loaded.warnings,
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`agy-system-prompt v${payload.version}\n`);
  process.stdout.write(`  Status:             ${payload.enabled ? "enabled" : "disabled"}\n`);
  process.stdout.write(`  Fixed Inject File:  ${payload.filePath} (${payload.exists ? `${payload.bytes} bytes` : "not found"})\n`);
  process.stdout.write(`  Config File:        ${payload.configPath}\n`);
  process.stdout.write(`  SHA-256 Digest:     ${payload.digest || "(empty)"}\n`);
  process.stdout.write(`  Include Subagents:  ${payload.includeSubagents}\n`);
  process.stdout.write(`  Reinject on Change: ${payload.reinjectOnChange}\n`);
  process.stdout.write(
    `  Periodic Reinject:  ${payload.reinjectEveryNTurns > 0 ? `every ${payload.reinjectEveryNTurns} turns` : "off"}\n`
  );
  process.stdout.write(`  Debug Logging:      ${payload.debug}\n`);
  for (const w of payload.warnings) {
    process.stdout.write(`  Warning:            ${w}\n`);
  }
  return 0;
}

function cmdToggle(enabled) {
  const { config, configPath } = loadConfig();
  const next = { ...config, enabled };
  writeJsonFile(configPath, next);
  process.stdout.write(`agy-system-prompt ${enabled ? "enabled" : "disabled"} (${configPath})\n`);
  return 0;
}

function parseTypedConfigValue(key, rawValue) {
  const boolKeys = new Set(["enabled", "includeSubagents", "reinjectOnChange", "debug"]);
  if (boolKeys.has(key)) {
    const lower = rawValue.toLowerCase();
    if (["true", "1", "yes", "on"].includes(lower)) return { ok: true, value: true };
    if (["false", "0", "no", "off"].includes(lower)) return { ok: true, value: false };
    return { ok: false, error: `Key "${key}" expects a boolean (true/false).` };
  }
  if (key === "reinjectEveryNTurns") {
    const num = Number(rawValue);
    if (!Number.isInteger(num) || num < 0) {
      return { ok: false, error: `Key "${key}" expects a non-negative integer.` };
    }
    return { ok: true, value: num };
  }
  if (key === "file") {
    if (!rawValue.trim()) {
      return { ok: false, error: `Key "file" cannot be empty.` };
    }
    return { ok: true, value: rawValue.trim() };
  }
  return { ok: false, error: `Unknown config key "${key}".` };
}

function cmdConfig(positionals) {
  const sub = positionals[0] || "get";
  const { config, configPath } = loadConfig();

  if (sub === "get") {
    const key = positionals[1];
    if (!key) {
      process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
      return 0;
    }
    if (!(key in DEFAULT_CONFIG)) {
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
    const next = { ...config, [key]: parsed.value };
    writeJsonFile(configPath, next);
    process.stdout.write(`Set ${key} = ${JSON.stringify(parsed.value)} in ${configPath}\n`);
    return 0;
  }

  process.stderr.write(`Unknown config subcommand "${sub}". Use "get" or "set".\n`);
  return 1;
}

function cmdTestCompact(flags) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-system-prompt-sim-"));
  const transcriptPath = path.join(tmpDir, "transcript.jsonl");
  const artifactDirectoryPath = path.join(tmpDir, "artifacts");
  const conversationId = "sim-conversation-0001";

  const env = { ...process.env };
  const loaded = loadInjectionFile({ env });
  let usingFallbackFile = false;
  let expectedContent = loaded.content;

  if (!loaded.exists || !loaded.hasContent) {
    usingFallbackFile = true;
    const simGeminiDir = path.join(tmpDir, ".gemini");
    fs.mkdirSync(simGeminiDir, { recursive: true });
    expectedContent = "Simulated ~/.gemini/system-prompt.md verbatim content.\nKeep {{literal}} intact.\n";
    fs.writeFileSync(path.join(simGeminiDir, DEFAULT_INJECT_FILENAME), expectedContent, "utf8");
    env.AGY_GEMINI_DIR = simGeminiDir;
    delete env.AGY_SYSTEM_PROMPT_FILE;
  }

  const appendRecord = (rec) => {
    fs.appendFileSync(transcriptPath, `${JSON.stringify(rec)}\n`, "utf8");
  };

  const results = [];
  const basePayload = {
    conversationId,
    rootConversationId: conversationId,
    workspacePaths: [process.cwd()],
    cwd: process.cwd(),
    transcriptPath,
    artifactDirectoryPath,
    modelName: "gemini-3.6-flash-medium",
  };

  try {
    // Step 1: SessionStart — injects full file verbatim
    const r1 = handleHookEvent({ ...basePayload, hookEventName: "SessionStart" }, { env });
    const injected1 = r1.output.injectSteps?.[0]?.systemMessage?.systemMessage;
    results.push({
      step: "1. SessionStart (full verbatim injection)",
      expectedInject: true,
      injected: r1.decision.injected,
      verbatimMatch: injected1 === expectedContent,
      reason: r1.decision.reason,
      ok: r1.decision.injected && r1.decision.reason === "session_start" && injected1 === expectedContent,
    });
    if (injected1) {
      appendRecord({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: injected1,
      });
    }

    // Step 2: Normal turn 1 -> MUST NOT duplicate
    appendRecord({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Hello" });
    const r2 = handleHookEvent(
      { ...basePayload, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 2, lastUserInput: "Hello" },
      { env }
    );
    results.push({
      step: "2. Normal Turn PreInvocation (no duplicate)",
      expectedInject: false,
      injected: r2.decision.injected,
      reason: r2.decision.reason,
      ok: !r2.decision.injected,
    });

    // Step 3: Manual /compact writes CHECKPOINT -> next PreInvocation re-injects full file verbatim
    appendRecord({ step_index: 12, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Compacted..." });
    const r3 = handleHookEvent(
      { ...basePayload, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 13, lastUserInput: "Continue" },
      { env }
    );
    const injected3 = r3.output.injectSteps?.[0]?.systemMessage?.systemMessage;
    results.push({
      step: "3. Post-/compact PreInvocation (full verbatim re-injection)",
      expectedInject: true,
      injected: r3.decision.injected,
      verbatimMatch: injected3 === expectedContent,
      reason: r3.decision.reason,
      ok: r3.decision.injected && r3.decision.reason === "post_compact" && injected3 === expectedContent,
    });
    if (injected3) {
      appendRecord({
        step_index: 13,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: injected3,
      });
    }

    // Step 4: Follow-up tool invocation -> MUST NOT duplicate
    const r4 = handleHookEvent(
      { ...basePayload, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 15, lastUserInput: "Continue" },
      { env }
    );
    results.push({
      step: "4. Post-compact tool follow-up (no duplicate)",
      expectedInject: false,
      injected: r4.decision.injected,
      reason: r4.decision.reason,
      ok: !r4.decision.injected,
    });

    // Step 5: Mid-turn auto-compaction writes CHECKPOINT -> re-injects immediately
    appendRecord({ step_index: 25, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Auto-compact..." });
    const r5 = handleHookEvent(
      { ...basePayload, hookEventName: "PreInvocation", invocationNum: 2, initialNumSteps: 26, lastUserInput: "Continue" },
      { env }
    );
    const injected5 = r5.output.injectSteps?.[0]?.systemMessage?.systemMessage;
    results.push({
      step: "5. Mid-turn auto-compaction (full verbatim re-injection)",
      expectedInject: true,
      injected: r5.decision.injected,
      verbatimMatch: injected5 === expectedContent,
      reason: r5.decision.reason,
      ok: r5.decision.injected && r5.decision.reason === "post_compact" && injected5 === expectedContent,
    });

    // Step 6: /rewind regresses initialNumSteps -> recovers immediately
    const r6 = handleHookEvent(
      { ...basePayload, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 5, lastUserInput: "Retry" },
      { env }
    );
    const injected6 = r6.output.injectSteps?.[0]?.systemMessage?.systemMessage;
    results.push({
      step: "6. Conversation /rewind recovery (full verbatim re-injection)",
      expectedInject: true,
      injected: r6.decision.injected,
      verbatimMatch: injected6 === expectedContent,
      reason: r6.decision.reason,
      ok: r6.decision.injected && r6.decision.reason === "rewind_recovery" && injected6 === expectedContent,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const allPassed = results.every((r) => r.ok);
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ passed: allPassed, usingFallbackFile, steps: results }, null, 2)}\n`
    );
    return allPassed ? 0 : 1;
  }

  if (usingFallbackFile) {
    process.stdout.write(
      `Note: ${loaded.filePath} is missing or empty; ran simulation with a temporary ~/.gemini/${DEFAULT_INJECT_FILENAME}.\n\n`
    );
  }
  for (const r of results) {
    const icon = r.ok ? "PASS" : "FAIL";
    process.stdout.write(`[${icon}] ${r.step} -> injected=${r.injected} (reason=${r.reason})\n`);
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

  const [command, ...rest] = positionals;
  switch (command) {
    case "init":
      return cmdInit(flags);
    case "path":
      return cmdPath();
    case "use":
      return cmdUse(rest);
    case "set":
      return cmdSet(rest, flags);
    case "edit":
      return cmdEdit();
    case "show":
      return cmdShow(flags);
    case "status":
      return cmdStatus(flags);
    case "enable":
      return cmdToggle(true);
    case "disable":
      return cmdToggle(false);
    case "config":
      return cmdConfig(rest);
    case "test-compact":
      return cmdTestCompact(flags);
    case "install-cli":
      return cmdInstallCli(flags);
    default:
      process.stderr.write(`Unknown command: "${command}"\nRun "agy-system-prompt --help" for usage.\n`);
      return 1;
  }
}

process.exitCode = main();
