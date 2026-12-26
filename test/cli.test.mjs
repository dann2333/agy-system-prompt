import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_SCRIPT = path.join(ROOT, "scripts", "hook.mjs");
const CLI_SCRIPT = path.join(ROOT, "scripts", "cli.mjs");

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd || ROOT,
    input: options.input,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
}

test("hook.mjs subprocess enforces fail-open exit 0 and strict protojson output", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-hook-"));
  const configHome = path.join(tmp, "cfg");
  const artifacts = path.join(tmp, "artifacts");
  const transcript = path.join(tmp, "transcript.jsonl");
  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(path.join(configHome, "prompt.md"), "SUBPROCESS_PROMPT", "utf8");

  try {
    // Malformed stdin fails open with {} and exit 0
    const bad = runNode(HOOK_SCRIPT, [], {
      input: "{invalid-json",
      env: { AGY_SYSTEM_PROMPT_HOME: configHome },
    });
    assert.equal(bad.status, 0);
    assert.deepEqual(JSON.parse(bad.stdout), {});

    // Valid SessionStart payload
    const payload = {
      hookEventName: "SessionStart",
      conversationId: "subproc-conv-1",
      rootConversationId: "subproc-conv-1",
      cwd: tmp,
      workspacePaths: [tmp],
      transcriptPath: transcript,
      artifactDirectoryPath: artifacts,
      modelName: "gemini-3.6-flash-medium",
    };
    const start = runNode(HOOK_SCRIPT, [], {
      input: JSON.stringify(payload),
      env: { AGY_SYSTEM_PROMPT_HOME: configHome },
    });
    assert.equal(start.status, 0);
    const parsed = JSON.parse(start.stdout);
    assert.equal(parsed.injectSteps.length, 1);
    assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes("SUBPROCESS_PROMPT"));

    // Write CHECKPOINT into transcript and invoke PreInvocation
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ step_index: 10, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" })}\n`,
      "utf8"
    );
    const postCompact = runNode(HOOK_SCRIPT, [], {
      input: JSON.stringify({
        ...payload,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 11,
        lastUserInput: "Keep going",
      }),
      env: { AGY_SYSTEM_PROMPT_HOME: configHome },
    });
    assert.equal(postCompact.status, 0);
    const parsedCompact = JSON.parse(postCompact.stdout);
    assert.equal(parsedCompact.injectSteps.length, 1);
    assert.equal(parsedCompact.injectSteps[0].systemMessage.metadata.reason, "post_compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli.mjs supports init, set, append, profiles, config, sync-rule, and test-compact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-cli-"));
  const configHome = path.join(tmp, "cfg");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const env = { AGY_SYSTEM_PROMPT_HOME: configHome };

  try {
    assert.equal(runNode(CLI_SCRIPT, ["init"], { cwd: ws, env }).status, 0);
    assert.equal(runNode(CLI_SCRIPT, ["set", "Base rule one."], { cwd: ws, env }).status, 0);
    assert.equal(runNode(CLI_SCRIPT, ["append", "Base rule two."], { cwd: ws, env }).status, 0);

    // Profile workflow
    assert.equal(runNode(CLI_SCRIPT, ["profile", "create", "audit", "Audit strictly."], { cwd: ws, env }).status, 0);
    assert.equal(runNode(CLI_SCRIPT, ["profile", "use", "audit"], { cwd: ws, env }).status, 0);

    // Show JSON
    const show = runNode(CLI_SCRIPT, ["show", "--json", "--cwd", ws], { cwd: ws, env });
    assert.equal(show.status, 0);
    const showJson = JSON.parse(show.stdout);
    assert.equal(showJson.enabled, true);
    assert.ok(showJson.rawText.includes("Base rule one."));
    assert.ok(showJson.rawText.includes("Base rule two."));
    assert.ok(showJson.rawText.includes("Audit strictly."));

    // Config set & get
    assert.equal(runNode(CLI_SCRIPT, ["config", "set", "includeSubagents", "true"], { cwd: ws, env }).status, 0);
    const cfgGet = runNode(CLI_SCRIPT, ["config", "get", "includeSubagents"], { cwd: ws, env });
    assert.equal(cfgGet.status, 0);
    assert.equal(cfgGet.stdout.trim(), "true");

    // Workspace rule sync & remove
    const syncRes = runNode(CLI_SCRIPT, ["sync-rule", "--workspace"], { cwd: ws, env });
    assert.equal(syncRes.status, 0);
    const rulePath = path.join(ws, ".agents", "rules", "agy-system-prompt.md");
    assert.ok(fs.existsSync(rulePath));
    const ruleText = fs.readFileSync(rulePath, "utf8");
    assert.ok(ruleText.startsWith("---\ntrigger: always_on\n"));
    assert.ok(ruleText.includes("Base rule one."));

    assert.equal(runNode(CLI_SCRIPT, ["sync-rule", "--workspace", "--remove"], { cwd: ws, env }).status, 0);
    assert.equal(fs.existsSync(rulePath), false);

    // Compaction simulation CLI command
    const sim = runNode(CLI_SCRIPT, ["test-compact", "--json", "--cwd", ws], { cwd: ws, env });
    assert.equal(sim.status, 0);
    const simJson = JSON.parse(sim.stdout);
    assert.equal(simJson.passed, true);
    assert.equal(simJson.steps.length, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
