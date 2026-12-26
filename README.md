# agy-system-prompt

[English Documentation](./README.en.md)

一个零依赖、跨平台的 **Google Antigravity CLI (`agy`) 插件**（同时兼容 Antigravity App 与 IDE）：

- **固定读取 `~/.gemini/` 下的注入文件，全文原样注入**：默认直接读取 **`~/.gemini/system-prompt.md`**（无需任何配置文件，也可通过配置指定 `~/.gemini/` 下的其他文件名，例如 `~/.gemini/inject.md`），将文件内容 **100% 原样全文注入**（不截断、无 24 KB 规则上限、不添加包裹标签、不改写 `{{...}}` 等字面内容）。
- **会话开始前注入**：通过 Antigravity 原生 `SessionStart` 生命周期 Hook，在首次模型调用之前将整个文件内容以 `systemMessage` 注入会话轨迹。
- **`/compact` 与自动压缩后持久保持，不被压掉**：Antigravity 原生 `SessionStart` 在每个会话只触发一次，`/compact` 或自动压缩写入 `CHECKPOINT` 后早期 `systemMessage` 会被摘要覆盖。本插件通过 `PreInvocation` Hook 监听 `transcript.jsonl` 中的 `CHECKPOINT`、`initialNumSteps` 变化与 `/compact` 指令：**普通轮次零重复注入（返回 `{}`，不浪费 Token），一旦发生手动 `/compact`、轮次中自动压缩、`/rewind` 回退或文件内容修改，立即在下次模型调用前将整个文件原样重新注入**。

## 工作原理

```text
新会话启动
  │
  ▼
SessionStart Hook ──▶ 固定读取 ~/.gemini/system-prompt.md（全文原样，不截断、不改写）
  │                   ──▶ 返回 injectSteps: [{ systemMessage }]（首次调用前注入）
  ▼
后续对话与工具循环（PreInvocation）
  │
  ├─ 无新 CHECKPOINT / 无回退 / 文件内容未变 ──▶ 返回 {}（零重复、零额外 Token）
  │
  ├─ 检测到 transcript.jsonl 新增 CHECKPOINT（手动 /compact 或自动压缩）
  ├─ 或检测到 /compact 指令
  ├─ 或检测到 /rewind 步骤回退 / 日志截断
  └─ 或检测到注入文件在磁盘上被编辑（SHA-256 变化）
        │
        ▼
      立即重新将 ~/.gemini/system-prompt.md 全文原样注入，确保压缩后继续生效
```

## 安装

前置条件：已安装 `agy`（Antigravity CLI）与 Node.js 18+（零第三方依赖，无需 `npm install`）。

### 1. 从 GitHub 直接安装插件

```bash
agy plugin install https://github.com/dann2333/agy-system-prompt
agy plugin list
```

### 2. 创建并写入注入文件 `~/.gemini/system-prompt.md`

安装后**无需任何额外配置**，直接编辑 `~/.gemini/system-prompt.md` 即可生效：

```bash
cat > ~/.gemini/system-prompt.md <<'EOF'
你的完整系统提示词内容写在这里。
整个文件会在每次 agy 会话开始前全文原样注入，并在 /compact 或自动压缩后自动重新完整注入。
EOF
```

### 3. （可选）安装配套管理 CLI 到 `PATH`

```bash
node ~/.gemini/config/plugins/agy-system-prompt/scripts/cli.mjs install-cli
```

之后可直接使用 `agy-system-prompt` 命令（或在 `agy` 会话内输入 `/system-prompt`）：

```bash
# 查看当前固定文件路径、大小、摘要与全文预览
agy-system-prompt show

# 修改固定注入文件为 ~/.gemini/ 下的其他文件名（如 ~/.gemini/inject.md）
agy-system-prompt use inject.md

# 通过命令行直接写入或用 $EDITOR 编辑
agy-system-prompt set --file ./my-system-prompt.md
agy-system-prompt edit

# 离线模拟 SessionStart -> 正常轮次 -> /compact -> 自动压缩 -> /rewind 全流程
agy-system-prompt test-compact
```

## 可选配置

默认零配置即可工作（固定读取 `~/.gemini/system-prompt.md`）。如需修改文件名或细节选项，可创建 `~/.gemini/agy-system-prompt.json`（或使用 `agy-system-prompt config set`）：

```json
{
  "enabled": true,
  "file": "system-prompt.md",
  "includeSubagents": false,
  "reinjectOnChange": true,
  "reinjectEveryNTurns": 0,
  "debug": false
}
```

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否启用注入 |
| `file` | `"system-prompt.md"` | 固定注入文件名（相对路径默认解析在 `~/.gemini/` 下，例如 `"inject.md"` 即 `~/.gemini/inject.md`；也支持 `~/` 或绝对路径） |
| `includeSubagents` | `false` | 是否对子 Agent（`rootConversationId !== conversationId`）同样注入 |
| `reinjectOnChange` | `true` | 会话中途修改了注入文件时，下一轮是否自动重新注入最新版全文 |
| `reinjectEveryNTurns` | `0` | 可选：每 N 轮用户对话额外强化注入一次（`0` 为关闭） |
| `debug` | `false` | 设为 `true` 时将每次 Hook 决策记录到 `~/.gemini/agy-system-prompt.debug.jsonl` |

### 环境变量（单次会话覆盖）

| 环境变量 | 说明 |
| :--- | :--- |
| `AGY_SYSTEM_PROMPT_FILE` | 临时覆盖本次会话读取的注入文件（相对路径同样解析在 `~/.gemini/` 下） |
| `AGY_SYSTEM_PROMPT_DISABLED` | 设为 `1` / `true` 时在本次会话跳过注入 |
| `AGY_SYSTEM_PROMPT_INCLUDE_SUBAGENTS` | 设为 `1` / `true` 时同时注入子 Agent |
| `AGY_SYSTEM_PROMPT_DEBUG` | 设为 `1` / `true` 开启调试日志 |
| `AGY_GEMINI_DIR` | 自定义 `.gemini` 目录路径（默认 `~/.gemini`） |

## CLI 命令一览

```bash
agy-system-prompt init [--file <name-or-path>] [--force]
agy-system-prompt path
agy-system-prompt use <name-or-path>
agy-system-prompt set <text> | --file <src-path> | --stdin
agy-system-prompt edit
agy-system-prompt show [--raw] [--json]
agy-system-prompt status [--json]
agy-system-prompt enable | disable
agy-system-prompt config get [key]
agy-system-prompt config set <key> <value>
agy-system-prompt test-compact [--json]
agy-system-prompt install-cli [--bin-dir <dir>]
```

## 开发与测试

```bash
# 运行全部单元测试、集成测试与插件清单校验（零依赖）
npm test

# 运行离线 compact 持久化模拟
npm run sim

# 使用 Antigravity CLI 严格校验插件规范
agy plugin validate --strict .
```

## License

[MIT](./LICENSE)
