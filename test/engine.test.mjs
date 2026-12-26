import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG_FILENAME, DEFAULT_INJECT_FILENAME } from "../scripts/lib/config.mjs";
import { handleHookEvent } from "../scripts/lib/engine.mjs";

function setupFixture(
  promptText = "Always answer in Chinese.\nKeep {{model}} literal and verify edits with tests.\n",
  configOverrides = null
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-eng-"));
  const fakeHome = path.join(dir, "home");
  const geminiDir = path.join(fakeHome, ".gemini");
  const workspace = path.join(dir, "workspace");
  const artifacts = path.join(dir, "artifacts");
  const transcriptPath = path.join(dir, "transcript.jsonl");

  fs.mkdirSync(geminiDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(artifacts, { recursive: true });

  const fileName = configOverrides?.file || DEFAULT_INJECT_FILENAME;
  fs.writeFileSync(path.join(geminiDir, fileName), promptText, "utf8");
  if (configOverrides) {
    fs.writeFileSync(
      path.join(geminiDir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify(configOverrides),
      "utf8"
    );
  }

  const base = {
    conversationId: "conv-1234",
    rootConversationId: "conv-1234",
    workspacePaths: [workspace],
    cwd: workspace,
    transcriptPath,
    artifactDirectoryPath: artifacts,
    modelName: "gemini-3.6-flash-medium",
  };

  const append = (record) => {
    fs.appendFileSync(transcriptPath, `${JSON.stringify(record)}\n`, "utf8");
  };

  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });

  return { dir, fakeHome, geminiDir, workspace, artifacts, transcriptPath, base, append, cleanup };
}

test("SessionStart injects entire ~/.gemini/system-prompt.md verbatim with string-only metadata; normal turns do not duplicate", () => {
  const largePrompt = `# Fixed Prompt\nLiteral {{model}} {{date}}\n${"Rule line 1234567890\n".repeat(1600)}TAIL_OK\n`;
  const fx = setupFixture(largePrompt);
  try {
    const start = handleHookEvent(
      { ...fx.base, hookEventName: "SessionStart" },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(start.decision.injected, true);
    assert.equal(start.decision.reason, "session_start");
    assert.equal(start.output.injectSteps.length, 1);

    const step = start.output.injectSteps[0];
    assert.equal(
      step.systemMessage.systemMessage,
      largePrompt,
      "Must inject the entire >30 KB file verbatim without wrapper tags, truncation, or template changes"
    );
    for (const [k, v] of Object.entries(step.systemMessage.metadata)) {
      assert.equal(typeof v, "string", `metadata.${k} must be a string for protojson`);
    }

    // Record injected step into transcript (simulating Antigravity's 4 KB transcript clip)
    fx.append({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `${largePrompt.slice(0, 4096)} (... truncated)`,
      truncated_fields: ["content"],
    });
    fx.append({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Hi" });

    // Normal PreInvocation invocations 0..2 must NOT re-inject
    for (let inv = 0; inv < 3; inv += 1) {
      const res = handleHookEvent(
        {
          ...fx.base,
          hookEventName: "PreInvocation",
          invocationNum: inv,
          initialNumSteps: 2 + inv * 2,
          lastUserInput: "Hi",
        },
        { homeDir: fx.fakeHome, env: {} }
      );
      assert.equal(res.decision.injected, false);
      assert.deepEqual(res.output, {});
    }
  } finally {
    fx.cleanup();
  }
});

test("Re-injects full verbatim file after manual /compact, /compact <msg>, delayed flush, and mid-turn auto-compaction without duplicating", () => {
  const promptText = "Full verbatim system prompt from ~/.gemini/system-prompt.md\n";
  const fx = setupFixture(promptText);
  try {
    const s0 = handleHookEvent(
      { ...fx.base, hookEventName: "SessionStart" },
      { homeDir: fx.fakeHome, env: {} }
    );
    fx.append({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: s0.output.injectSteps[0].systemMessage.systemMessage,
    });

    // Manual /compact writes CHECKPOINT at step 30
    fx.append({ step_index: 30, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Summary 1" });
    const afterCompact1 = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 31,
        lastUserInput: "Continue work",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(afterCompact1.decision.injected, true);
    assert.equal(afterCompact1.decision.reason, "post_compact");
    assert.equal(afterCompact1.output.injectSteps[0].systemMessage.systemMessage, promptText);

    // Delayed flush before step 31 hits transcript -> must NOT double-inject
    const delayedFlush = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        initialNumSteps: 33,
        lastUserInput: "Continue work",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(delayedFlush.decision.injected, false);

    fx.append({
      step_index: 31,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: promptText,
    });

    // `/compact <follow-up>` before transcript checkpoint flushes
    const compactWithMsg = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 50,
        lastUserInput: "/compact Keep auth notes and add tests",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(compactWithMsg.decision.injected, true);
    assert.equal(compactWithMsg.decision.reason, "post_compact");
    assert.equal(compactWithMsg.output.injectSteps[0].systemMessage.systemMessage, promptText);

    // Both checkpoint 49 and injection 50 flush -> invocationNum 1 must NOT double-inject
    fx.append({ step_index: 49, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Summary 2" });
    fx.append({ step_index: 50, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: promptText });
    const followUp = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        initialNumSteps: 52,
        lastUserInput: "/compact Keep auth notes and add tests",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(followUp.decision.injected, false);

    // Mid-turn auto-compaction writes CHECKPOINT at step 90
    fx.append({ step_index: 90, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Auto-compact 3" });
    const midTurn = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 4,
        initialNumSteps: 91,
        lastUserInput: "/compact Keep auth notes and add tests",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(midTurn.decision.injected, true);
    assert.equal(midTurn.decision.reason, "post_compact");
    assert.equal(midTurn.output.injectSteps[0].systemMessage.systemMessage, promptText);
  } finally {
    fx.cleanup();
  }
});

test("Handles bare /compact arming, /rewind recovery, file hot-reload, missed SessionStart, subagents, and periodic turns", () => {
  const fx = setupFixture("Prompt v1\n");
  try {
    // Missed SessionStart -> first PreInvocation injects
    const first = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 15,
        lastUserInput: "Resume",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(first.decision.injected, true);
    assert.equal(first.decision.reason, "first_invocation");

    // Bare /compact arms pendingCompactReinject without injecting into /compact
    const bare = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 16,
        lastUserInput: "/compact",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(bare.decision.injected, false);
    assert.equal(bare.decision.reason, "bare_compact_armed");

    const afterBare = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 17,
        lastUserInput: "Next prompt",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(afterBare.decision.injected, true);
    assert.equal(afterBare.decision.reason, "post_compact");

    // /rewind regresses initialNumSteps from 17 to 4
    const rewound = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 4,
        lastUserInput: "Retry",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(rewound.decision.injected, true);
    assert.equal(rewound.decision.reason, "rewind_recovery");

    // Edit ~/.gemini/system-prompt.md on disk -> hot-reload re-injects entire new content
    fs.writeFileSync(path.join(fx.geminiDir, DEFAULT_INJECT_FILENAME), "Prompt v2 full file!\n", "utf8");
    const updated = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 8,
        lastUserInput: "Continue",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(updated.decision.injected, true);
    assert.equal(updated.decision.reason, "prompt_updated");
    assert.equal(updated.output.injectSteps[0].systemMessage.systemMessage, "Prompt v2 full file!\n");

    // Subagent skipped by default, allowed via env
    const subSkipped = handleHookEvent(
      {
        ...fx.base,
        conversationId: "subagent-9",
        rootConversationId: "conv-1234",
        hookEventName: "SessionStart",
      },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(subSkipped.decision.injected, false);
    assert.equal(subSkipped.decision.reason, "subagent_skipped");

    const subAllowed = handleHookEvent(
      {
        ...fx.base,
        conversationId: "subagent-9",
        rootConversationId: "conv-1234",
        hookEventName: "SessionStart",
      },
      { homeDir: fx.fakeHome, env: { AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS: "1" } }
    );
    assert.equal(subAllowed.decision.injected, true);
  } finally {
    fx.cleanup();
  }

  // Periodic reinjection every 3 turns
  const fxPeriodic = setupFixture("Periodic prompt", { reinjectEveryNTurns: 3 });
  try {
    handleHookEvent(
      { ...fxPeriodic.base, hookEventName: "SessionStart" },
      { homeDir: fxPeriodic.fakeHome, env: {} }
    );
    const turns = [];
    for (let t = 1; t <= 4; t += 1) {
      const r = handleHookEvent(
        {
          ...fxPeriodic.base,
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: t * 3,
          lastUserInput: `Turn ${t}`,
        },
        { homeDir: fxPeriodic.fakeHome, env: {} }
      );
      turns.push(r.decision.injected);
    }
    assert.deepEqual(turns, [false, false, true, false]);
  } finally {
    fxPeriodic.cleanup();
  }
});

test("Recovers accurately from transcript.jsonl even if scratch state file is wiped", () => {
  const promptText = "Resilient verbatim prompt from ~/.gemini/system-prompt.md";
  const fx = setupFixture(promptText);
  try {
    const start = handleHookEvent(
      { ...fx.base, hookEventName: "SessionStart" },
      { homeDir: fx.fakeHome, env: {} }
    );
    fx.append({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: start.output.injectSteps[0].systemMessage.systemMessage,
    });

    // Wipe scratch state — transcript already has promptText and no checkpoint -> no duplicate
    fs.rmSync(path.join(fx.artifacts, "scratch"), { recursive: true, force: true });
    const noDup = handleHookEvent(
      { ...fx.base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 3, lastUserInput: "Still active" },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(noDup.decision.injected, false);

    // Checkpoint after marker + wiped state -> MUST re-inject
    fx.append({ step_index: 18, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Compacted" });
    fs.rmSync(path.join(fx.artifacts, "scratch"), { recursive: true, force: true });
    const recovered = handleHookEvent(
      { ...fx.base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 19, lastUserInput: "Continue" },
      { homeDir: fx.fakeHome, env: {} }
    );
    assert.equal(recovered.decision.injected, true);
    assert.equal(recovered.decision.reason, "post_compact");
    assert.equal(recovered.output.injectSteps[0].systemMessage.systemMessage, promptText);
  } finally {
    fx.cleanup();
  }
});
