import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectTranscript, isCheckpointRecord, matchInjectedMarker } from "../scripts/lib/transcript.mjs";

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

test("matchInjectedMarker matches plugin markers on system steps and ignores user/tool chatter", () => {
  const sysXml = {
    step_index: 0,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    content: '<persistent_system_prompt source="agy-system-prompt" digest="deadbeef01234567" trigger="session_start">\nHi\n</persistent_system_prompt>',
  };
  assert.deepEqual(matchInjectedMarker(sysXml), { matched: true, digest: "deadbeef01234567" });

  const sysMeta = {
    step_index: 1,
    type: "SYSTEM_MESSAGE",
    metadata: { source: "agy-system-prompt", digest: "0123456789abcdef" },
    content: "raw unwrapped text",
  };
  assert.deepEqual(matchInjectedMarker(sysMeta), { matched: true, digest: "0123456789abcdef" });

  // User prompt mentioning the tag verbatim must NOT match
  const userChatter = {
    step_index: 2,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    content: '<persistent_system_prompt source="agy-system-prompt" digest="deadbeef01234567">',
  };
  assert.equal(matchInjectedMarker(userChatter).matched, false);
});

test("inspectTranscript tracks checkpoints, markers, cache hits, rewrites, and truncation", () => {
  const dir = makeTempDir();
  const trPath = path.join(dir, "transcript.jsonl");

  try {
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: '<persistent_system_prompt source="agy-system-prompt" digest="aaaa1111bbbb2222" trigger="session_start">\nBe concise\n</persistent_system_prompt>',
      }),
      JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Hi" }),
      "not-valid-json-should-be-ignored",
    ];
    fs.writeFileSync(trPath, `${lines.join("\n")}\n`, "utf8");

    const scan1 = inspectTranscript(trPath, {});
    assert.equal(scan1.exists, true);
    assert.equal(scan1.checkpointCount, 0);
    assert.equal(scan1.latestCheckpointStep, -1);
    assert.equal(scan1.latestMarkerStep, 0);
    assert.equal(scan1.latestMarkerDigest, "aaaa1111bbbb2222");
    assert.equal(scan1.cached, false);

    // Cache hit when size and mtimeMs match
    const scanCached = inspectTranscript(trPath, {
      transcriptSize: scan1.size,
      transcriptMtimeMs: scan1.mtimeMs,
      transcriptSnapshot: scan1,
    });
    assert.equal(scanCached.cached, true);
    assert.equal(scanCached.latestMarkerStep, 0);

    // Append CHECKPOINT step
    fs.appendFileSync(
      trPath,
      `${JSON.stringify({ step_index: 20, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Summary" })}\n`,
      "utf8"
    );
    const scan2 = inspectTranscript(trPath, {
      transcriptSize: scan1.size,
      transcriptMtimeMs: scan1.mtimeMs,
      transcriptSnapshot: scan1,
    });
    assert.equal(scan2.cached, false);
    assert.equal(scan2.checkpointCount, 1);
    assert.equal(scan2.latestCheckpointStep, 20);
    assert.equal(scan2.latestMarkerStep, 0);

    // Truncate file (simulating /rewind wiping history)
    fs.writeFileSync(
      trPath,
      `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Fresh" })}\n`,
      "utf8"
    );
    const scan3 = inspectTranscript(trPath, {
      transcriptSize: scan2.size,
      transcriptMtimeMs: scan2.mtimeMs,
      transcriptSnapshot: scan2,
    });
    assert.equal(scan3.truncated, true);
    assert.equal(scan3.checkpointCount, 0);
    assert.equal(scan3.hasSeenMarker, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
