# agy-system-prompt

[English Documentation](./README.en.md)

一个零依赖、跨平台的 **Google Antigravity CLI (`agy`) 插件**（同时兼容 Antigravity App 与 IDE）：

- **会话开始前注入**：通过 Antigravity 原生 `SessionStart` 生命周期 Hook，在首次模型调用之前将指定的系统提示词以 `systemMessage` 注入会话轨迹。
- **`/compact` 与自动压缩后持久保持，不被压掉**：Antigravity 原生 `SessionStart` 在会话中只触发一次，当用户执行 `/compact` 或长对话触发自动压缩（auto-compaction）生成 `CHECKPOINT` 节点时，早期注入的 `systemMessage` 会被摘要覆盖或稀释。本插件通过 `PreInvocation` Hook 对 `transcript.jsonl`、`initialNumSteps` 与 `/compact` 指令做多层检测，**在普通轮次零重复注入（不浪费 Token），一旦发生手动/自动压缩或 `/rewind` 回退，立即在下次模型调用前原样重新注入**。
- **灵活的分层配置与 CLI 管理**：支持全局提示词、项目级 `.agents/system-prompt.md`、命名 Profile、环境变量单次覆盖、动态模板变量、以及可选的原生 `always_on` 规则同步。

## 工作原理

```text
新会话启动
  │
  ▼
SessionStart Hook ──▶ 读取分层提示词（全局 / 项目 / Profile / 环境变量）
  │                   ──▶ 返回 injectSteps: [{ systemMessage }]（首次调用前注入）
  ▼
正常对话与工具循环（PreInvocation）
  │
  ├─ 无新 CHECKPOINT / 无回退 / 内容未变 ──▶ 返回 {}（零重复、零额外 Token）
  │
  ├─ 检测到 transcript.jsonl 新增 CHECKPOINT（手动 /compact 或自动压缩）
  ├─ 或检测到 /compact <指令> / 挂起标记
  ├─ 或检测到 /rewind 步骤回退 / 日志截断
  └─ 或检测到提示词文件热更新
        │
        ▼
      立即重新注入 verbatim systemMessage（带 post_compact 声明），确保约束持续生效
```

### 为什么不直接全靠 `AGENTS.md` / `rules`？

Antigravity 的 `always_on` 规则本身会在压缩后保留，但存在三个限制：
1. 单文件 24 KB 截断上限，且所有全局/工作区规则共享 20,000 Token 预算，超限时会被降级成路径指针而非内联全文。
2. 静态 Markdown 文件无法按环境变量单次覆盖（如 `AGY_SYSTEM_PROMPT="..." agy`），无法使用 `{{model}}`、`{{git_branch}}` 等动态变量，也无法控制是否对子 Agent 生效。
3. 在超长对话刚完成 `/compact` 后，将关键指令以 `systemMessage` 注入在 `CHECKPOINT` 之后能利用近因位置（recency）保持最高遵循度。

如果你希望同时结合 Antigravity 原生 `always_on` 规则，本插件也内置了 `sync-rule` 命令与 `hybrid` / `rule-only` 策略可一键切换。

## 安装

前置条件：已安装 `agy`（Antigravity CLI）和 Node.js 18+（零第三方依赖，无需 `npm install`）。

### 1. 直接从 GitHub 安装插件

```bash
agy plugin install https://github.com/dann2333/agy-system-prompt
```

验证插件已安装并启用：

```bash
agy plugin list
```

> 也可以从本地目录安装：`agy plugin install /path/to/agy-system-prompt`，或将目录直接放到项目 `.agents/plugins/agy-system-prompt/` 仅对当前仓库生效。

### 2. （可选）安装配套管理 CLI 到 `PATH`

```bash
node ~/.gemini/config/plugins/agy-system-prompt/scripts/cli.mjs install-cli
```

这会在 `~/.local/bin/agy-system-prompt` 创建软链，之后可直接在终端运行 `agy-system-prompt`。
在 `agy` 会话内也可以直接输入 `/system-prompt` 调用内置技能管理提示词。

## 快速上手

### 方式一：全局持久系统提示词

```bash
# 1. 初始化配置目录（~/.gemini/config/agy-system-prompt/）
agy-system-prompt init

# 2. 设置系统提示词（支持直接文本、--file 或 --stdin）
agy-system-prompt set "始终使用中文回复。修改代码后必须运行测试并给出验证结果，禁止编造未执行的输出。"

# 3. 预览最终渲染结果与 Token 估算
agy-system-prompt show

# 4. 离线模拟 SessionStart -> 正常轮次 -> /compact -> 自动压缩 -> /rewind 全流程
agy-system-prompt test-compact
```

### 方式二：项目级提示词（可随仓库提交共享）

```bash
agy-system-prompt init --workspace
# 生成 .agents/system-prompt.md
```

插件会像 Antigravity 原生规则一样，从当前目录向上查找至 `.git` / `.jj` 仓库根目录，按「根目录 → 子目录」顺序自动合并 `.agents/system-prompt.md` 与 `.agents/system-prompt.json`。

### 方式三：启动 `agy` 时通过环境变量临时指定

```bash
# 单次会话注入内联提示词（compact 后依然自动保持）
AGY_SYSTEM_PROMPT="你是一名严格的安全审计专家，只报告可验证的漏洞与行号。" agy

# 从指定文件注入
AGY_SYSTEM_PROMPT_FILE="./prompts/release-guard.md" agy

# 临时替换而非追加全局提示词
AGY_SYSTEM_PROMPT_MODE=replace AGY_SYSTEM_PROMPT="仅输出 JSON。" agy

# 临时切换到某个已保存的 Profile
AGY_SYSTEM_PROMPT_PROFILE=reviewer agy

# 单次会话禁用注入
AGY_SYSTEM_PROMPT_DISABLED=1 agy
```

### 方式四：命名 Profile 管理

```bash
agy-system-prompt profile create reviewer "审查 PR 时优先检查并发竞争、边界条件与向后兼容性。"
agy-system-prompt profile create architect --file ./prompts/architect.md
agy-system-prompt profile list
agy-system-prompt profile use reviewer
agy-system-prompt profile clear
```

## 注入策略（`strategy`）

通过 `agy-system-prompt config set strategy <value>` 或环境变量 `AGY_SYSTEM_PROMPT_STRATEGY` 切换：

| 策略 | 行为说明 | 适用场景 |
| :--- | :--- | :--- |
| `auto`（默认） | `SessionStart` 注入一次；正常轮次返回 `{}`；检测到 `/compact`、自动压缩、`/rewind`、漏掉 `SessionStart` 或文件变更时自动重新注入 | **推荐**：兼顾零 Token 浪费与压缩后绝对不丢 |
| `every-turn` | 除 `SessionStart` 与压缩后外，每轮用户输入前（`invocationNum == 0`）均注入一次 | 需要每轮强提醒的场景 |
| `hybrid` | 搭配 `agy-system-prompt sync-rule`：日常由 Antigravity 原生 `always_on` 规则常驻，仅在压缩后通过 Hook 再次强化 | 双重保险 |
| `rule-only` | Hook 保持静默，仅使用 `sync-rule` 生成的原生 `always_on` 规则文件 | 纯静态小提示词（< 24 KB） |

此外还支持在 `auto` 模式下开启周期加固，例如每 10 轮用户对话自动强化一次：

```bash
agy-system-prompt config set reinjectEveryNTurns 10
```

## 配置参考

全局配置文件位于 `~/.gemini/config/agy-system-prompt/config.json`（可通过 `AGY_SYSTEM_PROMPT_HOME` 重定向）：

```json
{
  "enabled": true,
  "strategy": "auto",
  "activeProfile": null,
  "prompt": "",
  "promptFiles": ["prompt.md"],
  "workspaceAutoDiscover": true,
  "includeSubagents": false,
  "reinjectOnChange": true,
  "reinjectEveryNTurns": 0,
  "renderTemplates": true,
  "wrapTag": "persistent_system_prompt",
  "postCompactNote": "Context compaction occurred. The following persistent system instructions remain strictly in effect.",
  "separator": "\n\n---\n\n",
  "debug": false
}
```

### 关键配置项

- `includeSubagents`（默认 `false`）：利用 Antigravity Hook 输入中的 `rootConversationId !== conversationId` 判断是否为子 Agent。设为 `true` 可同步注入到子 Agent。
- `reinjectOnChange`（默认 `true`）：会话运行期间编辑提示词文件或切换 Profile，下一轮自动热重载注入新内容。
- `wrapTag`（默认 `"persistent_system_prompt"`）：用 XML 标签包裹提示词并附带 `source` / `digest` / `trigger` 属性，便于模型识别边界和 `transcript.jsonl` 精确去重；设为 `""` 可输出纯文本（仍通过状态文件保持 compact 恢复）。
- `workspaceAutoDiscover`（默认 `true`）：自动发现工作区 `.agents/system-prompt.md` 与 `.agents/system-prompt.json`（可在项目配置中设置 `"mode": "append" | "prepend" | "replace"`）。
- `debug`（默认 `false`）：设为 `true` 或设置 `AGY_SYSTEM_PROMPT_DEBUG=1` 后，每次 Hook 决策会记录到 `~/.gemini/config/agy-system-prompt/debug.jsonl`。

### 动态模板变量

提示词文本中可使用以下占位符（未识别的 `{{...}}` 会原样保留，不会破坏 Mustache/Jinja 模板内容）：

| 变量 | 含义 |
| :--- | :--- |
| `{{cwd}}` | Agent 当前工作目录 |
| `{{workspace}}` | 主工作区绝对路径 |
| `{{workspace_name}}` | 主工作区目录名 |
| `{{model}}` | 当前模型标识（如 `gemini-3.6-flash-medium`） |
| `{{git_branch}}` | 当前 Git 分支（仅在提示词包含该变量时惰性查询） |
| `{{date}}` / `{{iso_date}}` | 当前 UTC 日期 / ISO 时间戳 |
| `{{conversation_id}}` | 当前会话 ID |
| `{{event}}` | 本次触发原因（`session_start` / `post_compact` / `rewind_recovery` / `prompt_updated` 等） |

## CLI 命令一览

```bash
agy-system-prompt init [--workspace] [--force]
agy-system-prompt set <text> | --file <path> | --stdin [--workspace]
agy-system-prompt append <text> [--workspace]
agy-system-prompt clear [--workspace]
agy-system-prompt edit [--workspace] [--profile <name>]
agy-system-prompt add-file <path> [--workspace]
agy-system-prompt remove-file <path> [--workspace]
agy-system-prompt show [--raw] [--json] [--cwd <dir>]
agy-system-prompt status [--json] [--cwd <dir>]
agy-system-prompt enable | disable
agy-system-prompt config get [key]
agy-system-prompt config set <key> <value>
agy-system-prompt profile list | create | use | clear | show | delete
agy-system-prompt sync-rule [--workspace] [--remove]
agy-system-prompt test-compact [--cwd <dir>] [--json]
agy-system-prompt install-cli [--bin-dir <dir>]
```

## 开发与测试

```bash
# 运行全部单元测试、集成测试与清单校验（Node 18+ 内置 test runner，零依赖）
npm test

# 运行离线 compact 生命周期模拟
npm run sim

# 使用 Antigravity CLI 严格校验插件规范（本机装有 agy 时）
agy plugin validate --strict .
```

## License

[MIT](./LICENSE)
