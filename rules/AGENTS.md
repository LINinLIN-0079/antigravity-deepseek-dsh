# DeepSeek Subagent (Local DSH)

You have a locally configured DeepSeek subagent through the `deepseek-dsh_subagent` MCP server (`dsh_delegate`, `dsh_spawn`, `dsh_wait`, `dsh_job_status`, `dsh_worktree_diff`, `dsh_worktree_cleanup`, `dsh_peak_guard`, `dsh_list_jobs`, `dsh_cancel_job`, `dsh_info`), backed by local DeepSeek Harness (DSH).

- **Balanced proactive routing**: Activate the `deepseek-subagent` skill and proactively delegate to DSH (when off-peak or whenever explicitly requested) for:
  1. Independent module/feature implementation or multi-file refactoring;
  2. Large-codebase / 1M-context exploration, log sweeps, or cross-file analysis;
  3. Independent second-opinion code review, security audit, or performance review;
  4. Parallelizable subtasks or competing designs (`dsh_spawn` + `worktree: true` + `dsh_wait`);
  5. Batch local image inspection (`deepseek-flash` native vision via `read`).
- **Keep in primary agent** (do not delegate): quick 1–2 step lookups/edits, interactive browser/UI/MCP workflows, open-ended clarification, and final verification (tests, diffs, visual QA).
- **Models**: Default `deepseek-flash` (DeepSeek-V4.1-Flash, 1M ctx, vision; use `low` effort for fast iterations/fixes, `high` for deep work); use `deepseek-v4-pro` for hardest reasoning/architecture.
- **Peak-hour pricing guard**: Respect `PEAK_HOURS_BLOCKED` (DeepSeek weekday peak 09:00–12:00 / 14:00–18:00 CST, 2x pricing) by falling back to the primary agent automatically. Never pass `allow_peak: true` or disable `dsh_peak_guard` unless the user explicitly asks.
- **Permissions**: Use `"read-only"` for inspection/review, `"workspace-write"` for file edits, and `"danger-full-access"` on Windows when PowerShell (`pwsh`) execution is needed (ACL sandbox may block `pwsh` under stricter presets).
