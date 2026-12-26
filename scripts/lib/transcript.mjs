import fs from "node:fs";
import { MARKER_SOURCE } from "./config.mjs";

const FULL_SCAN_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
const LARGE_FILE_OVERLAP_BYTES = 64 * 1024; // 64 KiB overlap for in-place rewrites near tail

/**
 * Determine whether a parsed transcript.jsonl record represents a compaction checkpoint.
 * Supports Antigravity's verified `type: "CHECKPOINT"` format as well as proto-prefixed
 * and future compaction record shapes.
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
 * Extract our injection marker digest from a transcript record if it was injected by this plugin.
 *
 * @param {Record<string, unknown>} record
 * @returns {{ matched: boolean, digest: string | null }}
 */
export function matchInjectedMarker(record) {
  if (!record || typeof record !== "object") {
    return { matched: false, digest: null };
  }

  // Check metadata object (both top-level and nested under systemMessage)
  const metaCandidates = [
    record.metadata,
    record.systemMessage && typeof record.systemMessage === "object"
      ? /** @type {Record<string, unknown>} */ (record.systemMessage).metadata
      : null,
  ];

  for (const meta of metaCandidates) {
    if (meta && typeof meta === "object" && /** @type {Record<string, unknown>} */ (meta).source === MARKER_SOURCE) {
      const digest =
        typeof (/** @type {Record<string, unknown>} */ (meta).digest) === "string"
          ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (meta).digest)
          : null;
      return { matched: true, digest };
    }
  }

  // Only inspect text content on system/generic records to avoid matching user prompts or tool output discussing the plugin
  const type = typeof record.type === "string" ? record.type.toUpperCase() : "";
  const source = typeof record.source === "string" ? record.source.toUpperCase() : "";
  const isSystemStep =
    type.includes("SYSTEM") ||
    source === "SYSTEM" ||
    Boolean(record.systemMessage);

  if (!isSystemStep) {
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
    if (!text.includes(MARKER_SOURCE)) continue;
    const tagMatch = /<[a-zA-Z0-9_-]+\s+[^>]*source="agy-system-prompt"[^>]*>/.exec(text);
    if (tagMatch) {
      const digestMatch = /digest="([a-f0-9]+)"/i.exec(tagMatch[0]);
      return { matched: true, digest: digestMatch ? digestMatch[1] : null };
    }
    const commentMatch = /<!--\s*agy-system-prompt(?:\s+digest=([a-f0-9]+))?\s*-->/i.exec(text);
    if (commentMatch) {
      return { matched: true, digest: commentMatch[1] || null };
    }
  }

  return { matched: false, digest: null };
}

/**
 * Extract a numeric ordering key from a transcript record (`step_index` preferred,
 * falling back to `stepIdx` or the 0-based line number).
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
 * Scan raw JSONL text and summarize checkpoint & injection marker positions.
 *
 * @param {string} text
 * @param {number} [startingLineIndex]
 */
function scanJsonlChunk(text, startingLineIndex = 0) {
  const lines = text.split("\n");
  // If the file doesn't end with newline, still attempt parsing the final line if complete JSON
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

    const marker = matchInjectedMarker(record);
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
 * previously injected system prompt markers.
 *
 * - Skips reading completely when `(size, mtimeMs)` matches the cached state.
 * - Detects truncation/rewrites (e.g. `/rewind`) when `size < prevState.transcriptSize`.
 * - Performs a fast full scan for files <= 8 MiB (catching in-place `RUNNING -> DONE` rewrites)
 *   and an overlapped tail scan for larger files.
 *
 * @param {string | undefined} transcriptPath
 * @param {Record<string, any>} [prevState]
 */
export function inspectTranscript(transcriptPath, prevState = {}) {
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
  if (prevSize === stat.size && prevMtime === stat.mtimeMs && prevState.transcriptSnapshot) {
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

  // Full scan for normal-sized transcripts (<= 8 MiB) or after truncation
  if (stat.size <= FULL_SCAN_MAX_BYTES || truncated || !prevState.transcriptSnapshot) {
    let content;
    try {
      content = fs.readFileSync(transcriptPath, "utf8");
    } catch {
      return empty;
    }

    const result = scanJsonlChunk(content, 0);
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
    // Align to the start of the first full line inside the overlap window
    const firstNewline = chunk.indexOf("\n");
    if (firstNewline >= 0) {
      chunk = chunk.slice(firstNewline + 1);
    }
  }

  const prevSnap = prevState.transcriptSnapshot;
  const delta = scanJsonlChunk(chunk, (prevSnap.highestStepIndex || 0) + 1);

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
    delta.latestCheckpointStep >= (prevSnap.latestCheckpointStep ?? -1) && delta.latestCheckpointStep >= 0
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
