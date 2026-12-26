import fs from "node:fs";
import { MARKER_SOURCE } from "./config.mjs";

const FULL_SCAN_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
const LARGE_FILE_OVERLAP_BYTES = 64 * 1024; // 64 KiB overlap for in-place rewrites near tail
const PREFIX_MATCH_LENGTH = 256;

/**
 * Determine whether a parsed transcript.jsonl record represents a compaction checkpoint.
 * Supports Antigravity's verified `type: "CHECKPOINT"` format as well as proto-prefixed
 * and object-key compaction record shapes.
 *
 * @param {Record<string, unknown>} record
 * @returns {boolean}
 */
export function isCheckpointRecord(record) {
  if (!record || typeof record !== "object") return false;

  const type = typeof record.type === "string" ? record.type.toUpperCase() : "";
  if (type && (type.includes("CHECKPOINT") || type.includes("COMPACT"))) {
    return true;
  }

  if (
    record.checkpoint ||
    record.compaction ||
    record.checkpointSummary ||
    record.contextCheckpoint
  ) {
    return true;
  }

  return false;
}

/**
 * Build a verbatim prefix matcher for detecting raw (unwrapped) full-file injections
 * in `transcript.jsonl`, even when Antigravity truncates long records around ~4 KB.
 *
 * @param {string | undefined} content
 * @returns {string}
 */
export function buildContentPrefix(content) {
  if (typeof content !== "string" || !content) return "";
  return content.slice(0, PREFIX_MATCH_LENGTH);
}

/**
 * Determine whether a transcript record represents an injection produced by this plugin.
 * Supports:
 * 1. `metadata.source === "agy-system-prompt"` (top-level or nested under `systemMessage`)
 * 2. Verbatim content prefix matching on system steps (zero wrapper tags required, even for >30 KB files)
 *
 * @param {Record<string, unknown>} record
 * @param {{ expectedPrefix?: string, expectedDigest?: string }} [matchOptions]
 * @returns {{ matched: boolean, digest: string | null }}
 */
export function matchInjectedMarker(record, matchOptions = {}) {
  if (!record || typeof record !== "object") {
    return { matched: false, digest: null };
  }

  const metaCandidates = [
    record.metadata,
    record.systemMessage && typeof record.systemMessage === "object"
      ? /** @type {Record<string, unknown>} */ (record.systemMessage).metadata
      : null,
  ];

  for (const meta of metaCandidates) {
    if (
      meta &&
      typeof meta === "object" &&
      /** @type {Record<string, unknown>} */ (meta).source === MARKER_SOURCE
    ) {
      const digest =
        typeof (/** @type {Record<string, unknown>} */ (meta).digest) === "string"
          ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (meta).digest)
          : null;
      return { matched: true, digest };
    }
  }

  // Only inspect text content on system steps so user prompts or tool outputs never false-match
  const type = typeof record.type === "string" ? record.type.toUpperCase() : "";
  const source = typeof record.source === "string" ? record.source.toUpperCase() : "";
  const isSystemStep =
    type.includes("SYSTEM") || source === "SYSTEM" || Boolean(record.systemMessage);

  if (!isSystemStep) {
    return { matched: false, digest: null };
  }

  const expectedPrefix =
    typeof matchOptions.expectedPrefix === "string" ? matchOptions.expectedPrefix : "";
  if (!expectedPrefix) {
    return { matched: false, digest: null };
  }

  const textCandidates = [];
  if (typeof record.content === "string") textCandidates.push(record.content);
  if (typeof record.systemMessage === "string") textCandidates.push(record.systemMessage);
  if (
    record.systemMessage &&
    typeof record.systemMessage === "object" &&
    typeof (/** @type {Record<string, unknown>} */ (record.systemMessage).systemMessage) === "string"
  ) {
    textCandidates.push(
      /** @type {string} */ (/** @type {Record<string, unknown>} */ (record.systemMessage).systemMessage)
    );
  }

  for (const text of textCandidates) {
    if (text.startsWith(expectedPrefix)) {
      return {
        matched: true,
        digest: matchOptions.expectedDigest || null,
      };
    }
  }

  return { matched: false, digest: null };
}

/**
 * Extract numeric step ordering key (`step_index` preferred, falling back to `stepIdx` or line index).
 *
 * @param {Record<string, unknown>} record
 * @param {number} fallbackLineIndex
 * @returns {number}
 */
function getRecordStepIndex(record, fallbackLineIndex) {
  if (typeof record.step_index === "number" && Number.isFinite(record.step_index)) {
    return record.step_index;
  }
  if (typeof record.stepIdx === "number" && Number.isFinite(record.stepIdx)) {
    return record.stepIdx;
  }
  return fallbackLineIndex;
}

/**
 * Scan raw JSONL text and summarize checkpoint and injection positions.
 *
 * @param {string} text
 * @param {number} startingLineIndex
 * @param {{ expectedPrefix?: string, expectedDigest?: string }} matchOptions
 */
function scanJsonlChunk(text, startingLineIndex, matchOptions) {
  const lines = text.split("\n");
  let lineIndex = startingLineIndex;
  const checkpointSteps = new Set();
  let latestCheckpointStep = -1;
  let latestCheckpointStatus = null;
  let latestMarkerStep = -1;
  let latestMarkerDigest = null;
  let highestStepIndex = -1;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let record;
    try {
      record = JSON.parse(line);
    } catch {
      lineIndex += 1;
      continue;
    }

    const step = getRecordStepIndex(record, lineIndex);
    if (step > highestStepIndex) {
      highestStepIndex = step;
    }

    if (isCheckpointRecord(record)) {
      checkpointSteps.add(step);
      if (step >= latestCheckpointStep) {
        latestCheckpointStep = step;
        latestCheckpointStatus =
          typeof record.status === "string" ? record.status.toUpperCase() : null;
      }
    }

    const marker = matchInjectedMarker(record, matchOptions);
    if (marker.matched && step >= latestMarkerStep) {
      latestMarkerStep = step;
      latestMarkerDigest = marker.digest;
    }

    lineIndex += 1;
  }

  return {
    linesProcessed: lineIndex - startingLineIndex,
    checkpointSteps,
    latestCheckpointStep,
    latestCheckpointStatus,
    latestMarkerStep,
    latestMarkerDigest,
    highestStepIndex,
  };
}

/**
 * Inspect an Antigravity `transcript.jsonl` file for compaction checkpoints and
 * previously injected verbatim system prompts.
 *
 * @param {string | undefined} transcriptPath
 * @param {Record<string, any>} [prevState]
 * @param {{ expectedPrefix?: string, expectedDigest?: string }} [matchOptions]
 */
export function inspectTranscript(transcriptPath, prevState = {}, matchOptions = {}) {
  const empty = {
    exists: false,
    size: 0,
    mtimeMs: 0,
    truncated: false,
    checkpointCount: 0,
    latestCheckpointStep: -1,
    latestCheckpointStatus: null,
    latestMarkerStep: -1,
    latestMarkerDigest: null,
    hasSeenMarker: false,
    highestStepIndex: -1,
    scanOffset: 0,
    cached: false,
  };

  if (!transcriptPath || typeof transcriptPath !== "string") {
    return empty;
  }

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return empty;
  } catch {
    return empty;
  }

  const prevSize = typeof prevState.transcriptSize === "number" ? prevState.transcriptSize : -1;
  const prevMtime = typeof prevState.transcriptMtimeMs === "number" ? prevState.transcriptMtimeMs : -1;

  // Fast path: transcript has not changed since last check
  if (
    prevSize === stat.size &&
    prevMtime === stat.mtimeMs &&
    prevState.transcriptSnapshot &&
    (!matchOptions.expectedDigest || prevState.lastInjectedDigest === matchOptions.expectedDigest)
  ) {
    return {
      ...prevState.transcriptSnapshot,
      exists: true,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      truncated: false,
      cached: true,
    };
  }

  const truncated = prevSize > 0 && stat.size < prevSize;

  if (stat.size <= FULL_SCAN_MAX_BYTES || truncated || !prevState.transcriptSnapshot) {
    let content;
    try {
      content = fs.readFileSync(transcriptPath, "utf8");
    } catch {
      return empty;
    }

    const result = scanJsonlChunk(content, 0, matchOptions);
    return {
      exists: true,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      truncated,
      checkpointCount: result.checkpointSteps.size,
      latestCheckpointStep: result.latestCheckpointStep,
      latestCheckpointStatus: result.latestCheckpointStatus,
      latestMarkerStep: result.latestMarkerStep,
      latestMarkerDigest: result.latestMarkerDigest,
      hasSeenMarker: result.latestMarkerStep >= 0,
      highestStepIndex: result.highestStepIndex,
      scanOffset: stat.size,
      cached: false,
    };
  }

  // Incremental overlapped tail scan for very large transcripts (> 8 MiB)
  const prevOffset = typeof prevState.transcriptOffset === "number" ? prevState.transcriptOffset : 0;
  const readStart = Math.max(0, prevOffset - LARGE_FILE_OVERLAP_BYTES);
  const length = stat.size - readStart;
  const buf = Buffer.allocUnsafe(length);
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    fs.readSync(fd, buf, 0, length, readStart);
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  let chunk = buf.toString("utf8");
  if (readStart > 0) {
    const firstNewline = chunk.indexOf("\n");
    if (firstNewline >= 0) {
      chunk = chunk.slice(firstNewline + 1);
    }
  }

  const prevSnap = prevState.transcriptSnapshot;
  const delta = scanJsonlChunk(chunk, (prevSnap.highestStepIndex || 0) + 1, matchOptions);

  let checkpointCount = prevSnap.checkpointCount || 0;
  for (const step of delta.checkpointSteps) {
    if (step > (prevSnap.latestCheckpointStep ?? -1)) {
      checkpointCount += 1;
    }
  }

  const latestCheckpointStep = Math.max(
    prevSnap.latestCheckpointStep ?? -1,
    delta.latestCheckpointStep
  );
  const latestCheckpointStatus =
    delta.latestCheckpointStep >= (prevSnap.latestCheckpointStep ?? -1) &&
    delta.latestCheckpointStep >= 0
      ? delta.latestCheckpointStatus
      : prevSnap.latestCheckpointStatus;

  const latestMarkerStep = Math.max(prevSnap.latestMarkerStep ?? -1, delta.latestMarkerStep);
  const latestMarkerDigest =
    delta.latestMarkerStep >= (prevSnap.latestMarkerStep ?? -1) && delta.latestMarkerStep >= 0
      ? delta.latestMarkerDigest
      : prevSnap.latestMarkerDigest;

  return {
    exists: true,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    truncated: false,
    checkpointCount,
    latestCheckpointStep,
    latestCheckpointStatus,
    latestMarkerStep,
    latestMarkerDigest,
    hasSeenMarker: latestMarkerStep >= 0,
    highestStepIndex: Math.max(prevSnap.highestStepIndex ?? -1, delta.highestStepIndex),
    scanOffset: stat.size,
    cached: false,
  };
}
