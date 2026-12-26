import { execFileSync } from "node:child_process";
import path from "node:path";

const KNOWN_VARS = new Set([
  "cwd",
  "workspace",
  "workspace_name",
  "model",
  "conversation_id",
  "root_conversation_id",
  "date",
  "iso_date",
  "git_branch",
  "event",
]);

/**
 * Resolve current git branch lazily (only invoked when `{{git_branch}}` appears in template).
 *
 * @param {string} cwd
 * @returns {string}
 */
function resolveGitBranch(cwd) {
  if (!cwd) return "";
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeout: 1000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Render known `{{variable}}` placeholders in a prompt string.
 * Unknown `{{...}}` tokens are preserved verbatim so prompts mentioning
 * Mustache/Handlebars/Jinja syntax are never corrupted.
 *
 * @param {string} template
 * @param {{
 *   cwd?: string,
 *   workspacePaths?: string[],
 *   modelName?: string,
 *   conversationId?: string,
 *   rootConversationId?: string,
 *   event?: string,
 *   now?: Date,
 *   includeEvent?: boolean
 * }} context
 * @returns {string}
 */
export function renderTemplate(template, context = {}) {
  if (!template || !template.includes("{{")) {
    return template;
  }

  const cwd = context.cwd || "";
  const workspace =
    (Array.isArray(context.workspacePaths) && context.workspacePaths[0]) || cwd || "";
  const now = context.now instanceof Date ? context.now : new Date();
  const includeEvent = context.includeEvent !== false;

  let gitBranchCache = null;
  const getGitBranch = () => {
    if (gitBranchCache === null) {
      gitBranchCache = resolveGitBranch(cwd || workspace);
    }
    return gitBranchCache;
  };

  const values = {
    cwd,
    workspace,
    workspace_name: workspace ? path.basename(workspace) : "",
    model: context.modelName || "",
    conversation_id: context.conversationId || "",
    root_conversation_id: context.rootConversationId || context.conversationId || "",
    date: now.toISOString().slice(0, 10),
    iso_date: now.toISOString(),
  };

  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (match, key) => {
    if (!KNOWN_VARS.has(key)) {
      return match;
    }
    if (key === "event") {
      return includeEvent ? context.event || "" : match;
    }
    if (key === "git_branch") {
      return getGitBranch();
    }
    return values[key] ?? "";
  });
}
