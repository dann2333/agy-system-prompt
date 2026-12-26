import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG_FILENAME, DEFAULT_INJECT_FILENAME, loadInjectionFile } from "../scripts/lib/config.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("defaults strictly to ~/.gemini/system-prompt.md and reads entire file verbatim without config.json", () => {
  const fakeHome = makeTempDir("agy-sp-home-");
  const geminiDir = path.join(fakeHome, ".gemini");
  const targetFile = path.join(geminiDir, DEFAULT_INJECT_FILENAME);

  try {
    fs.mkdirSync(geminiDir, { recursive: true });
    // Include > 40 KB content, literal {{placeholders}}, XML-like tags, and trailing newlines
    const rawContent =
      `# Core System Prompt\nLiteral {{model}} {{date}} <custom_tag>\n\n` +
      `${"LINE_VERBATIM_CHECK_0123456789\n".repeat(1500)}END_MARKER\n`;
    fs.writeFileSync(targetFile, rawContent, "utf8");

    const loaded = loadInjectionFile({ homeDir: fakeHome, env: {} });
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.hasContent, true);
    assert.equal(loaded.filePath, targetFile);
    assert.equal(loaded.content, rawContent, "Entire file must be read 100% verbatim with zero truncation");
    assert.ok(loaded.bytes > 40000, "Must support files larger than Antigravity's 24 KB rule cap");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("resolves custom fixed filename under ~/.gemini/ via agy-system-prompt.json and supports env overrides", () => {
  const fakeHome = makeTempDir("agy-sp-custom-");
  const geminiDir = path.join(fakeHome, ".gemini");

  try {
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({ file: "inject.md" }),
      "utf8"
    );
    fs.writeFileSync(path.join(geminiDir, "inject.md"), "CUSTOM_GEMINI_INJECT_CONTENT", "utf8");

    const fromConfig = loadInjectionFile({ homeDir: fakeHome, env: {} });
    assert.equal(fromConfig.filePath, path.join(geminiDir, "inject.md"));
    assert.equal(fromConfig.content, "CUSTOM_GEMINI_INJECT_CONTENT");

    // Relative env override resolves under ~/.gemini/
    fs.writeFileSync(path.join(geminiDir, "alt.txt"), "ALT_INJECT", "utf8");
    const fromEnvRel = loadInjectionFile({
      homeDir: fakeHome,
      env: { AGY_SYSTEM_PROMPT_FILE: "alt.txt" },
    });
    assert.equal(fromEnvRel.filePath, path.join(geminiDir, "alt.txt"));
    assert.equal(fromEnvRel.content, "ALT_INJECT");

    // Disabled env override
    const disabled = loadInjectionFile({
      homeDir: fakeHome,
      env: { AGY_SYSTEM_PROMPT_DISABLED: "1" },
    });
    assert.equal(disabled.enabled, false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("returns exists=false gracefully when ~/.gemini/system-prompt.md does not exist", () => {
  const fakeHome = makeTempDir("agy-sp-missing-");
  try {
    const loaded = loadInjectionFile({ homeDir: fakeHome, env: {} });
    assert.equal(loaded.exists, false);
    assert.equal(loaded.hasContent, false);
    assert.equal(loaded.content, "");
    assert.equal(loaded.filePath, path.join(fakeHome, ".gemini", DEFAULT_INJECT_FILENAME));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
