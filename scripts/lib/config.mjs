import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_NAME = "agy-system-prompt";
export const MARKER_SOURCE = "agy-system-prompt";
export const VALID_STRATEGIES = new Set(["auto", "every-turn", "rule-only", "hybrid"]);
export const VALID_MERGE_MODES = new Set(["append", "prepend", "replace"]);

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  strategy: "auto",
  activeProfile: null,
  prompt: "",
  promptFiles: ["prompt.md"],
  workspaceAutoDiscover: true,
  includeSubagents: false,
  reinjectOnChange: true,
  reinjectEveryNTurns: 0,
  renderTemplates: true,
  wrapTag: "persistent_system_prompt",
  postCompactNote:
    "Context compaction occurred. The following persistent system instructions remain strictly in effect.",
  separator: "\n\n---\n\n",
  debug: false,
});

/**
 * Expand a leading `~` or `~/` / `~\` to the user's home directory.
 * Forms like `~user/...` are returned unchanged, matching Antigravity's rules.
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
 * Resolve the global configuration directory for agy-system-prompt.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [homeDir]
 * @returns {string}
 */
export function getConfigHome(env = process.env, homeDir = os.homedir()) {
  if (env.AGY_SYSTEM_PROMPT_HOME && env.AGY_SYSTEM_PROMPT_HOME.trim()) {
    return path.resolve(expandHome(env.AGY_SYSTEM_PROMPT_HOME.trim(), homeDir));
  }
  return path.join(homeDir, ".gemini", "config", PLUGIN_NAME);
}

/**
 * Parse a truthy/falsy environment variable string.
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
 * Safely read and parse a JSON file, returning null when missing or invalid.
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
 * Safely read a UTF-8 text file.
 *
 * @param {string} filePath
 * @returns {string | null}
 */
function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Resolve a path against a base directory with `~` support.
 *
 * @param {string} rawPath
 * @param {string} baseDir
 * @param {string} [homeDir]
 * @returns {string}
 */
export function resolvePromptPath(rawPath, baseDir, homeDir = os.homedir()) {
  const expanded = expandHome(rawPath.trim(), homeDir);
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(baseDir, expanded);
}

/**
 * Find the nearest VCS repository root (.git or .jj) walking upward from startDir.
 * Returns null if startDir is not inside a repository.
 *
 * @param {string} startDir
 * @returns {string | null}
 */
export function findVcsRoot(startDir) {
  if (!startDir) return null;
  let current = path.resolve(startDir);
  while (true) {
    if (
      fs.existsSync(path.join(current, ".git")) ||
      fs.existsSync(path.join(current, ".jj"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Collect ordered workspace directories to inspect, walking up from cwd to VCS root
 * (ordered root -> cwd, matching Antigravity's customization discovery) plus any
 * additional mounted workspacePaths.
 *
 * @param {string | undefined} cwd
 * @param {string[] | undefined} workspacePaths
 * @returns {string[]}
 */
export function collectDiscoveryDirs(cwd, workspacePaths) {
  const ordered = [];
  const seen = new Set();

  const addDir = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      // Keep resolved path when realpath fails.
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      ordered.push(resolved);
    }
  };

  const primary = cwd || (Array.isArray(workspacePaths) && workspacePaths[0]) || "";
  if (primary && fs.existsSync(primary)) {
    const start = path.resolve(primary);
    const vcsRoot = findVcsRoot(start);
    const chain = [];
    if (vcsRoot) {
      let cur = start;
      while (true) {
        chain.push(cur);
        if (cur === vcsRoot) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      chain.reverse(); // root -> cwd
    } else {
      chain.push(start);
    }
    for (const dir of chain) {
      addDir(dir);
    }
  }

  if (Array.isArray(workspacePaths)) {
    for (const wp of workspacePaths) {
      if (wp && fs.existsSync(wp)) {
        addDir(wp);
      }
    }
  }

  return ordered;
}

/**
 * Parse a list of file paths from an environment variable such as AGY_SYSTEM_PROMPT_FILE.
 * Preserves a single path verbatim if it exists on disk (handling colons in unusual names),
 * otherwise splits on the platform path delimiter (`:` on POSIX, `;` on Windows).
 *
 * @param {string} raw
 * @param {string} cwd
 * @param {string} [homeDir]
 * @returns {string[]}
 */
export function parseEnvFileList(raw, cwd, homeDir = os.homedir()) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const asSingle = resolvePromptPath(trimmed, cwd || process.cwd(), homeDir);
  if (fs.existsSync(asSingle)) {
    return [asSingle];
  }
  return trimmed
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => resolvePromptPath(segment, cwd || process.cwd(), homeDir));
}

/**
 * Sanitize and merge partial config overrides onto a base config object.
 *
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown> | null | undefined} overrides
 * @returns {Record<string, unknown>}
 */
function mergeConfigSettings(base, overrides) {
  if (!overrides || typeof overrides !== "object") return { ...base };
  const next = { ...base };

  if (typeof overrides.enabled === "boolean") next.enabled = overrides.enabled;
  if (typeof overrides.strategy === "string" && VALID_STRATEGIES.has(overrides.strategy)) {
    next.strategy = overrides.strategy;
  }
  if (overrides.activeProfile === null || typeof overrides.activeProfile === "string") {
    next.activeProfile = overrides.activeProfile || null;
  }
  if (typeof overrides.workspaceAutoDiscover === "boolean") {
    next.workspaceAutoDiscover = overrides.workspaceAutoDiscover;
  }
  if (typeof overrides.includeSubagents === "boolean") {
    next.includeSubagents = overrides.includeSubagents;
  }
  if (typeof overrides.reinjectOnChange === "boolean") {
    next.reinjectOnChange = overrides.reinjectOnChange;
  }
  if (
    typeof overrides.reinjectEveryNTurns === "number" &&
    Number.isFinite(overrides.reinjectEveryNTurns) &&
    overrides.reinjectEveryNTurns >= 0
  ) {
    next.reinjectEveryNTurns = Math.floor(overrides.reinjectEveryNTurns);
  }
  if (typeof overrides.renderTemplates === "boolean") {
    next.renderTemplates = overrides.renderTemplates;
  }
  if (typeof overrides.wrapTag === "string") {
    next.wrapTag = overrides.wrapTag.trim();
  }
  if (typeof overrides.postCompactNote === "string") {
    next.postCompactNote = overrides.postCompactNote;
  }
  if (typeof overrides.separator === "string") {
    next.separator = overrides.separator;
  }
  if (typeof overrides.debug === "boolean") {
    next.debug = overrides.debug;
  }

  return next;
}

/**
 * Find a named profile file inside `<configHome>/profiles/`.
 *
 * @param {string} configHome
 * @param {string} profileName
 * @returns {string | null}
 */
export function resolveProfileFile(configHome, profileName) {
  if (!profileName || typeof profileName !== "string") return null;
  const safeName = profileName.trim();
  if (!safeName || safeName.includes("..") || safeName.includes("/") || safeName.includes("\\")) {
    return null;
  }
  const profilesDir = path.join(configHome, "profiles");
  const candidates = [
    path.join(profilesDir, safeName),
    path.join(profilesDir, `${safeName}.md`),
    path.join(profilesDir, `${safeName}.txt`),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * List available profile names in `<configHome>/profiles/`.
 *
 * @param {string} configHome
 * @returns {Array<{ name: string, path: string }>}
 */
export function listProfiles(configHome) {
  const profilesDir = path.join(configHome, "profiles");
  if (!fs.existsSync(profilesDir)) return [];
  try {
    return fs
      .readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => ({
        name: entry.name.replace(/\.(md|txt)$/i, ""),
        path: path.join(profilesDir, entry.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * Load global config.json merged with DEFAULT_CONFIG.
 *
 * @param {string} configHome
 * @returns {{ config: typeof DEFAULT_CONFIG & Record<string, any>, configPath: string, exists: boolean, warnings: string[] }}
 */
export function loadGlobalConfig(configHome) {
  const configPath = path.join(configHome, "config.json");
  const warnings = [];
  const { data, error } = readJsonSafe(configPath);
  if (error) warnings.push(error);

  const merged = mergeConfigSettings(DEFAULT_CONFIG, data);
  if (data) {
    if (typeof data.prompt === "string") merged.prompt = data.prompt;
    if (Array.isArray(data.promptFiles)) {
      merged.promptFiles = data.promptFiles.filter((f) => typeof f === "string" && f.trim());
    }
  } else {
    merged.prompt = DEFAULT_CONFIG.prompt;
    merged.promptFiles = [...DEFAULT_CONFIG.promptFiles];
  }

  return {
    config: merged,
    configPath,
    exists: Boolean(data),
    warnings,
  };
}

/**
 * Apply a layer of prompt parts using a merge mode ("append" | "prepend" | "replace").
 *
 * @param {Array<{ kind: string, label: string, path: string | null, text: string }>} current
 * @param {Array<{ kind: string, label: string, path: string | null, text: string }>} incoming
 * @param {string} mode
 */
function applyLayer(current, incoming, mode) {
  if (incoming.length === 0) return current;
  if (mode === "replace") return [...incoming];
  if (mode === "prepend") return [...incoming, ...current];
  return [...current, ...incoming];
}

/**
 * Resolve all active configuration layers and prompt sources for a hook or CLI invocation.
 *
 * @param {{
 *   cwd?: string,
 *   workspacePaths?: string[],
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   configHome?: string
 * }} [options]
 */
export function loadEffectivePrompt(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const configHome = options.configHome || getConfigHome(env, homeDir);
  const warnings = [];

  // 1. Global config
  const globalLoaded = loadGlobalConfig(configHome);
  warnings.push(...globalLoaded.warnings);
  let config = { ...globalLoaded.config };

  // Global prompt layers
  let layers = [];
  const seenFiles = new Set();

  const addFilePart = (filePath, kind, label, silentIfMissing = false) => {
    const resolved = path.resolve(filePath);
    let dedupeKey = resolved;
    try {
      if (fs.existsSync(resolved)) {
        dedupeKey = fs.realpathSync(resolved);
      }
    } catch {
      // Keep resolved path.
    }
    if (seenFiles.has(dedupeKey)) return null;
    const content = readTextSafe(resolved);
    if (content === null) {
      if (!silentIfMissing) {
        warnings.push(`Prompt file not found: ${resolved}`);
      }
      return null;
    }
    const trimmed = content.trim();
    seenFiles.add(dedupeKey);
    if (!trimmed) return null;
    return { kind, label, path: resolved, text: trimmed };
  };

  if (typeof config.prompt === "string" && config.prompt.trim()) {
    layers.push({
      kind: "global-inline",
      label: "global:config.prompt",
      path: globalLoaded.configPath,
      text: config.prompt.trim(),
    });
  }

  for (const relOrAbs of config.promptFiles || []) {
    const isDefaultPromptFile = relOrAbs === "prompt.md";
    const resolved = resolvePromptPath(relOrAbs, configHome, homeDir);
    const part = addFilePart(resolved, "global-file", `global:${relOrAbs}`, isDefaultPromptFile);
    if (part) layers.push(part);
  }

  // 2. Workspace auto-discovery (root -> cwd)
  const discoveredWorkspaceFiles = [];
  if (config.workspaceAutoDiscover) {
    const dirs = collectDiscoveryDirs(options.cwd, options.workspacePaths);
    for (const dir of dirs) {
      const dotDirs = [path.join(dir, ".agents"), path.join(dir, ".agent")];
      for (const dotDir of dotDirs) {
        if (!fs.existsSync(dotDir)) continue;

        const wsJsonPath = path.join(dotDir, "system-prompt.json");
        const { data: wsJson, error: wsErr } = readJsonSafe(wsJsonPath);
        if (wsErr) warnings.push(wsErr);

        if (wsJson) {
          discoveredWorkspaceFiles.push(wsJsonPath);
          config = mergeConfigSettings(config, wsJson);
        }

        const wsParts = [];
        const wsMdPath = path.join(dotDir, "system-prompt.md");
        const wsMdPart = addFilePart(wsMdPath, "workspace-file", `workspace:${path.relative(dir, wsMdPath)}`, true);
        if (wsMdPart) {
          discoveredWorkspaceFiles.push(wsMdPath);
          wsParts.push(wsMdPart);
        }

        if (wsJson) {
          if (typeof wsJson.prompt === "string" && wsJson.prompt.trim()) {
            wsParts.push({
              kind: "workspace-inline",
              label: `workspace:${path.basename(dir)}/system-prompt.json`,
              path: wsJsonPath,
              text: wsJson.prompt.trim(),
            });
          }
          if (Array.isArray(wsJson.promptFiles)) {
            for (const f of wsJson.promptFiles) {
              if (typeof f !== "string" || !f.trim()) continue;
              const resolved = resolvePromptPath(f, dir, homeDir);
              const part = addFilePart(resolved, "workspace-file", `workspace:${f}`, false);
              if (part) {
                discoveredWorkspaceFiles.push(resolved);
                wsParts.push(part);
              }
            }
          }
        }

        const wsMode =
          wsJson && typeof wsJson.mode === "string" && VALID_MERGE_MODES.has(wsJson.mode)
            ? wsJson.mode
            : "append";
        layers = applyLayer(layers, wsParts, wsMode);
      }
    }
  }

  // 3. Environment variable overrides
  const envDisabled = parseEnvBool(env.AGY_SYSTEM_PROMPT_DISABLED);
  if (envDisabled === true) {
    config.enabled = false;
  }
  const envDebug = parseEnvBool(env.AGY_SYSTEM_PROMPT_DEBUG);
  if (envDebug !== undefined) {
    config.debug = envDebug;
  }
  if (env.AGY_SYSTEM_PROMPT_STRATEGY && VALID_STRATEGIES.has(env.AGY_SYSTEM_PROMPT_STRATEGY.trim())) {
    config.strategy = env.AGY_SYSTEM_PROMPT_STRATEGY.trim();
  }
  if (env.AGY_SYSTEM_PROMPT_PROFILE !== undefined && env.AGY_SYSTEM_PROMPT_PROFILE.trim() !== "") {
    config.activeProfile = env.AGY_SYSTEM_PROMPT_PROFILE.trim();
  }
  const envSubagents = parseEnvBool(env.AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS);
  if (envSubagents !== undefined) {
    config.includeSubagents = envSubagents;
  }

  // Active profile layer (evaluated after workspace/env profile overrides)
  if (config.activeProfile) {
    const profilePath = resolveProfileFile(configHome, config.activeProfile);
    if (profilePath) {
      const part = addFilePart(profilePath, "profile", `profile:${config.activeProfile}`, false);
      if (part) layers.push(part);
    } else {
      warnings.push(`Profile "${config.activeProfile}" not found in ${path.join(configHome, "profiles")}`);
    }
  }

  // Environment prompt files & inline prompt
  const envParts = [];
  if (env.AGY_SYSTEM_PROMPT_FILE && env.AGY_SYSTEM_PROMPT_FILE.trim()) {
    const files = parseEnvFileList(env.AGY_SYSTEM_PROMPT_FILE, options.cwd || process.cwd(), homeDir);
    for (const file of files) {
      const part = addFilePart(file, "env-file", `env:${path.basename(file)}`, false);
      if (part) envParts.push(part);
    }
  }
  if (env.AGY_SYSTEM_PROMPT && env.AGY_SYSTEM_PROMPT.trim()) {
    envParts.push({
      kind: "env-inline",
      label: "env:AGY_SYSTEM_PROMPT",
      path: null,
      text: env.AGY_SYSTEM_PROMPT.trim(),
    });
  }

  const envMode =
    env.AGY_SYSTEM_PROMPT_MODE && VALID_MERGE_MODES.has(env.AGY_SYSTEM_PROMPT_MODE.trim())
      ? env.AGY_SYSTEM_PROMPT_MODE.trim()
      : "append";
  layers = applyLayer(layers, envParts, envMode);

  const rawText = layers.map((l) => l.text).join(config.separator).trim();

  return {
    enabled: Boolean(config.enabled),
    configHome,
    configPath: globalLoaded.configPath,
    config,
    sources: layers.map((l) => ({
      kind: l.kind,
      label: l.label,
      path: l.path,
      chars: l.text.length,
    })),
    discoveredWorkspaceFiles,
    rawText,
    warnings,
  };
}
