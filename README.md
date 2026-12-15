<p align="center">
  <img src="assets/logo.svg" alt="DeepSeek Harness Subagent for Antigravity" width="128" height="128" />
</p>

<h1 align="center">antigravity-deepseek-dsh</h1>

<p align="center">
  <strong>Use your local DeepSeek Harness (DSH) as a first-class multi-agent subagent inside Google Antigravity.</strong><br/>
  将本机已配置的 <strong>DeepSeek Harness (DSH)</strong> 接入 Google Antigravity，把 DeepSeek-V4.1-Flash / DeepSeek-V4-Pro 作为支持并发与 Git Worktree 隔离的原生子 Agent 编排调用。
</p>

---

## Features / 核心特性

- **Zero external dependencies / 零外部依赖**：Pure Node.js (`>= 20`) MCP stdio server — clone and run with no `npm install`.
- **Cross-platform auto-detection / 跨平台自动探测**：Automatically discovers local DSH on **Windows, macOS, and Linux** — whether installed via global CLI (`npm i -g @deepseek-ai/dsh`) or **DeepSeek Harness Desktop** (including custom install drives via Windows Registry).
- **Reuses your existing DSH login / 原生复用本机登录态**：Works seamlessly with `~/.dsh/.credentials.yaml` (`deepseek-account`) or `DEEPSEEK_API_KEY` (`deepseek-official`) without mutating any of your existing `~/.dsh/profiles/*` configs.
- **First-class Multi-Agent Concurrency / 多 Agent 并发编排（v1.1.0）**：
  - `dsh_delegate` — synchronous/hybrid delegation (defaults to 90s wait, auto-detaches into background job on long tasks so it never hits MCP 180s RPC timeouts).
  - `dsh_spawn` + **`dsh_wait` (`mode: "all" | "any"`)** — launch N DeepSeek subagents in parallel and collect all (or the first completed) in a single MCP call.
  - **Isolated Git Worktrees (`worktree: true`)** + **`dsh_worktree_diff`** + **`dsh_worktree_cleanup`** — spin up a dedicated Git worktree & branch per coding subagent outside your checkout so multiple subagents can edit the same repository simultaneously with zero file conflicts, inspect full unified diffs, and clean up cleanly.
  - `dsh_job_status` / `dsh_list_jobs` / `dsh_cancel_job` / `dsh_info` — inspect progress, active worktrees, health, auth status, and models.
- **DeepSeek Peak-Hour Pricing Auto-Guard (`dsh_peak_guard`, v1.2.0) / 峰时自动关闭开关**：
  - Automatically pauses `dsh_delegate` / `dsh_spawn` during DeepSeek's official **2× peak pricing windows** (Mon–Fri **09:00–12:00** & **14:00–18:00 CST** / **01:00–04:00** & **06:00–10:00 UTC**; weekends & official Chinese statutory public holidays 2026–2027 remain off-peak all day).
  - Persistent on/off toggle switch via chat (`dsh_peak_guard`), CLI (`node scripts/dsh-peak-guard.mjs enable|disable|status`), or env (`DSH_PEAK_GUARD=true`), plus optional one-time `allow_peak: true` override and custom windows/holidays.
- **Multi-turn session resume & KV cache reuse / 多轮续聊与 KV Cache 复用**：Pass `session_id` back to continue a subagent conversation (including inside an existing worktree) with cached prompt prefix.
- **Models / 支持模型**：
  - `deepseek-flash` (default) — **DeepSeek-V4.1-Flash** (1M context, native image reading via `read` tool)
  - `deepseek-v4-pro` — **DeepSeek-V4-Pro** (1M context, stronger complex reasoning & coding)

## Prerequisites / 前置要求

1. **Node.js `>= 20`** available as `node` on your `PATH`.
2. **DeepSeek Harness (DSH)** installed locally via either:
   - **DeepSeek Harness Desktop** (signed into your DeepSeek account), or
   - **DSH CLI**: `npm install -g @deepseek-ai/dsh` (signed in or with `DEEPSEEK_API_KEY` set).
3. *(Optional)* **Git** on `PATH` if using `worktree: true` concurrent coding isolation.

## Installation / 安装方式

### Option 1: Antigravity CLI

```bash
agy plugin install https://github.com/LINinLIN-0079/antigravity-deepseek-dsh
```

### Option 2: Manual Global Install (Antigravity App / IDE / CLI)

Clone into your global Antigravity plugins folder (`~/.gemini/config/plugins/`):

```bash
# macOS / Linux
git clone https://github.com/LINinLIN-0079/antigravity-deepseek-dsh.git ~/.gemini/config/plugins/deepseek-dsh

# Windows (PowerShell)
git clone https://github.com/LINinLIN-0079/antigravity-deepseek-dsh.git "$env:USERPROFILE\.gemini\config\plugins\deepseek-dsh"
```

Start a new Antigravity conversation (or refresh plugins/MCP servers) — the plugin activates automatically.

## Included Components / 插件结构

| Component | Path | Role |
| :--- | :--- | :--- |
| Manifest | `plugin.json` | Antigravity plugin metadata & starter prompts |
| Logo | `assets/logo.svg` | Minimalist Gemini × DeepSeek vector emblem |
| MCP Server | `mcp_config.json` + `scripts/dsh-mcp-server.mjs` | Exposes 10 tools under `deepseek-dsh_subagent` (`dsh_delegate`, `dsh_spawn`, `dsh_wait`, `dsh_job_status`, `dsh_worktree_diff`, `dsh_worktree_cleanup`, `dsh_peak_guard`, `dsh_list_jobs`, `dsh_cancel_job`, `dsh_info`) |
| Peak-Hour Guard | `scripts/dsh-peak-guard.mjs` | DeepSeek peak/off-peak pricing scheduler (CST + 2026–2027 CN holidays) and persistent switch |
| Worktree Manager | `scripts/dsh-worktree.mjs` | Isolated Git worktree creation, unified diff extraction, and cleanup |
| Auto-Detector | `scripts/dsh-detect.mjs` | Cross-platform DSH runtime, auth & shell discovery |
| CLI Helper | `scripts/dsh-cli.mjs` | Portable CLI wrapper (`node scripts/dsh-cli.mjs --version`) |
| Skill | `skills/deepseek-subagent/SKILL.md` | Balanced routing matrix (when to delegate vs. handle directly), parallel fan-out & worktree workflows |
| Rule | `rules/AGENTS.md` | Lean always-on balanced proactive routing triggers & peak-hour guardrails |

## Parallel Worktree Workflow / 并发编码工作流示例

```text
Parent Agent (Antigravity)
  ├── dsh_spawn(cwd: repo, worktree: true, task: "Implement approach A")  -> jobA (branch dsh-wt/jobA)
  └── dsh_spawn(cwd: repo, worktree: true, task: "Implement approach B")  -> jobB (branch dsh-wt/jobB)
        │
        ▼
  dsh_wait(job_ids: [jobA, jobB], mode: "all")   // waits for both in 1 MCP call
        │
        ▼
  dsh_worktree_diff(jobA) & dsh_worktree_diff(jobB)  // review exact unified diffs
        │
        ▼
  Merge/apply winning branch -> dsh_worktree_cleanup(jobA) & dsh_worktree_cleanup(jobB)
```

## Optional Environment Overrides / 可选环境变量

Auto-detection works out of the box for standard installations. If your DSH lives in a non-standard location, you may set:

| Variable | Purpose |
| :--- | :--- |
| `DSH_CMD` | Explicit path to a `dsh` CLI executable |
| `DSH_EXE` | Explicit path to the DeepSeek Harness Desktop Electron executable |
| `DSH_BIN` | Explicit path to `lib/bin.js` inside `app.asar` (auto-derived from `DSH_EXE` when omitted) |
| `DSH_HOME` | Custom DSH config directory (defaults to `~/.dsh`) |
| `DSH_WORKTREE_DIR` | Custom base directory for isolated Git worktrees (defaults to `${PLUGIN_DATA}/worktrees` or `os.tmpdir()/dsh-worktrees`) |
| `DSH_PEAK_GUARD` | Default switch state for peak-hour auto-disable (`true` / `false`, defaults to `false`; overridden once toggled via `dsh_peak_guard`) |
| `DSH_PEAK_WINDOWS` | Optional comma-separated custom peak windows in CST (defaults to `09:00-12:00,14:00-18:00`) |
| `DSH_PEAK_HOLIDAYS` | Optional comma-separated extra off-peak holiday dates (`YYYY-MM-DD`, CST) |
| `DSH_SETTINGS_FILE` | Custom path for persisted plugin settings JSON (defaults to `${PLUGIN_DATA}/settings.json`) |
| `DSH_DEFAULT_MODEL` | Default model ID (defaults to `deepseek-flash`) |
| `DSH_DEFAULT_PROVIDER` | Force `deepseek-account` or `deepseek-official` (auto-detected when omitted) |
| `DSH_DEFAULT_REASONING_EFFORT` | Default effort: `off` \| `low` \| `high` \| `max` (defaults to `high`) |
| `DSH_PWSH_PATH` | (Windows) Explicit PowerShell 7 `pwsh.exe` path |

## Platform Notes / 平台说明

- **Non-invasive overlays**: Each subagent invocation writes a short-lived temporary `--patch` YAML overlay in `os.tmpdir()` and deletes it immediately on exit, leaving your `~/.dsh/profiles/*` untouched.
- **Safe worktree preservation**: Finished worktrees are never auto-deleted on server exit so you never lose unreviewed subagent edits; remove them explicitly with `dsh_worktree_cleanup`.
- **Windows permission modes**: On Windows, DSH's ACL sandbox may fail when spawning `pwsh.exe` (`0xC0000142`) under `read-only` or `workspace-write`, while built-in `read`/`write`/`edit`/`glob`/`grep`/`web_search`/`web_fetch` tools work normally. Pass `permission_mode: "danger-full-access"` when a Windows subagent needs to run PowerShell commands (builds, tests, `git`).
- **Reasoning effort tips**: `deepseek-flash` with `reasoning_effort: "high"` thinks deeply and is great for complex reviews or architecture; use `reasoning_effort: "low"` for fast, snappy iterations and targeted fixes.

## License

[MIT](LICENSE)
