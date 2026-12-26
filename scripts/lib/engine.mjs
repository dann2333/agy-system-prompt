import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadInjectionFile, MARKER_SOURCE } from "./config.mjs";
import { loadState, resolveStatePath, saveState } from "./state.mjs";
import { buildContentPrefix, inspectTranscript } from "./transcript.mjs";

/**
 * Compute a short deterministic SHA-256 hex digest of the full file content.
 *
 * @param {string} text
 * @returns {string}
 */
export function shortDigest(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Build a strictly protojson-compatible Antigravity hook response payload.
 * Injects the entire file content verbatim into `systemMessage.systemMessage`
 * with string-only `metadata` values (`map<string, string>`).
 *
 * @param {{
 *   content: string,
 *   filePath: string,
 *   digest: string,
 *   reason: string,
 *   injectionCount: number,
 *   bytes: number
 * }} params
 */
export function buildInjectPayload({ content, filePath, digest, reason, injectionCount, bytes }) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: content,
          metadata: {
            source: MARKER_SOURCE,
            file: String(filePath),
            reason: String(reason),
            digest: String(digest),
            bytes: String(bytes),
            injectionCount: String(injectionCount),
          },
        },
      },
    ],
  };
}

/**
 * Append a debug JSON line if debugging is enabled.
 *
 * @param {string} geminiDir
 * @param {Record<string, unknown>} entry
 */
function writeDebugLog(geminiDir, entry) {
  try {
    const logPath = path.join(geminiDir, "agy-system-prompt.debug.jsonl");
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
 * Behavior:
 * 1. Fixedly reads `~/.gemini/system-prompt.md` (or the configured file under `~/.gemini/`)
 *    in its entirety, verbatim, with zero truncation or alteration.
 * 2. Injects the full file once at `SessionStart` before the first model invocation.
 * 3. Returns `{}` on normal turns (zero duplicate injection / zero extra tokens).
 * 4. Automatically detects manual `/compact`, `/compact <msg>`, mid-turn auto-compaction
 *    (`CHECKPOINT` in `transcript.jsonl`), `/rewind`, missed `SessionStart`, or file edits
 *    on disk, and immediately re-injects the full file verbatim before the next model call.
 *
 * @param {Record<string, any>} hookInput
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   now?: Date,
 *   dryRun?: boolean
 * }} [options]
 */
export function handleHookEvent(hookInput = {}, options = {}) {
  const env = options.env || process.env;
  const now = options.now instanceof Date ? options.now : new Date();
  const eventName = typeof hookInput.hookEventName === "string" ? hookInput.hookEventName : "";

  const loaded = loadInjectionFile({ env, homeDir: options.homeDir });
  const { config } = loaded;

  const makeNoop = (reason, extra = {}) => {
    if (config.debug && !options.dryRun) {
      writeDebugLog(loaded.geminiDir, {
        eventName,
        conversationId: hookInput.conversationId || "",
        filePath: loaded.filePath,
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
        filePath: loaded.filePath,
        bytes: loaded.bytes,
        digest: extra.digest || null,
        warnings: loaded.warnings,
        statePath: extra.statePath || null,
        transcript: extra.transcript || null,
      },
    };
  };

  if (eventName !== "SessionStart" && eventName !== "PreInvocation") {
    return makeNoop("unsupported_event");
  }

  if (!loaded.enabled) {
    return makeNoop("disabled");
  }

  if (!loaded.exists) {
    return makeNoop("file_not_found");
  }

  if (!loaded.hasContent) {
    return makeNoop("empty_file");
  }

  const isSubagent = Boolean(
    hookInput.rootConversationId &&
      hookInput.conversationId &&
      hookInput.rootConversationId !== hookInput.conversationId
  );
  if (isSubagent && !config.includeSubagents) {
    return makeNoop("subagent_skipped");
  }

  const digest = shortDigest(loaded.content);
  const expectedPrefix = buildContentPrefix(loaded.content);

  const statePath = resolveStatePath(hookInput, {
    env,
    homeDir: options.homeDir,
  });
  const state = loadState(statePath);
  const transcript = inspectTranscript(hookInput.transcriptPath, state, {
    expectedPrefix,
    expectedDigest: digest,
  });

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
    const nextInjectionCount = (state.injectionCount || 0) + 1;
    const nextState = {
      ...state,
      ...extraState,
      hasInjected: true,
      injectionCount: nextInjectionCount,
      lastInjectedDigest: digest,
      lastInjectedFilePath: loaded.filePath,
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
      content: loaded.content,
      filePath: loaded.filePath,
      digest,
      reason,
      injectionCount: nextInjectionCount,
      bytes: loaded.bytes,
    });

    if (config.debug && !options.dryRun) {
      writeDebugLog(loaded.geminiDir, {
        eventName,
        conversationId: hookInput.conversationId || "",
        filePath: loaded.filePath,
        bytes: loaded.bytes,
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
        filePath: loaded.filePath,
        bytes: loaded.bytes,
        digest,
        warnings: loaded.warnings,
        statePath,
        transcript,
      },
    };
  };

  // --- Event 1: SessionStart ---
  if (eventName === "SessionStart") {
    return commitInjection("session_start", { turnCount: 0 });
  }

  // --- Event 2: PreInvocation ---
  const invocationNum = typeof hookInput.invocationNum === "number" ? hookInput.invocationNum : 0;
  const initialNumSteps =
    typeof hookInput.initialNumSteps === "number" ? hookInput.initialNumSteps : null;

  const nextTurnCount = invocationNum === 0 ? (state.turnCount || 0) + 1 : state.turnCount || 0;
  const compactCmd = parseCompactCommand(hookInput.lastUserInput);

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

  // Layer 2: Pending compact flag or explicit `/compact <follow-up>`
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

  // Layer 4: Missed SessionStart (e.g. plugin enabled mid-session or resumed session)
  if (!state.hasInjected && !transcript.hasSeenMarker) {
    return commitInjection("first_invocation", { turnCount: nextTurnCount });
  }

  // Layer 5: File content updated on disk (hot-reload)
  const activeDigest = state.lastInjectedDigest || transcript.latestMarkerDigest;
  if (
    config.reinjectOnChange &&
    activeDigest &&
    activeDigest !== digest &&
    invocationNum === 0
  ) {
    return commitInjection("prompt_updated", { turnCount: nextTurnCount });
  }

  // Layer 6: Optional periodic turn reinforcement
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
    lastInjectedFilePath: loaded.filePath,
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
