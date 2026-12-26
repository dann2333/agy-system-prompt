import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadEffectivePrompt, MARKER_SOURCE } from "./config.mjs";
import { loadState, resolveStatePath, saveState } from "./state.mjs";
import { renderTemplate } from "./template.mjs";
import { inspectTranscript } from "./transcript.mjs";

const VALID_TAG_RE = /^[a-zA-Z_][a-zA-Z0-9._-]*$/;

/**
 * Compute a short deterministic SHA-256 hex digest.
 *
 * @param {string} text
 * @returns {string}
 */
export function shortDigest(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Format the final systemMessage string for injection into Antigravity.
 *
 * @param {{
 *   body: string,
 *   digest: string,
 *   reason: string,
 *   wrapTag: string,
 *   postCompactNote: string
 * }} params
 * @returns {string}
 */
export function formatSystemMessage({ body, digest, reason, wrapTag, postCompactNote }) {
  const isPostCompact = reason === "post_compact" || reason === "rewind_recovery";
  const prefixNote =
    isPostCompact && typeof postCompactNote === "string" && postCompactNote.trim()
      ? `${postCompactNote.trim()}\n\n`
      : "";

  const cleanTag = typeof wrapTag === "string" ? wrapTag.trim() : "";
  if (!cleanTag) {
    return `${prefixNote}${body}`;
  }

  const safeTag = VALID_TAG_RE.test(cleanTag) ? cleanTag : "persistent_system_prompt";
  return `<${safeTag} source="${MARKER_SOURCE}" digest="${digest}" trigger="${reason}">\n${prefixNote}${body}\n</${safeTag}>`;
}

/**
 * Build a strictly protojson-compatible Antigravity hook response payload.
 * Every value inside `metadata` is strictly a string (proto `map<string, string>`).
 *
 * @param {{
 *   systemMessage: string,
 *   digest: string,
 *   reason: string,
 *   injectionCount: number,
 *   sourcesCount: number
 * }} params
 */
export function buildInjectPayload({ systemMessage, digest, reason, injectionCount, sourcesCount }) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage,
          metadata: {
            source: MARKER_SOURCE,
            reason: String(reason),
            digest: String(digest),
            injectionCount: String(injectionCount),
            sourcesCount: String(sourcesCount),
          },
        },
      },
    ],
  };
}

/**
 * Append a debug JSON line if debugging is enabled.
 *
 * @param {string} configHome
 * @param {Record<string, unknown>} entry
 */
function writeDebugLog(configHome, entry) {
  try {
    const logPath = path.join(configHome, "debug.jsonl");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`,
      "utf8"
    );
  } catch {
    // Never fail hooks due to logging errors.
  }
}

/**
 * Parse whether `lastUserInput` is an explicit leading `/compact` command.
 * Per Antigravity docs, only a leading `/compact` triggers compaction.
 *
 * @param {string | undefined} lastUserInput
 * @returns {{ isBareCompact: boolean, isCompactWithMessage: boolean, trimmed: string }}
 */
export function parseCompactCommand(lastUserInput) {
  const trimmed = typeof lastUserInput === "string" ? lastUserInput.trim() : "";
  if (!trimmed) {
    return { isBareCompact: false, isCompactWithMessage: false, trimmed };
  }
  const match = /^\/compact(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) {
    return { isBareCompact: false, isCompactWithMessage: false, trimmed };
  }
  const trailing = (match[1] || "").trim();
  return {
    isBareCompact: trailing.length === 0,
    isCompactWithMessage: trailing.length > 0,
    trimmed,
  };
}

/**
 * Core lifecycle hook engine for `SessionStart` and `PreInvocation`.
 *
 * Guarantees:
 * 1. Injects the resolved layered system prompt before the first model call (`SessionStart`).
 * 2. Avoids duplicate injections on normal turns (`PreInvocation` returns `{}`).
 * 3. Automatically detects context compaction (`/compact`, `/compact <msg>`, and auto-compaction),
 *    conversation `/rewind`, missed `SessionStart`, and prompt hot-reloads on disk, and re-injects
 *    verbatim before the next model invocation.
 *
 * @param {Record<string, any>} hookInput
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   configHome?: string,
 *   now?: Date,
 *   dryRun?: boolean
 * }} [options]
 * @returns {{
 *   output: Record<string, unknown>,
 *   decision: {
 *     injected: boolean,
 *     reason: string,
 *     digest: string | null,
 *     strategy: string,
 *     sources: Array<{ kind: string, label: string, path: string | null, chars: number }>,
 *     warnings: string[],
 *     statePath: string | null,
 *     transcript: Record<string, unknown> | null
 *   }
 * }}
 */
export function handleHookEvent(hookInput = {}, options = {}) {
  const env = options.env || process.env;
  const now = options.now instanceof Date ? options.now : new Date();
  const eventName = typeof hookInput.hookEventName === "string" ? hookInput.hookEventName : "";

  const effective = loadEffectivePrompt({
    cwd: hookInput.cwd,
    workspacePaths: hookInput.workspacePaths,
    env,
    homeDir: options.homeDir,
    configHome: options.configHome,
  });

  const { config } = effective;

  const makeNoop = (reason, extra = {}) => {
    if (config.debug && !options.dryRun) {
      writeDebugLog(effective.configHome, {
        eventName,
        conversationId: hookInput.conversationId || "",
        injected: false,
        reason,
        ...extra,
      });
    }
    return {
      output: {},
      decision: {
        injected: false,
        reason,
        digest: extra.digest || null,
        strategy: config.strategy,
        sources: effective.sources,
        warnings: effective.warnings,
        statePath: extra.statePath || null,
        transcript: extra.transcript || null,
      },
    };
  };

  if (eventName !== "SessionStart" && eventName !== "PreInvocation") {
    return makeNoop("unsupported_event");
  }

  if (!effective.enabled) {
    return makeNoop("disabled");
  }

  if (config.strategy === "rule-only") {
    return makeNoop("strategy_rule_only");
  }

  if (!effective.rawText) {
    return makeNoop("empty_prompt");
  }

  // Subagent gating (Antigravity provides rootConversationId !== conversationId for subagents)
  const isSubagent = Boolean(
    hookInput.rootConversationId &&
      hookInput.conversationId &&
      hookInput.rootConversationId !== hookInput.conversationId
  );
  if (isSubagent && !config.includeSubagents) {
    return makeNoop("subagent_skipped");
  }

  // Compute canonical content digest (independent of `{{event}}` so trigger label never causes false drift)
  const canonicalRendered = config.renderTemplates
    ? renderTemplate(effective.rawText, {
        cwd: hookInput.cwd,
        workspacePaths: hookInput.workspacePaths,
        modelName: hookInput.modelName,
        conversationId: hookInput.conversationId,
        rootConversationId: hookInput.rootConversationId,
        now,
        includeEvent: false,
      })
    : effective.rawText;

  const digest = shortDigest(canonicalRendered);

  const statePath = resolveStatePath(hookInput, {
    env,
    configHome: effective.configHome,
  });
  const state = loadState(statePath);
  const transcript = inspectTranscript(hookInput.transcriptPath, state);

  // Sync transcript cache fields onto state
  const updateTranscriptCache = (nextState) => {
    if (transcript.exists) {
      nextState.transcriptSize = transcript.size;
      nextState.transcriptMtimeMs = transcript.mtimeMs;
      nextState.transcriptOffset = transcript.scanOffset;
      nextState.transcriptSnapshot = {
        checkpointCount: transcript.checkpointCount,
        latestCheckpointStep: transcript.latestCheckpointStep,
        latestCheckpointStatus: transcript.latestCheckpointStatus,
        latestMarkerStep: transcript.latestMarkerStep,
        latestMarkerDigest: transcript.latestMarkerDigest,
        hasSeenMarker: transcript.hasSeenMarker,
        highestStepIndex: transcript.highestStepIndex,
      };
    }
  };

  const commitInjection = (reason, extraState = {}) => {
    const finalBody = config.renderTemplates
      ? renderTemplate(canonicalRendered, {
          event: reason,
          now,
          includeEvent: true,
        })
      : canonicalRendered;

    const systemMessage = formatSystemMessage({
      body: finalBody,
      digest,
      reason,
      wrapTag: config.wrapTag,
      postCompactNote: config.postCompactNote,
    });

    const nextInjectionCount = (state.injectionCount || 0) + 1;
    const nextState = {
      ...state,
      ...extraState,
      hasInjected: true,
      injectionCount: nextInjectionCount,
      lastInjectedDigest: digest,
      lastInjectedReason: reason,
      lastInjectedAt: now.toISOString(),
      lastInjectedNumSteps:
        typeof hookInput.initialNumSteps === "number" ? hookInput.initialNumSteps : 0,
      lastObservedNumSteps:
        typeof hookInput.initialNumSteps === "number"
          ? hookInput.initialNumSteps
          : state.lastObservedNumSteps,
      lastHandledCheckpointStep: Math.max(
        state.lastHandledCheckpointStep ?? -1,
        transcript.latestCheckpointStep
      ),
      lastSeenCheckpointCount: Math.max(
        state.lastSeenCheckpointCount ?? 0,
        transcript.checkpointCount
      ),
      pendingCompactReinject: false,
      lastInjectedTurn: extraState.turnCount ?? state.turnCount ?? 0,
    };
    updateTranscriptCache(nextState);

    if (!options.dryRun) {
      saveState(statePath, nextState);
    }

    const output = buildInjectPayload({
      systemMessage,
      digest,
      reason,
      injectionCount: nextInjectionCount,
      sourcesCount: effective.sources.length,
    });

    if (config.debug && !options.dryRun) {
      writeDebugLog(effective.configHome, {
        eventName,
        conversationId: hookInput.conversationId || "",
        injected: true,
        reason,
        digest,
        injectionCount: nextInjectionCount,
        initialNumSteps: hookInput.initialNumSteps ?? null,
        invocationNum: hookInput.invocationNum ?? null,
        checkpointCount: transcript.checkpointCount,
        latestCheckpointStep: transcript.latestCheckpointStep,
        latestMarkerStep: transcript.latestMarkerStep,
      });
    }

    return {
      output,
      decision: {
        injected: true,
        reason,
        digest,
        strategy: config.strategy,
        sources: effective.sources,
        warnings: effective.warnings,
        statePath,
        transcript,
      },
    };
  };

  // --- Event 1: SessionStart ---
  if (eventName === "SessionStart") {
    // In `hybrid` mode, the native `always_on` rule already covers initial session start;
    // hooks focus on post-compaction / rewind reinforcement.
    if (config.strategy === "hybrid") {
      const nextState = {
        ...state,
        hasInjected: true,
        lastInjectedDigest: digest,
        lastInjectedReason: "hybrid_rule_baseline",
        lastInjectedNumSteps: 0,
        lastObservedNumSteps: 0,
      };
      updateTranscriptCache(nextState);
      if (!options.dryRun) saveState(statePath, nextState);
      return makeNoop("hybrid_rule_baseline", { digest, statePath, transcript });
    }
    return commitInjection("session_start", { turnCount: 0 });
  }

  // --- Event 2: PreInvocation ---
  const invocationNum = typeof hookInput.invocationNum === "number" ? hookInput.invocationNum : 0;
  const initialNumSteps =
    typeof hookInput.initialNumSteps === "number" ? hookInput.initialNumSteps : null;

  const nextTurnCount = invocationNum === 0 ? (state.turnCount || 0) + 1 : state.turnCount || 0;
  const compactCmd = parseCompactCommand(hookInput.lastUserInput);

  // If Antigravity ever fires PreInvocation for a bare `/compact` (compact-and-stop),
  // arm pendingCompactReinject rather than injecting right before compaction.
  if (compactCmd.isBareCompact) {
    const nextState = {
      ...state,
      turnCount: nextTurnCount,
      pendingCompactReinject: true,
      lastObservedNumSteps: initialNumSteps ?? state.lastObservedNumSteps,
    };
    updateTranscriptCache(nextState);
    if (!options.dryRun) saveState(statePath, nextState);
    return makeNoop("bare_compact_armed", { digest, statePath, transcript });
  }

  // Layer 1: Transcript checkpoint detection
  const hasCheckpoint = transcript.latestCheckpointStep >= 0;
  const markerAlreadyCoversCheckpoint =
    transcript.hasSeenMarker && transcript.latestMarkerStep > transcript.latestCheckpointStep;
  const checkpointNewerThanState =
    transcript.latestCheckpointStep > (state.lastHandledCheckpointStep ?? -1) ||
    transcript.checkpointCount > (state.lastSeenCheckpointCount ?? 0);

  const triggeredByCheckpoint =
    hasCheckpoint && !markerAlreadyCoversCheckpoint && checkpointNewerThanState;

  // Build deduplication key for `/compact <message>` turns
  const compactTurnKey = compactCmd.isCompactWithMessage
    ? shortDigest(
        `${compactCmd.trimmed}|${initialNumSteps ?? ""}|${transcript.checkpointCount}`
      )
    : null;

  if (triggeredByCheckpoint) {
    return commitInjection("post_compact", {
      turnCount: nextTurnCount,
      lastCompactTurnKey: compactTurnKey || state.lastCompactTurnKey,
    });
  }

  // Layer 2: Pending compact flag or explicit `/compact <follow-up>` command
  if (state.pendingCompactReinject) {
    return commitInjection("post_compact", {
      turnCount: nextTurnCount,
      lastCompactTurnKey: compactTurnKey || state.lastCompactTurnKey,
    });
  }

  if (
    compactCmd.isCompactWithMessage &&
    invocationNum === 0 &&
    compactTurnKey &&
    state.lastCompactTurnKey !== compactTurnKey
  ) {
    return commitInjection("post_compact", {
      turnCount: nextTurnCount,
      lastCompactTurnKey: compactTurnKey,
    });
  }

  // Layer 3: Rewind / truncation recovery
  const stepsRegressed =
    initialNumSteps !== null &&
    state.lastInjectedNumSteps !== null &&
    initialNumSteps < state.lastInjectedNumSteps;
  const markerLostOnTruncate =
    transcript.truncated && (!transcript.hasSeenMarker || transcript.latestMarkerStep < 0);

  if (stepsRegressed || markerLostOnTruncate) {
    return commitInjection("rewind_recovery", { turnCount: nextTurnCount });
  }

  // Layer 4: Missed SessionStart (e.g. plugin enabled mid-session or resumed legacy session)
  if (!state.hasInjected && !transcript.hasSeenMarker) {
    if (config.strategy !== "hybrid") {
      return commitInjection("first_invocation", { turnCount: nextTurnCount });
    }
  }

  // Layer 5: Prompt content changed on disk (hot-reload)
  const activeDigest = state.lastInjectedDigest || transcript.latestMarkerDigest;
  if (
    config.reinjectOnChange &&
    activeDigest &&
    activeDigest !== digest &&
    invocationNum === 0
  ) {
    return commitInjection("prompt_updated", { turnCount: nextTurnCount });
  }

  // Layer 6: Explicit `every-turn` strategy or periodic turn reinforcement
  if (config.strategy === "every-turn" && invocationNum === 0) {
    return commitInjection("every_turn", { turnCount: nextTurnCount });
  }

  if (
    config.reinjectEveryNTurns > 0 &&
    invocationNum === 0 &&
    nextTurnCount - (state.lastInjectedTurn || 0) >= config.reinjectEveryNTurns
  ) {
    return commitInjection("periodic", { turnCount: nextTurnCount });
  }

  // No injection needed — synchronize state & transcript cache cleanly
  const nextState = {
    ...state,
    hasInjected: state.hasInjected || transcript.hasSeenMarker,
    lastInjectedDigest: state.lastInjectedDigest || transcript.latestMarkerDigest || digest,
    turnCount: nextTurnCount,
    lastObservedNumSteps: initialNumSteps ?? state.lastObservedNumSteps,
  };
  if (hasCheckpoint && markerAlreadyCoversCheckpoint) {
    nextState.lastHandledCheckpointStep = Math.max(
      state.lastHandledCheckpointStep ?? -1,
      transcript.latestCheckpointStep
    );
    nextState.lastSeenCheckpointCount = Math.max(
      state.lastSeenCheckpointCount ?? 0,
      transcript.checkpointCount
    );
  }
  updateTranscriptCache(nextState);

  if (!options.dryRun) {
    saveState(statePath, nextState);
  }

  return makeNoop("already_active", { digest, statePath, transcript });
}
