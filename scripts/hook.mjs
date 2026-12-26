#!/usr/bin/env node
/**
 * Antigravity CLI/App/IDE lifecycle hook entrypoint for `agy-system-prompt`.
 *
 * Reads the camelCase protojson hook payload from stdin (`SessionStart` or `PreInvocation`)
 * and writes a strict protojson response object to stdout. Always exits 0 (fail-open).
 */
import fs from "node:fs";
import { handleHookEvent } from "./lib/engine.mjs";

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function main() {
  const raw = readStdin().trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    process.stdout.write("{}\n");
    return;
  }

  const { output } = handleHookEvent(input);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

try {
  main();
} catch (err) {
  if (process.env.AGY_SYSTEM_PROMPT_DEBUG === "1") {
    process.stderr.write(
      `[agy-system-prompt] hook error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
    );
  }
  try {
    process.stdout.write("{}\n");
  } catch {
    // ignore broken pipe
  }
}
