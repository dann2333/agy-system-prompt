import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadEffectivePrompt } from "../scripts/lib/config.mjs";
import { renderTemplate } from "../scripts/lib/template.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("layers global, profile, workspace (root -> subdir), and env prompts cleanly", () => {
  const root = makeTempDir("agy-sp-cfg-");
  const configHome = path.join(root, "config-home");
  const repoRoot = path.join(root, "repo");
  const subDir = path.join(repoRoot, "packages", "api");

  try {
    fs.mkdirSync(path.join(configHome, "profiles"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(subDir, ".agents"), { recursive: true });

    fs.writeFileSync(path.join(configHome, "prompt.md"), "GLOBAL_RULE", "utf8");
    fs.writeFileSync(path.join(configHome, "profiles", "strict.md"), "STRICT_PROFILE", "utf8");
    fs.writeFileSync(path.join(repoRoot, ".agents", "system-prompt.md"), "REPO_ROOT_RULE", "utf8");
    fs.writeFileSync(path.join(subDir, ".agents", "system-prompt.md"), "SUBDIR_RULE", "utf8");

    const envFile = path.join(root, "extra.md");
    fs.writeFileSync(envFile, "ENV_FILE_RULE", "utf8");

    const loaded = loadEffectivePrompt({
      cwd: subDir,
      workspacePaths: [subDir],
      configHome,
      env: {
        AGY_SYSTEM_PROMPT_PROFILE: "strict",
        AGY_SYSTEM_PROMPT_FILE: envFile,
        AGY_SYSTEM_PROMPT: "ENV_INLINE_RULE",
      },
    });

    assert.equal(loaded.enabled, true);
    assert.deepEqual(
      loaded.sources.map((s) => s.kind),
      ["global-file", "workspace-file", "workspace-file", "profile", "env-file", "env-inline"]
    );
    assert.ok(loaded.rawText.indexOf("GLOBAL_RULE") < loaded.rawText.indexOf("REPO_ROOT_RULE"));
    assert.ok(loaded.rawText.indexOf("REPO_ROOT_RULE") < loaded.rawText.indexOf("SUBDIR_RULE"));
    assert.ok(loaded.rawText.indexOf("SUBDIR_RULE") < loaded.rawText.indexOf("STRICT_PROFILE"));
    assert.ok(loaded.rawText.indexOf("STRICT_PROFILE") < loaded.rawText.indexOf("ENV_FILE_RULE"));
    assert.ok(loaded.rawText.indexOf("ENV_FILE_RULE") < loaded.rawText.indexOf("ENV_INLINE_RULE"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("supports workspace replace/prepend modes and AGY_SYSTEM_PROMPT_MODE=replace", () => {
  const root = makeTempDir("agy-sp-modes-");
  const configHome = path.join(root, "config-home");
  const repoRoot = path.join(root, "repo");

  try {
    fs.mkdirSync(configHome, { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".agents"), { recursive: true });

    fs.writeFileSync(path.join(configHome, "prompt.md"), "GLOBAL", "utf8");
    fs.writeFileSync(
      path.join(repoRoot, ".agents", "system-prompt.json"),
      JSON.stringify({ mode: "replace", prompt: "WORKSPACE_ONLY" }),
      "utf8"
    );

    const wsReplaced = loadEffectivePrompt({
      cwd: repoRoot,
      configHome,
      env: {},
    });
    assert.equal(wsReplaced.rawText, "WORKSPACE_ONLY");

    const envReplaced = loadEffectivePrompt({
      cwd: repoRoot,
      configHome,
      env: {
        AGY_SYSTEM_PROMPT: "SESSION_OVERRIDE_ONLY",
        AGY_SYSTEM_PROMPT_MODE: "replace",
      },
    });
    assert.equal(envReplaced.rawText, "SESSION_OVERRIDE_ONLY");

    const envDisabled = loadEffectivePrompt({
      cwd: repoRoot,
      configHome,
      env: { AGY_SYSTEM_PROMPT_DISABLED: "1" },
    });
    assert.equal(envDisabled.enabled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("template renderer substitutes known variables and preserves unknown Mustache tokens", () => {
  const out = renderTemplate(
    "ws={{workspace_name}} model={{model}} event={{event}} date={{date}} keep={{unknown_var}}",
    {
      cwd: "/work/my-app",
      workspacePaths: ["/work/my-app"],
      modelName: "gemini-3.6-pro",
      event: "post_compact",
      now: new Date("2026-12-26T18:30:00.000Z"),
    }
  );
  assert.equal(
    out,
    "ws=my-app model=gemini-3.6-pro event=post_compact date=2026-12-26 keep={{unknown_var}}"
  );
});
