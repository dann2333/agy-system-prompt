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

test("hook.mjs subprocess injects entire ~/.gemini/system-prompt.md verbatim and survives /compact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-hook-"));
  const geminiDir = path.join(tmp, ".gemini");
  const artifacts = path.join(tmp, "artifacts");
  const transcript = path.join(tmp, "transcript.jsonl");
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.mkdirSync(artifacts, { recursive: true });

  const verbatimBody = "# Full Prompt\nLine 1 {{keep_me}}\nLine 2\n";
  fs.writeFileSync(path.join(geminiDir, "system-prompt.md"), verbatimBody, "utf8");

  try {
    // Malformed stdin fails open with {} and exit 0
    const bad = runNode(HOOK_SCRIPT, [], {
      input: "{invalid-json",
      env: { AGY_GEMINI_DIR: geminiDir },
    });
    assert.equal(bad.status, 0);
    assert.deepEqual(JSON.parse(bad.stdout), {});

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
      env: { AGY_GEMINI_DIR: geminiDir },
    });
    assert.equal(start.status, 0);
    const parsed = JSON.parse(start.stdout);
    assert.equal(parsed.injectSteps.length, 1);
    assert.equal(parsed.injectSteps[0].systemMessage.systemMessage, verbatimBody);

    // Compact checkpoint -> PreInvocation re-injects entire file verbatim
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
      env: { AGY_GEMINI_DIR: geminiDir },
    });
    assert.equal(postCompact.status, 0);
    const parsedCompact = JSON.parse(postCompact.stdout);
    assert.equal(parsedCompact.injectSteps.length, 1);
    assert.equal(parsedCompact.injectSteps[0].systemMessage.systemMessage, verbatimBody);
    assert.equal(parsedCompact.injectSteps[0].systemMessage.metadata.reason, "post_compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli.mjs manages fixed ~/.gemini/ injection file (init, path, use, set, show, status, config, test-compact)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-cli-"));
  const geminiDir = path.join(tmp, ".gemini");
  const env = { AGY_GEMINI_DIR: geminiDir };

  try {
    assert.equal(runNode(CLI_SCRIPT, ["init"], { env }).status, 0);
    const p1 = runNode(CLI_SCRIPT, ["path"], { env });
    assert.equal(p1.status, 0);
    assert.equal(p1.stdout.trim(), path.join(geminiDir, "system-prompt.md"));

    // Switch fixed file under ~/.gemini/ to inject.md
    assert.equal(runNode(CLI_SCRIPT, ["use", "inject.md"], { env }).status, 0);
    const p2 = runNode(CLI_SCRIPT, ["path"], { env });
    assert.equal(p2.stdout.trim(), path.join(geminiDir, "inject.md"));

    // Write full verbatim content via --stdin
    const verbatim = "Line A\nLine B {{literal}}\n";
    assert.equal(runNode(CLI_SCRIPT, ["set", "--stdin"], { env, input: verbatim }).status, 0);

    const showRaw = runNode(CLI_SCRIPT, ["show", "--raw"], { env });
    assert.equal(showRaw.status, 0);
    assert.equal(showRaw.stdout, verbatim);

    const showJson = JSON.parse(runNode(CLI_SCRIPT, ["show", "--json"], { env }).stdout);
    assert.equal(showJson.filePath, path.join(geminiDir, "inject.md"));
    assert.equal(showJson.content, verbatim);

    // Config set & get
    assert.equal(runNode(CLI_SCRIPT, ["config", "set", "includeSubagents", "true"], { env }).status, 0);
    assert.equal(runNode(CLI_SCRIPT, ["config", "get", "includeSubagents"], { env }).stdout.trim(), "true");

    // Disable & enable
    assert.equal(runNode(CLI_SCRIPT, ["disable"], { env }).status, 0);
    assert.equal(JSON.parse(runNode(CLI_SCRIPT, ["status", "--json"], { env }).stdout).enabled, false);
    assert.equal(runNode(CLI_SCRIPT, ["enable"], { env }).status, 0);
    assert.equal(JSON.parse(runNode(CLI_SCRIPT, ["status", "--json"], { env }).stdout).enabled, true);

    // Compaction simulation CLI command
    const sim = runNode(CLI_SCRIPT, ["test-compact", "--json"], { env });
    assert.equal(sim.status, 0);
    const simJson = JSON.parse(sim.stdout);
    assert.equal(simJson.passed, true);
    assert.equal(simJson.steps.length, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
