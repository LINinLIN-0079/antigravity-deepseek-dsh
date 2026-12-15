---
name: deepseek-subagent
description: >-
  Delegate coding, research, code review, 1M-context analysis, or parallel subtasks
  to DeepSeek-V4.1-Flash (deepseek-flash) or DeepSeek-V4-Pro (deepseek-v4-pro)
  running through a locally configured DeepSeek Harness (DSH) installation. Use
  whenever the user asks to use DeepSeek / DSH as a subagent, wants a second
  model's review, or benefits from offloading heavy or parallel agentic work to
  DeepSeek.
---

# DeepSeek Subagent (via Local DSH)

This plugin exposes the user's local **DeepSeek Harness (DSH)** installation as a
first-class subagent via the `deepseek-dsh_subagent` MCP server, supporting both
**DeepSeek-V4.1-Flash** (`deepseek-flash`, 1M context, native vision via `read`)
and **DeepSeek-V4-Pro** (`deepseek-v4-pro`, stronger complex reasoning).

Authentication is auto-detected from `$DSH_HOME/.credentials.yaml`
(`deepseek-account`) or `DEEPSEEK_API_KEY` (`deepseek-official`).

## Available MCP Tools (`deepseek-dsh_subagent`)

| Tool | When to use |
| :--- | :--- |
| `dsh_delegate` | Default single subagent task. Waits synchronously (default 90s, max 150s — safely under MCP 180s RPC timeout) and returns the full answer + `sessionId` + usage + tool trace. If still running past `wait_seconds`, detaches and returns `jobId`. |
| `dsh_spawn` | Parallel fan-out: start 2+ DeepSeek subagents concurrently without blocking, then collect results with `dsh_job_status`. |
| `dsh_job_status` | Poll or wait (`wait_seconds: 60..120`, max `150`) for a background `jobId` and inspect recent tool calls / progress. |
| `dsh_list_jobs` | List active and recent DeepSeek subagent jobs in this session. |
| `dsh_cancel_job` | Terminate a running DeepSeek subagent job cleanly. |
| `dsh_info` | Check local DSH auto-detection, version, health, auth status, and available models. |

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

## Delegation Best Practices

1. **Always pass `cwd`** pointing to the target workspace/project root so DSH's file tools resolve paths cleanly.
2. **Write a crisp, self-contained brief**:
   - State the concrete goal, target file paths, scope boundaries (what NOT to touch), and required output format (e.g. changed files, exact commands run, findings with line numbers).
   - On Windows with `read-only` or `workspace-write`, tell the subagent to use built-in `read`/`glob`/`grep`/`edit`/`write` tools rather than `pwsh`.
3. **Reuse `session_id` for follow-ups**:
   - Pass the returned `sessionId` (with the same `cwd`) when sending revision instructions or follow-up questions to the same DeepSeek subagent — DSH reuses prompt KV cache automatically.
4. **Parallel Fan-Out Pattern**:
   - Call `dsh_spawn` for each independent subtask (e.g. security review vs performance review, or independent modules).
   - Then call `dsh_job_status` with `wait_seconds: 90` to gather each completed result, and synthesize or verify the outputs before reporting to the user.
5. **Verify before trusting**:
   - Inspect diffs, run final verification checks, or visually inspect UI outputs before finishing.

## CLI Fallback (If MCP Server Is Not Connected)

If the `deepseek-dsh_subagent` MCP server is unavailable in a session, you can run local DSH directly via `node <plugin-root>/scripts/dsh-cli.mjs --profile headless --patch <overlay.yml> --permission-mode <mode> --approval-policy never --json -` with the task piped to UTF-8 stdin.
