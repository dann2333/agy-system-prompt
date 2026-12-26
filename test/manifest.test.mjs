import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plugin.json strictly conforms to Antigravity v1 plugin manifest schema", () => {
  const manifestPath = path.join(ROOT, "plugin.json");
  assert.ok(fs.existsSync(manifestPath), "plugin.json must exist at plugin root");

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const allowedKeys = new Set([
    "$schema",
    "name",
    "displayName",
    "description",
    "version",
    "disabled",
    "logo",
    "suggestedPrompts",
    "skills",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "extensions",
  ]);

  for (const key of Object.keys(manifest)) {
    assert.ok(allowedKeys.has(key), `Unexpected additionalProperty in plugin.json: "${key}"`);
  }

  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName && manifest.displayName.length > 0);
  assert.doesNotMatch(manifest.displayName, /^(Antigravity|Gemini|Claude|Cursor)\b/i);
  assert.doesNotMatch(manifest.displayName, /\b(Plugin|MCP)$/i);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.description.length >= 20 && manifest.description.length <= 200);

  assert.ok(manifest.logo, "logo should be declared");
  assert.ok(fs.existsSync(path.join(ROOT, manifest.logo)), `logo file missing: ${manifest.logo}`);

  assert.ok(Array.isArray(manifest.suggestedPrompts));
  assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
  for (const prompt of manifest.suggestedPrompts) {
    assert.match(prompt, /\S/);
  }

  assert.ok(manifest.author && typeof manifest.author === "object");
  for (const key of Object.keys(manifest.author)) {
    assert.ok(["name", "email", "url"].includes(key), `Unexpected author key: ${key}`);
  }
  assert.match(manifest.author.url, /^https:\/\//);
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\//);
});

test("hooks.json strictly conforms to Antigravity native hooks contract", () => {
  const hooksPath = path.join(ROOT, "hooks.json");
  assert.ok(fs.existsSync(hooksPath), "hooks.json must exist at plugin root");

  const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  const group = hooks["agy-system-prompt"];
  assert.ok(group && typeof group === "object");
  assert.equal(group.enabled, true);

  for (const eventName of ["SessionStart", "PreInvocation"]) {
    assert.ok(Array.isArray(group[eventName]), `${eventName} must be a flat array`);
    assert.ok(group[eventName].length > 0);
    for (const handler of group[eventName]) {
      assert.equal(handler.type, "command");
      assert.equal(handler.command, "node ./scripts/hook.mjs");
      assert.ok(Number.isInteger(handler.timeout) && handler.timeout > 0);
      assert.equal(handler.matcher, undefined, `${eventName} must not wrap in matcher`);
    }
  }

  const hookScript = path.join(ROOT, "scripts", "hook.mjs");
  assert.ok(fs.existsSync(hookScript));
});

test("bundled skill SKILL.md has valid frontmatter matching directory name", () => {
  const skillPath = path.join(ROOT, "skills", "system-prompt", "SKILL.md");
  assert.ok(fs.existsSync(skillPath));
  const text = fs.readFileSync(skillPath, "utf8").replace(/\r\n/g, "\n");
  assert.ok(text.startsWith("---\n"), "SKILL.md must begin with YAML frontmatter");
  const endIdx = text.indexOf("\n---\n", 4);
  assert.ok(endIdx > 0, "SKILL.md frontmatter must be properly closed");
  const fm = text.slice(4, endIdx);
  assert.match(fm, /^name:\s*system-prompt\s*$/m);
  assert.match(fm, /^description:/m);
});

test("repository root avoids files that trigger agy plugin validate --strict warnings", () => {
  const forbidden = [".mcp.json", "mcp.json", "AGENTS.md", "GEMINI.md", "hooks/hooks.json"];
  for (const rel of forbidden) {
    assert.equal(
      fs.existsSync(path.join(ROOT, rel)),
      false,
      `File "${rel}" should not exist at plugin root`
    );
  }
});
