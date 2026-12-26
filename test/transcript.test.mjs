import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildContentPrefix,
  inspectTranscript,
  isCheckpointRecord,
  matchInjectedMarker,
} from "../scripts/lib/transcript.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-tr-"));
}

test("isCheckpointRecord matches verified CHECKPOINT and proto-prefixed/object variants", () => {
  assert.equal(isCheckpointRecord({ step_index: 5, type: "CHECKPOINT", status: "DONE" }), true);
  assert.equal(isCheckpointRecord({ type: "CORTEX_STEP_TYPE_CHECKPOINT" }), true);
  assert.equal(isCheckpointRecord({ type: "CONTEXT_COMPACTION" }), true);
  assert.equal(isCheckpointRecord({ checkpointSummary: "summary..." }), true);
  assert.equal(isCheckpointRecord({ type: "PLANNER_RESPONSE", content: "checkpoint talk" }), false);
  assert.equal(isCheckpointRecord({ type: "USER_INPUT", content: "/compact" }), false);
});

test("matchInjectedMarker detects raw verbatim system prompts (even when transcript clips long content) and metadata", () => {
  const fullLargePrompt = `# Standing Rules\n${"Rule detail abcdefghijklmnopqrstuvwxyz\n".repeat(400)}`;
  const expectedPrefix = buildContentPrefix(fullLargePrompt);

  // Simulated Antigravity transcript clipping content at 4096 chars
  const clippedSystemStep = {
    step_index: 0,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    content: `${fullLargePrompt.slice(0, 4096)} (... truncated)`,
    truncated_fields: ["content"],
  };
  assert.deepEqual(
    matchInjectedMarker(clippedSystemStep, { expectedPrefix, expectedDigest: "1234567890abcdef" }),
    { matched: true, digest: "1234567890abcdef" }
  );

  // Metadata match works regardless of text content
  const metaStep = {
    step_index: 1,
    type: "SYSTEM_MESSAGE",
    metadata: { source: "agy-system-prompt", digest: "0123456789abcdef" },
    content: "anything",
  };
  assert.deepEqual(matchInjectedMarker(metaStep, {}), { matched: true, digest: "0123456789abcdef" });

  // User prompt quoting the exact prompt text must NOT false-match
  const userStep = {
    step_index: 2,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    content: fullLargePrompt.slice(0, 500),
  };
  assert.equal(matchInjectedMarker(userStep, { expectedPrefix }).matched, false);
});

test("inspectTranscript tracks checkpoints, verbatim markers, cache hits, and truncation", () => {
  const dir = makeTempDir();
  const trPath = path.join(dir, "transcript.jsonl");
  const promptText = "Always verify every change with tests.\nNever skip checks.";
  const matchOpts = {
    expectedPrefix: buildContentPrefix(promptText),
    expectedDigest: "aaaa1111bbbb2222",
  };

  try {
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: promptText,
      }),
      JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Hi" }),
      "not-valid-json-should-be-ignored",
    ];
    fs.writeFileSync(trPath, `${lines.join("\n")}\n`, "utf8");

    const scan1 = inspectTranscript(trPath, {}, matchOpts);
    assert.equal(scan1.exists, true);
    assert.equal(scan1.checkpointCount, 0);
    assert.equal(scan1.latestCheckpointStep, -1);
    assert.equal(scan1.latestMarkerStep, 0);
    assert.equal(scan1.latestMarkerDigest, "aaaa1111bbbb2222");
    assert.equal(scan1.cached, false);

    // Cache hit when size, mtimeMs, and digest match
    const scanCached = inspectTranscript(
      trPath,
      {
        transcriptSize: scan1.size,
        transcriptMtimeMs: scan1.mtimeMs,
        lastInjectedDigest: "aaaa1111bbbb2222",
        transcriptSnapshot: scan1,
      },
      matchOpts
    );
    assert.equal(scanCached.cached, true);
    assert.equal(scanCached.latestMarkerStep, 0);

    // Append CHECKPOINT step
    fs.appendFileSync(
      trPath,
      `${JSON.stringify({ step_index: 20, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Summary" })}\n`,
      "utf8"
    );
    const scan2 = inspectTranscript(
      trPath,
      {
        transcriptSize: scan1.size,
        transcriptMtimeMs: scan1.mtimeMs,
        lastInjectedDigest: "aaaa1111bbbb2222",
        transcriptSnapshot: scan1,
      },
      matchOpts
    );
    assert.equal(scan2.cached, false);
    assert.equal(scan2.checkpointCount, 1);
    assert.equal(scan2.latestCheckpointStep, 20);
    assert.equal(scan2.latestMarkerStep, 0);

    // Truncate file (simulating /rewind)
    fs.writeFileSync(
      trPath,
      `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Fresh" })}\n`,
      "utf8"
    );
    const scan3 = inspectTranscript(
      trPath,
      {
        transcriptSize: scan2.size,
        transcriptMtimeMs: scan2.mtimeMs,
        lastInjectedDigest: "aaaa1111bbbb2222",
        transcriptSnapshot: scan2,
      },
      matchOpts
    );
    assert.equal(scan3.truncated, true);
    assert.equal(scan3.checkpointCount, 0);
    assert.equal(scan3.hasSeenMarker, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
