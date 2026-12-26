import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getGeminiDir, PLUGIN_NAME } from "./config.mjs";

const STATE_FILENAME = ".agy-system-prompt-state.json";

/**
 * Sanitize a conversation ID into a safe single-segment filename.
 *
 * @param {string} id
 * @returns {string}
 */
function sanitizeConversationId(id) {
  if (!id || typeof id !== "string") return "default";
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (cleaned.length <= 96) return cleaned;
  const hash = crypto.createHash("sha256").update(id).digest("hex").slice(0, 12);
  return `${cleaned.slice(0, 80)}_${hash}`;
}

/**
 * Determine the per-conversation state file path.
 * Prefers `${artifactDirectoryPath}/scratch/.agy-system-prompt-state.json` (Antigravity's
 * official recommended hook state directory), falling back to `${PLUGIN_DATA}/state/` or
 * `~/.gemini/.agy-system-prompt-state/`.
 *
 * @param {{
 *   artifactDirectoryPath?: string,
 *   conversationId?: string
 * }} hookInput
 * @param {{ env?: Record<string, string | undefined>, homeDir?: string }} [options]
 * @returns {string}
 */
export function resolveStatePath(hookInput = {}, options = {}) {
  if (hookInput.artifactDirectoryPath && hookInput.artifactDirectoryPath.trim()) {
    return path.join(hookInput.artifactDirectoryPath, "scratch", STATE_FILENAME);
  }
  const env = options.env || process.env;
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim()) {
    const safeId = sanitizeConversationId(hookInput.conversationId || "default");
    return path.join(env.PLUGIN_DATA.trim(), "state", `${safeId}.json`);
  }
  const safeId = sanitizeConversationId(hookInput.conversationId || "default");
  return path.join(getGeminiDir(env, options.homeDir), `.${PLUGIN_NAME}-state`, `${safeId}.json`);
}

/**
 * Create a clean default per-conversation state object.
 */
export function createEmptyState() {
  return {
    version: 2,
    hasInjected: false,
    injectionCount: 0,
    lastInjectedDigest: null,
    lastInjectedFilePath: null,
    lastInjectedReason: null,
    lastInjectedAt: null,
    lastInjectedNumSteps: null,
    lastObservedNumSteps: null,
    lastHandledCheckpointStep: -1,
    lastSeenCheckpointCount: 0,
    pendingCompactReinject: false,
    lastCompactTurnKey: null,
    turnCount: 0,
    lastInjectedTurn: 0,
    transcriptSize: -1,
    transcriptMtimeMs: -1,
    transcriptOffset: 0,
    transcriptSnapshot: null,
  };
}

/**
 * Load persisted per-conversation state. Fails open to an empty state on error.
 *
 * @param {string} statePath
 */
export function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) {
      return createEmptyState();
    }
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createEmptyState();
    }
    return { ...createEmptyState(), ...parsed };
  } catch {
    return createEmptyState();
  }
}

/**
 * Atomically persist per-conversation state using a temporary file and rename.
 *
 * @param {string} statePath
 * @param {Record<string, unknown>} state
 */
export function saveState(statePath, state) {
  try {
    const dir = path.dirname(statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, statePath);
  } catch {
    // Fail open — never break hook execution if scratch directory is read-only.
  }
}
