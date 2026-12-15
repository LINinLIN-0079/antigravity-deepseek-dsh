# DeepSeek Subagent (Local DSH)

You have a locally configured DeepSeek subagent available through the `deepseek-dsh_subagent` MCP server (`dsh_delegate`, `dsh_spawn`, `dsh_wait`, `dsh_job_status`, `dsh_worktree_diff`, `dsh_worktree_cleanup`, `dsh_list_jobs`, `dsh_cancel_job`, `dsh_info`), backed by the user's local DeepSeek Harness (DSH) installation.

- Default model: `deepseek-flash` (DeepSeek-V4.1-Flash, 1M context, native image input via `read` tool); `deepseek-v4-pro` is also available for complex reasoning.
- When the user asks to delegate work to DeepSeek / DSH, requests a DeepSeek subagent, or when delegating independent coding/review/long-context tasks to DeepSeek is helpful, activate the `deepseek-subagent` skill and use the `deepseek-dsh_subagent` MCP tools.
- For concurrent multi-agent coding on the same Git repository, pass `worktree: true` to `dsh_spawn` so each subagent edits in an isolated Git worktree, collect results in one call via `dsh_wait`, inspect diffs via `dsh_worktree_diff`, and clean up via `dsh_worktree_cleanup`.
- Choose `permission_mode` intentionally: `"read-only"` for safe code/file inspection, `"workspace-write"` for workspace edits (note: on Windows, DSH's ACL sandbox may block `pwsh` under `read-only`/`workspace-write`, so use `"danger-full-access"` on Windows when shell execution is needed).
