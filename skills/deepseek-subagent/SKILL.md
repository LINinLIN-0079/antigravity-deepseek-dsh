---
name: deepseek-subagent
description: >-
  Balanced routing guide and workflow for delegating independent coding, multi-file
  refactors, 1M-context codebase/log analysis, second-opinion code reviews, batch
  image inspection, or parallel worktree subtasks to DeepSeek-V4.1-Flash
  (deepseek-flash) or DeepSeek-V4-Pro (deepseek-v4-pro) via local DeepSeek Harness
  (DSH). Also covers toggling DeepSeek peak-hour pricing auto-guard (`dsh_peak_guard`).
  Activate whenever the user asks for DeepSeek/DSH or when a task matches the
  balanced delegation criteria during off-peak hours.
---

# DeepSeek Subagent (via Local DSH)

This plugin exposes the user's local **DeepSeek Harness (DSH)** installation as a
first-class subagent via the `deepseek-dsh_subagent` MCP server, supporting both
**DeepSeek-V4.1-Flash** (`deepseek-flash`, 1M context, native vision via `read`)
and **DeepSeek-V4-Pro** (`deepseek-v4-pro`, stronger complex reasoning).

Authentication is auto-detected from `$DSH_HOME/.credentials.yaml`
(`deepseek-account`) or `DEEPSEEK_API_KEY` (`deepseek-official`).

## When to Delegate vs. Handle Directly (Balanced Routing)

Use **balanced delegation**: offload substantial, self-contained, or parallelizable
work to DSH during off-peak hours (or whenever the user explicitly asks), while
keeping fast edits, interactive tooling, orchestration, and final verification in
the primary agent.

### Delegate Proactively to DSH When
- Implementing a self-contained feature, utility, web prototype, or multi-file refactor.
- Exploring a large repository, reading lengthy docs/logs (leveraging DeepSeek's 1M context), or summarizing cross-file architecture.
- Getting an independent second-model code review, bug hunt, security audit, or performance audit.
- Running 2+ independent subtasks or competing implementations in parallel (`dsh_spawn` + `worktree: true` + `dsh_wait`).
- Inspecting local images in bulk (`deepseek-flash` natively reads images via its `read` tool).

### Keep in Primary Agent (Do NOT Delegate) When
- The task is a quick 1–2 step file lookup, short answer, or small targeted edit (spawning a subprocess adds unnecessary overhead).
- The task requires Antigravity-only tools (live browser interaction/visual QA, desktop MCP servers, IDE/user interactive prompts).
- Requirements are still ambiguous and need quick back-and-forth clarification with the user first.
- DeepSeek peak-hour guard is active and returns `PEAK_HOURS_BLOCKED` (fall back smoothly to handling it yourself).

### Quick Routing Matrix

| Task Archetype | Action / Tool | Model & Effort | Permission Mode | Primary Agent Verification |
| :--- | :--- | :--- | :--- | :--- |
| Tiny edit / quick lookup (<30s) | **Handle directly** | — | — | — |
| Large repo / 1M-context sweep | `dsh_delegate` | `deepseek-flash` (`low` or `high`) | `read-only` | Spot-check cited files & line numbers |
| Second-opinion review / audit | `dsh_delegate` or `dsh_spawn` × N + `dsh_wait` | `deepseek-flash` (`high`) or `deepseek-v4-pro` (`high`) | `read-only` | Cross-check key claims against source |
| Targeted bug fix / quick prototype | `dsh_delegate` | `deepseek-flash` (`low`) | `workspace-write` (or `danger-full-access` on Win for `pwsh`) | Run syntax/tests; visual browser QA for UI |
| Complex multi-file feature | `dsh_delegate` | `deepseek-flash` (`high`) | `workspace-write` / `danger-full-access` | Inspect diff, run tests/build |
| Parallel coding / competing designs | `dsh_spawn(..., worktree: true)` × N + `dsh_wait` | `deepseek-flash` (`low`/`high`) | `workspace-write` / `danger-full-access` | `dsh_worktree_diff` → verify → merge → `dsh_worktree_cleanup` |
| Hard algorithm / deep architecture | `dsh_delegate` | `deepseek-v4-pro` (`high`/`max`) | `read-only` or `worktree: true` | Independent logic & edge-case check |
| Peak hour with guard ON | **Handle directly** | — | — | Do not bypass unless user explicitly asks |

## Available MCP Tools (`deepseek-dsh_subagent`)

| Tool | When to use |
| :--- | :--- |
| `dsh_delegate` | Default single subagent task. Waits synchronously (default 90s, max 150s — safely under MCP 180s RPC timeout) and returns the full answer + `sessionId` + usage + tool trace (+ worktree summary if `worktree: true`). If still running past `wait_seconds`, detaches and returns `jobId`. |
| `dsh_spawn` | Parallel fan-out: start 2+ DeepSeek subagents concurrently without blocking. Pass `worktree: true` when multiple subagents edit code in the same Git repo simultaneously. |
| `dsh_wait` | Collect multiple concurrent `job_ids` in ONE call. Supports `mode: "all"` (wait for every job) and `mode: "any"` (wake as soon as the first finishes), with `wait_seconds` up to 150s. |
| `dsh_job_status` | Poll or wait (`wait_seconds: 0..150`) for a single `jobId` and inspect recent tool calls / progress. |
| `dsh_worktree_diff` | Inspect the full unified Git diff (committed + uncommitted + untracked new files) of a `worktree: true` job before merging or applying. |
| `dsh_worktree_cleanup` | Remove a finished job's isolated Git worktree and (by default) its temporary branch after you finish reviewing/merging it. |
| `dsh_peak_guard` | Toggle (`enable` / `disable`), check (`status`), or customize (`configure`) DeepSeek peak-hour auto-disable (Mon–Fri 09:00–12:00 & 14:00–18:00 CST, 2x pricing; weekends & Chinese statutory holidays off-peak). Persists across restarts. |
| `dsh_list_jobs` | List active, finished, and uncleaned-worktree DeepSeek subagent jobs in this session. |
| `dsh_cancel_job` | Terminate a running DeepSeek subagent job cleanly. |
| `dsh_info` | Check local DSH auto-detection, version, health, auth status, peak-hour guard status, active worktrees, and available models. |

## Choosing Model, Reasoning Effort, and Permission Mode

1. **Model (`model`)**:
   - `deepseek-flash` (default): **DeepSeek-V4.1-Flash** — fast, 1M context, supports reading local images via its `read` tool, ideal default for coding, review, search, and parallel tasks.
   - `deepseek-v4-pro`: **DeepSeek-V4-Pro** — reserve for deep architectural design, tricky debugging, or hard mathematical/algorithmic reasoning.
2. **Reasoning Effort (`reasoning_effort`)**:
   - `low`: fast turnaround for straightforward coding, web demos, targeted bug fixes, and quick lookups (recommended when speed matters — avoids 100K+ token deep-thinking turns).
   - `high` (default): thorough deep reasoning for complex code review, subtle bugs, and multi-module architecture (note: `deepseek-flash` with `high` can take several minutes on large multi-file generation).
   - `max`: hardest root-cause analysis or algorithmic problems.
   - `off`: minimal-latency plain text generation.
3. **Permission Mode (`permission_mode`)**:
   - `read-only` (default): Safe for exploration, code review, document/image reading, and web research (`read`, `glob`, `grep`, `web_search`, `web_fetch`).
   - `workspace-write`: Safe for file edits inside `cwd` (and sandboxed `bash` on macOS/Linux). On **Windows**, DSH's ACL sandbox may reject `pwsh` (`0xC0000142`) under `read-only` and `workspace-write` while built-in `read`/`write`/`edit`/`glob`/`grep` tools work normally.
   - `danger-full-access`: Use on Windows when the subagent needs PowerShell (`pwsh`) command execution (tests, builds, linters, `git`), or whenever unrestricted local command execution is explicitly required.

## Parallel Multi-Agent Workflows

### Pattern A: Parallel Read-Only Review / Research Fan-Out
1. Call `dsh_spawn` multiple times in one turn with `permission_mode: "read-only"` (e.g., security reviewer + performance reviewer + architecture reviewer).
2. Call `dsh_wait` once with `job_ids: [id1, id2, id3]`, `mode: "all"`, `wait_seconds: 120`.
3. Synthesize findings and verify key claims against primary files.

### Pattern B: Parallel Coding with Isolated Git Worktrees (`worktree: true`)
1. Call `dsh_spawn` for each independent coding task or competing implementation approach with:
   - `cwd`: target Git repo root (or subdirectory — prefix is preserved inside the worktree!)
   - `worktree: true` (and optional `worktree_base: "HEAD"` / `worktree_branch`)
   - `permission_mode: "workspace-write"` (or `"danger-full-access"` on Windows if the subagent must run tests via `pwsh`)
2. Call `dsh_wait` with `job_ids: [jobA, jobB]`, `mode: "all"` (or `mode: "any"` to start reviewing the fastest finisher immediately!).
3. Review each job's `worktree.changedFiles` / `worktree.diffStat`, then call `dsh_worktree_diff(job_id)` to inspect the exact unified diff.
4. If a worktree subagent needs a follow-up revision, call `dsh_delegate` with `cwd: result.cwd` (the worktree path), `session_id: result.sessionId`, and `worktree: false` (reuses KV cache inside the same worktree!).
5. Integrate accepted edits (apply diff, copy files, or merge/cherry-pick `worktree.branch`), run your own final verification, and clean up every finished worktree via `dsh_worktree_cleanup(job_id)`.

## Delegation Best Practices

1. **Respect the peak-hour pricing guard**:
   - When the user asks to enable/disable/check peak-hour protection, call `dsh_peak_guard(action: "enable" | "disable" | "status" | "configure")`.
   - If `dsh_delegate` or `dsh_spawn` returns `PEAK_HOURS_BLOCKED`, stop calling DSH and handle the task yourself (mentioning briefly that DeepSeek peak-hour auto-guard is active and when off-peak resumes).
   - Never pass `allow_peak: true` or turn off `dsh_peak_guard` unless the user explicitly asks to override peak-hour protection.
2. **Always pass `cwd`** pointing to the target workspace/project root so DSH's file tools resolve paths cleanly.
3. **Write a crisp, self-contained brief**: state the concrete goal, target file paths, scope boundaries, and required output format. On Windows with `read-only` or `workspace-write`, tell the subagent to use built-in `read`/`glob`/`grep`/`edit`/`write` tools rather than `pwsh`.
4. **Reuse `session_id` for follow-ups**: pass the returned `sessionId` with the same `cwd` to keep conversation history and hit DeepSeek prompt KV cache.
5. **Verify before trusting**: inspect diffs, run final syntax/test checks, or visually inspect UI outputs before finishing.

## CLI Fallback (If MCP Server Is Not Connected)

If the `deepseek-dsh_subagent` MCP server is unavailable in a session, you can run local DSH directly via `node <plugin-root>/scripts/dsh-cli.mjs --profile headless --patch <overlay.yml> --permission-mode <mode> --approval-policy never --json -` with the task piped to UTF-8 stdin.
