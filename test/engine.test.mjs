import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleHookEvent } from "../scripts/lib/engine.mjs";

function setupFixture(promptText = "Always answer in Chinese and verify edits with tests.", configOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sp-eng-"));
  const configHome = path.join(dir, "config");
  const workspace = path.join(dir, "workspace");
  const artifacts = path.join(dir, "artifacts");
  const transcriptPath = path.join(dir, "transcript.jsonl");

  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(artifacts, { recursive: true });

  fs.writeFileSync(
    path.join(configHome, "config.json"),
    JSON.stringify({ enabled: true, strategy: "auto", promptFiles: ["prompt.md"], ...configOverrides }),
    "utf8"
  );
  fs.writeFileSync(path.join(configHome, "prompt.md"), promptText, "utf8");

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

  return { dir, configHome, workspace, artifacts, transcriptPath, base, append, cleanup };
}

test("SessionStart injects protojson systemMessage with string-only metadata; normal turns do not duplicate", () => {
  const fx = setupFixture();
  try {
    const start = handleHookEvent({ ...fx.base, hookEventName: "SessionStart" }, { configHome: fx.configHome, env: {} });
    assert.equal(start.decision.injected, true);
    assert.equal(start.decision.reason, "session_start");
    assert.equal(Array.isArray(start.output.injectSteps), true);
    assert.equal(start.output.injectSteps.length, 1);

    const step = start.output.injectSteps[0];
    assert.ok(step.systemMessage.systemMessage.includes("Always answer in Chinese"));
    for (const [k, v] of Object.entries(step.systemMessage.metadata)) {
      assert.equal(typeof v, "string", `metadata.${k} must be a string for protojson`);
    }

    // Record injected step into transcript
    fx.append({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: step.systemMessage.systemMessage,
    });
    fx.append({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Hi" });

    // Normal PreInvocation turn 1 (invocation 0, 1, 2) must NOT re-inject
    for (let inv = 0; inv < 3; inv += 1) {
      const res = handleHookEvent(
        {
          ...fx.base,
          hookEventName: "PreInvocation",
          invocationNum: inv,
          initialNumSteps: 2 + inv * 2,
          lastUserInput: "Hi",
        },
        { configHome: fx.configHome, env: {} }
      );
      assert.equal(res.decision.injected, false);
      assert.deepEqual(res.output, {});
    }
  } finally {
    fx.cleanup();
  }
});

test("Survives manual /compact, /compact <msg>, delayed transcript flush, and mid-turn auto-compaction without double-injecting", () => {
  const fx = setupFixture();
  try {
    // 1. SessionStart
    const s0 = handleHookEvent({ ...fx.base, hookEventName: "SessionStart" }, { configHome: fx.configHome, env: {} });
    fx.append({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: s0.output.injectSteps[0].systemMessage.systemMessage,
    });

    // 2. Manual bare /compact writes CHECKPOINT at step 30, then next turn arrives
    fx.append({ step_index: 30, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Summary 1" });
    const afterCompact1 = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 31,
        lastUserInput: "Continue implementing auth",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(afterCompact1.decision.injected, true);
    assert.equal(afterCompact1.decision.reason, "post_compact");
    assert.ok(afterCompact1.output.injectSteps[0].systemMessage.systemMessage.includes("Context compaction occurred"));

    // 3. Delayed transcript flush: next invocation arrives BEFORE step 31 SYSTEM_MESSAGE was flushed to transcript
    //    Must NOT double-inject for the same checkpoint 30!
    const delayedFlush = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        initialNumSteps: 33,
        lastUserInput: "Continue implementing auth",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(delayedFlush.decision.injected, false);

    // Now step 31 flushes to transcript
    fx.append({
      step_index: 31,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: afterCompact1.output.injectSteps[0].systemMessage.systemMessage,
    });

    // 4. `/compact <follow-up>` where transcript checkpoint hasn't flushed yet
    const compactWithMsg = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 50,
        lastUserInput: "/compact Keep auth findings and add tests",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(compactWithMsg.decision.injected, true);
    assert.equal(compactWithMsg.decision.reason, "post_compact");

    // Both checkpoint 49 and our injection 50 flush to transcript -> invocationNum 1 MUST NOT double-inject
    fx.append({ step_index: 49, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Summary 2" });
    fx.append({
      step_index: 50,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: compactWithMsg.output.injectSteps[0].systemMessage.systemMessage,
    });
    const followUp = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        initialNumSteps: 52,
        lastUserInput: "/compact Keep auth findings and add tests",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(followUp.decision.injected, false);

    // 5. Auto-compaction happens mid-turn (invocationNum = 4) -> writes CHECKPOINT at step 90
    fx.append({ step_index: 90, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Auto-compact 3" });
    const midTurnAutoCompact = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 4,
        initialNumSteps: 91,
        lastUserInput: "/compact Keep auth findings and add tests",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(midTurnAutoCompact.decision.injected, true);
    assert.equal(midTurnAutoCompact.decision.reason, "post_compact");
  } finally {
    fx.cleanup();
  }
});

test("Bare /compact arming, unwrapped mode (wrapTag=''), and deleted-state recovery all work", () => {
  const fx = setupFixture("Unwrapped standing prompt.", { wrapTag: "" });
  try {
    handleHookEvent({ ...fx.base, hookEventName: "SessionStart" }, { configHome: fx.configHome, env: {} });

    // Bare /compact arms pendingCompactReinject without injecting into /compact itself
    const bare = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 10,
        lastUserInput: "/compact",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(bare.decision.injected, false);
    assert.equal(bare.decision.reason, "bare_compact_armed");

    // Next real prompt re-injects even if transcript didn't exist yet
    const next = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 11,
        lastUserInput: "Now refactor database.ts",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(next.decision.injected, true);
    assert.equal(next.decision.reason, "post_compact");
    assert.ok(!next.output.injectSteps[0].systemMessage.systemMessage.includes("<persistent_system_prompt"));

    // Next auto-compact detected in unwrapped mode via checkpoint step count in state
    fx.append({ step_index: 40, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Compact" });
    const afterAuto = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        initialNumSteps: 41,
        lastUserInput: "Now refactor database.ts",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(afterAuto.decision.injected, true);
    assert.equal(afterAuto.decision.reason, "post_compact");
  } finally {
    fx.cleanup();
  }
});

test("Handles /rewind recovery, prompt hot-reload, missed SessionStart, subagents, and strategies", () => {
  const fx = setupFixture("Prompt v1");
  try {
    // Missed SessionStart (e.g. resumed session) -> first PreInvocation injects
    const first = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 15,
        lastUserInput: "Resume work",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(first.decision.injected, true);
    assert.equal(first.decision.reason, "first_invocation");

    // `/rewind` rolls initialNumSteps back from 15 to 4 -> rewind_recovery
    const rewound = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 4,
        lastUserInput: "Try different approach",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(rewound.decision.injected, true);
    assert.equal(rewound.decision.reason, "rewind_recovery");

    // Hot-reload: user edits prompt.md on disk -> prompt_updated
    fs.writeFileSync(path.join(fx.configHome, "prompt.md"), "Prompt v2 updated!", "utf8");
    const updated = handleHookEvent(
      {
        ...fx.base,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 8,
        lastUserInput: "Next task",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(updated.decision.injected, true);
    assert.equal(updated.decision.reason, "prompt_updated");
    assert.ok(updated.output.injectSteps[0].systemMessage.systemMessage.includes("Prompt v2 updated!"));

    // Subagent skipped by default
    const subSkipped = handleHookEvent(
      {
        ...fx.base,
        conversationId: "subagent-9999",
        rootConversationId: "conv-1234",
        hookEventName: "SessionStart",
      },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(subSkipped.decision.injected, false);
    assert.equal(subSkipped.decision.reason, "subagent_skipped");

    // Subagent injected when AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS=1
    const subAllowed = handleHookEvent(
      {
        ...fx.base,
        conversationId: "subagent-9999",
        rootConversationId: "conv-1234",
        hookEventName: "SessionStart",
      },
      { configHome: fx.configHome, env: { AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS: "1" } }
    );
    assert.equal(subAllowed.decision.injected, true);

    // Strategy: rule-only stays silent
    const ruleOnly = handleHookEvent(
      { ...fx.base, hookEventName: "SessionStart" },
      { configHome: fx.configHome, env: { AGY_SYSTEM_PROMPT_STRATEGY: "rule-only" } }
    );
    assert.equal(ruleOnly.decision.injected, false);
    assert.equal(ruleOnly.decision.reason, "strategy_rule_only");

    // Strategy: hybrid skips SessionStart (covered by always_on rule) but still injects on post_compact
    const hybridFx = setupFixture("Hybrid prompt", { strategy: "hybrid" });
    try {
      const hs = handleHookEvent(
        { ...hybridFx.base, hookEventName: "SessionStart" },
        { configHome: hybridFx.configHome, env: {} }
      );
      assert.equal(hs.decision.injected, false);
      assert.equal(hs.decision.reason, "hybrid_rule_baseline");

      hybridFx.append({ step_index: 10, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Compacted" });
      const hc = handleHookEvent(
        {
          ...hybridFx.base,
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 11,
          lastUserInput: "After compact",
        },
        { configHome: hybridFx.configHome, env: {} }
      );
      assert.equal(hc.decision.injected, true);
      assert.equal(hc.decision.reason, "post_compact");
    } finally {
      hybridFx.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

test("Supports periodic reinjection (reinjectEveryNTurns) and every-turn strategy", () => {
  const fx = setupFixture("Periodic reminder", { reinjectEveryNTurns: 3 });
  try {
    handleHookEvent({ ...fx.base, hookEventName: "SessionStart" }, { configHome: fx.configHome, env: {} });

    const turns = [];
    for (let t = 1; t <= 4; t += 1) {
      const r = handleHookEvent(
        {
          ...fx.base,
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: t * 3,
          lastUserInput: `Turn ${t}`,
        },
        { configHome: fx.configHome, env: {} }
      );
      turns.push(r.decision.injected);
    }
    assert.deepEqual(turns, [false, false, true, false]);
  } finally {
    fx.cleanup();
  }

  // every-turn strategy injects on invocationNum 0 of every turn, but skips tool follow-ups (invocationNum > 0)
  const fx2 = setupFixture("Every turn rule", { strategy: "every-turn" });
  try {
    handleHookEvent({ ...fx2.base, hookEventName: "SessionStart" }, { configHome: fx2.configHome, env: {} });
    const t1 = handleHookEvent(
      { ...fx2.base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 2, lastUserInput: "T1" },
      { configHome: fx2.configHome, env: {} }
    );
    const t1FollowUp = handleHookEvent(
      { ...fx2.base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 4, lastUserInput: "T1" },
      { configHome: fx2.configHome, env: {} }
    );
    const t2 = handleHookEvent(
      { ...fx2.base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 6, lastUserInput: "T2" },
      { configHome: fx2.configHome, env: {} }
    );
    assert.equal(t1.decision.injected, true);
    assert.equal(t1.decision.reason, "every_turn");
    assert.equal(t1FollowUp.decision.injected, false);
    assert.equal(t2.decision.injected, true);
    assert.equal(t2.decision.reason, "every_turn");
  } finally {
    fx2.cleanup();
  }
});

test("Recovers accurately from transcript.jsonl even if scratch state file is wiped", () => {
  const fx = setupFixture("Resilient rule");
  try {
    const start = handleHookEvent({ ...fx.base, hookEventName: "SessionStart" }, { configHome: fx.configHome, env: {} });
    const injectedText = start.output.injectSteps[0].systemMessage.systemMessage;
    fx.append({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: injectedText });

    // Wipe scratch state directory
    fs.rmSync(path.join(fx.artifacts, "scratch"), { recursive: true, force: true });

    // Case A: Transcript already has marker with same digest and no newer checkpoint -> no duplicate
    const noDup = handleHookEvent(
      { ...fx.base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 3, lastUserInput: "Still active" },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(noDup.decision.injected, false);

    // Case B: Checkpoint occurs after marker, state wiped again -> MUST re-inject
    fx.append({ step_index: 18, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "Compacted" });
    fs.rmSync(path.join(fx.artifacts, "scratch"), { recursive: true, force: true });
    const recovered = handleHookEvent(
      { ...fx.base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 19, lastUserInput: "Continue" },
      { configHome: fx.configHome, env: {} }
    );
    assert.equal(recovered.decision.injected, true);
    assert.equal(recovered.decision.reason, "post_compact");
  } finally {
    fx.cleanup();
  }
});
