import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEffectivePrompt, PLUGIN_NAME } from "./config.mjs";
import { renderTemplate } from "./template.mjs";

const MAX_RULE_BYTES = 24000;
const GENERATED_HEADER = "<!-- Managed by agy-system-prompt sync-rule. Do not edit manually. -->";

/**
 * Resolve the target path for syncing an Antigravity native `always_on` rule file.
 *
 * @param {{ scope?: "global" | "workspace", cwd?: string, homeDir?: string }} [options]
 * @returns {string}
 */
export function resolveRuleTargetPath(options = {}) {
  const scope = options.scope || "global";
  const homeDir = options.homeDir || os.homedir();
  if (scope === "workspace") {
    const cwd = path.resolve(options.cwd || process.cwd());
    return path.join(cwd, ".agents", "rules", `${PLUGIN_NAME}.md`);
  }
  return path.join(homeDir, ".gemini", "config", "rules", `${PLUGIN_NAME}.md`);
}

/**
 * Sync the compiled system prompt into an Antigravity native `always_on` rule file.
 * Antigravity includes `always_on` rules in its non-shrinkable system prompt header on every turn,
 * surviving compaction natively (subject to the 24 KB per-file / 20k-token aggregate rules budget).
 *
 * @param {{
 *   scope?: "global" | "workspace",
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   configHome?: string
 * }} [options]
 */
export function syncNativeRule(options = {}) {
  const scope = options.scope || "global";
  const targetPath = resolveRuleTargetPath(options);
  const effective = loadEffectivePrompt({
    cwd: options.cwd,
    workspacePaths: options.cwd ? [options.cwd] : [],
    env: options.env,
    homeDir: options.homeDir,
    configHome: options.configHome,
  });

  if (!effective.rawText) {
    return {
      ok: false,
      targetPath,
      bytes: 0,
      exceedsLimit: false,
      warnings: ["No prompt content resolved; nothing to sync."],
    };
  }

  const body = effective.config.renderTemplates
    ? renderTemplate(effective.rawText, {
        cwd: options.cwd || process.cwd(),
        workspacePaths: options.cwd ? [options.cwd] : [],
        event: "always_on_rule",
      })
    : effective.rawText;

  const content = [
    "---",
    "trigger: always_on",
    'description: "Persistent system prompt managed by agy-system-prompt"',
    "---",
    "",
    GENERATED_HEADER,
    "",
    body,
    "",
  ].join("\n");

  const bytes = Buffer.byteLength(content, "utf8");
  const warnings = [...effective.warnings];
  const exceedsLimit = bytes > MAX_RULE_BYTES;
  if (exceedsLimit) {
    warnings.push(
      `Generated rule is ${bytes} bytes, exceeding Antigravity's ${MAX_RULE_BYTES}-byte per-file rule cap. Prefer hook strategy ("auto") for large prompts.`
    );
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");

  return {
    ok: true,
    scope,
    targetPath,
    bytes,
    exceedsLimit,
    sources: effective.sources,
    warnings,
  };
}

/**
 * Remove a previously synced rule file.
 *
 * @param {{ scope?: "global" | "workspace", cwd?: string, homeDir?: string }} [options]
 */
export function removeNativeRule(options = {}) {
  const targetPath = resolveRuleTargetPath(options);
  if (!fs.existsSync(targetPath)) {
    return { removed: false, targetPath };
  }
  fs.unlinkSync(targetPath);
  return { removed: true, targetPath };
}
