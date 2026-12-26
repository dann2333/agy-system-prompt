import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_NAME = "agy-system-prompt";
export const MARKER_SOURCE = "agy-system-prompt";
export const DEFAULT_INJECT_FILENAME = "system-prompt.md";
export const DEFAULT_CONFIG_FILENAME = "agy-system-prompt.json";

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  file: DEFAULT_INJECT_FILENAME,
  includeSubagents: false,
  reinjectOnChange: true,
  reinjectEveryNTurns: 0,
  debug: false,
});

/**
 * Expand a leading `~`, `~/`, or `~\` to the user's home directory.
 *
 * @param {string} inputPath
 * @param {string} [homeDir]
 * @returns {string}
 */
export function expandHome(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== "string" || !inputPath) {
    return inputPath;
  }
  if (inputPath === "~") {
    return homeDir;
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Resolve the `~/.gemini` root directory (overridable via `AGY_GEMINI_DIR` for testing/custom setups).
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [homeDir]
 * @returns {string}
 */
export function getGeminiDir(env = process.env, homeDir = os.homedir()) {
  if (env.AGY_GEMINI_DIR && env.AGY_GEMINI_DIR.trim()) {
    return path.resolve(expandHome(env.AGY_GEMINI_DIR.trim(), homeDir));
  }
  return path.join(homeDir, ".gemini");
}

/**
 * Resolve the optional plugin config file path (`~/.gemini/agy-system-prompt.json`).
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [homeDir]
 * @returns {string}
 */
export function getConfigPath(env = process.env, homeDir = os.homedir()) {
  return path.join(getGeminiDir(env, homeDir), DEFAULT_CONFIG_FILENAME);
}

/**
 * Parse a boolean environment variable string.
 *
 * @param {string | undefined} value
 * @returns {boolean | undefined}
 */
export function parseEnvBool(value) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

/**
 * Safely read and parse a JSON object file.
 *
 * @param {string} filePath
 * @returns {{ data: Record<string, unknown> | null, error: string | null }}
 */
export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { data: null, error: null };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { data: null, error: `Expected JSON object in ${filePath}` };
    }
    return { data: parsed, error: null };
  } catch (err) {
    return {
      data: null,
      error: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Resolve the target injection file path.
 * - Relative paths (e.g. `"system-prompt.md"` or `"prompts/inject.md"`) resolve directly under `~/.gemini/`.
 * - `~`-prefixed and absolute paths resolve normally.
 *
 * @param {string} fileSpec
 * @param {string} geminiDir
 * @param {string} [homeDir]
 * @returns {string}
 */
export function resolveInjectFilePath(fileSpec, geminiDir, homeDir = os.homedir()) {
  const cleaned = typeof fileSpec === "string" && fileSpec.trim() ? fileSpec.trim() : DEFAULT_INJECT_FILENAME;
  const expanded = expandHome(cleaned, homeDir);
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(geminiDir, expanded);
}

/**
 * Load `~/.gemini/agy-system-prompt.json` (optional) merged with defaults.
 *
 * @param {{ env?: Record<string, string | undefined>, homeDir?: string }} [options]
 */
export function loadConfig(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const geminiDir = getGeminiDir(env, homeDir);
  const configPath = path.join(geminiDir, DEFAULT_CONFIG_FILENAME);
  const warnings = [];

  const { data, error } = readJsonSafe(configPath);
  if (error) warnings.push(error);

  const config = { ...DEFAULT_CONFIG };
  if (data) {
    if (typeof data.enabled === "boolean") config.enabled = data.enabled;
    if (typeof data.file === "string" && data.file.trim()) config.file = data.file.trim();
    if (typeof data.includeSubagents === "boolean") config.includeSubagents = data.includeSubagents;
    if (typeof data.reinjectOnChange === "boolean") config.reinjectOnChange = data.reinjectOnChange;
    if (
      typeof data.reinjectEveryNTurns === "number" &&
      Number.isFinite(data.reinjectEveryNTurns) &&
      data.reinjectEveryNTurns >= 0
    ) {
      config.reinjectEveryNTurns = Math.floor(data.reinjectEveryNTurns);
    }
    if (typeof data.debug === "boolean") config.debug = data.debug;
  }

  return { config, geminiDir, configPath, configExists: Boolean(data), warnings };
}

/**
 * Resolve the fixed injection file under `~/.gemini/` and read its entire UTF-8 contents verbatim.
 *
 * Zero truncation, zero template substitution, zero wrapper tags — the entire file is returned as-is.
 *
 * @param {{ env?: Record<string, string | undefined>, homeDir?: string }} [options]
 */
export function loadInjectionFile(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const loaded = loadConfig({ env, homeDir });
  const config = { ...loaded.config };
  const warnings = [...loaded.warnings];

  if (parseEnvBool(env.AGY_SYSTEM_PROMPT_DISABLED) === true) {
    config.enabled = false;
  }
  const envDebug = parseEnvBool(env.AGY_SYSTEM_PROMPT_DEBUG);
  if (envDebug !== undefined) {
    config.debug = envDebug;
  }
  const envSubagents = parseEnvBool(env.AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS);
  if (envSubagents !== undefined) {
    config.includeSubagents = envSubagents;
  }

  const fileSpec =
    env.AGY_SYSTEM_PROMPT_FILE && env.AGY_SYSTEM_PROMPT_FILE.trim()
      ? env.AGY_SYSTEM_PROMPT_FILE.trim()
      : config.file;
  const filePath = resolveInjectFilePath(fileSpec, loaded.geminiDir, homeDir);

  let exists = false;
  let content = "";
  let bytes = 0;

  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        exists = true;
        content = fs.readFileSync(filePath, "utf8");
        bytes = Buffer.byteLength(content, "utf8");
      } else {
        warnings.push(`Configured injection path is not a regular file: ${filePath}`);
      }
    }
  } catch (err) {
    warnings.push(
      `Failed to read injection file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return {
    enabled: Boolean(config.enabled),
    geminiDir: loaded.geminiDir,
    configPath: loaded.configPath,
    config,
    filePath,
    exists,
    content,
    hasContent: content.trim().length > 0,
    bytes,
    warnings,
  };
}
