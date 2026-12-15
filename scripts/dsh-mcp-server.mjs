#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server wrapping local
 * DeepSeek Harness (DSH) as a reusable subagent runner for Antigravity.
 *
 * v1.2.0: DeepSeek peak-hour pricing auto-guard with persistent toggle switch (`dsh_peak_guard`)
 * v1.1.0: Multi-agent concurrency upgrades:
 *   - `dsh_wait` (wait_all / wait_any across parallel subagent jobs)
 *   - Isolated Git worktrees (`worktree: true`) + `dsh_worktree_diff` + `dsh_worktree_cleanup`
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout.
 * Diagnostics: stderr only (never write non-protocol output to stdout).
 */

import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import {
  buildNotFoundHint,
  detectAuthSources,
  detectDshRuntime,
  detectWindowsPwsh,
  resolveDshHome,
} from './dsh-detect.mjs';

import {
  cleanupJobWorktree,
  createJobWorktree,
  getJobWorktreeDiff,
  inspectJobWorktree,
  resolveWorktreeBaseDir,
} from './dsh-worktree.mjs';

import {
  buildPeakBlockedPayload,
  evaluatePeakGuard,
  updatePeakGuardConfig,
} from './dsh-peak-guard.mjs';

const SERVER_NAME = 'deepseek-dsh';
const SERVER_VERSION = '1.2.0';
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const DEFAULT_MODEL = process.env.DSH_DEFAULT_MODEL || 'deepseek-flash';
const DEFAULT_REASONING_EFFORT = process.env.DSH_DEFAULT_REASONING_EFFORT || 'high';
const DEFAULT_PERMISSION_MODE = 'read-only';
const DEFAULT_APPROVAL_POLICY = 'never';
const DEFAULT_WAIT_SECONDS = 90;
const MAX_WAIT_SECONDS = 150;
const DEFAULT_MAX_DURATION_SECONDS = 1200;
const MAX_DURATION_SECONDS = 3600;
const MAX_RETAINED_JOBS = 100;
const MAX_RECENT_EVENTS = 60;
const MAX_PREVIEW_CHARS = 1200;
const DEFAULT_DIFF_MAX_CHARS = 32000;
const MAX_DIFF_CHARS = 120000;

const VALID_PROVIDERS = new Set(['deepseek-account', 'deepseek-official']);
const VALID_REASONING_EFFORTS = new Set(['off', 'low', 'high', 'max']);
const VALID_PERMISSION_MODES = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
const VALID_APPROVAL_POLICIES = new Set(['never', 'ask']);
const VALID_WAIT_MODES = new Set(['all', 'any']);

/** @type {Map<string, any>} */
const jobs = new Map();

function logErr(msg) {
  process.stderr.write(`[${SERVER_NAME}] ${msg}\n`);
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendJson({ jsonrpc: '2.0', id, error: err });
}

function truncateText(value, maxChars = MAX_PREVIEW_CHARS) {
  if (typeof value !== 'string') return '';
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}… [truncated ${value.length - maxChars} chars]`;
}

function previewJson(value, maxChars = 400) {
  try {
    return truncateText(JSON.stringify(value), maxChars);
  } catch {
    return truncateText(String(value), maxChars);
  }
}

function yamlStr(val) {
  return JSON.stringify(String(val));
}

function buildPatchYaml({
  provider,
  model,
  reasoningEffort,
  persona,
  pwshPath,
}) {
  const lines = [
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '- id: session-title-llm',
    '  disabled: true',
  ];

  if (process.platform === 'win32' && pwshPath && fs.existsSync(pwshPath)) {
    lines.push(
      '- id: pwsh-sandbox',
      '  name: "@deepseek-ai/dsh-pwsh-sandbox"',
      '  config:',
      `    pwshPath: ${yamlStr(pwshPath)}`
    );
  }

  if (provider === 'deepseek-account') {
    lines.push(
      '- id: llm-deepseek-account',
      '  name: "@deepseek-ai/dsh-llm-deepseek-account"',
      '  config:',
      `    reasoningEffort: ${yamlStr(reasoningEffort)}`
    );
  } else if (provider === 'deepseek-official') {
    lines.push(
      '- id: llm-deepseek',
      '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
      '  config:',
      `    reasoningEffort: ${yamlStr(reasoningEffort)}`
    );
  }

  if (typeof persona === 'string' && persona.trim().length > 0) {
    lines.push(
      '- id: system-prompt',
      '  config:',
      `    personaPrefix: ${yamlStr(persona.trim())}`
    );
  }

  lines.push(
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${yamlStr(provider)}`,
    `    model: ${yamlStr(model)}`
  );

  return `${lines.join('\n')}\n`;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup failures
  }
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      execFile(
        'taskkill',
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true },
        () => {}
      );
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

function pruneOldJobs() {
  if (jobs.size <= MAX_RETAINED_JOBS) return;
  const prunable = [...jobs.values()]
    .filter(
      (j) =>
        j.status !== 'running' &&
        (!j.worktree || j.worktree.cleanedUp)
    )
    .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
  while (jobs.size > MAX_RETAINED_JOBS && prunable.length > 0) {
    const oldest = prunable.shift();
    jobs.delete(oldest.jobId);
  }
}

function validateTaskOptions(args = {}) {
  if (typeof args.task !== 'string' || args.task.trim().length === 0) {
    throw new Error('`task` must be a non-empty string.');
  }
  const task = args.task;

  const cwd =
    typeof args.cwd === 'string' && args.cwd.trim().length > 0
      ? path.resolve(args.cwd.trim())
      : os.homedir();

  if (!fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  if (!fs.statSync(cwd).isDirectory()) {
    throw new Error(`Working directory is not a directory: ${cwd}`);
  }

  const dshHome = resolveDshHome();
  const auth = detectAuthSources(dshHome);

  const provider =
    typeof args.provider === 'string' && args.provider.trim()
      ? args.provider.trim()
      : process.env.DSH_DEFAULT_PROVIDER || auth.defaultProvider;
  if (!VALID_PROVIDERS.has(provider)) {
    throw new Error(
      `Invalid provider "${provider}". Allowed: ${[...VALID_PROVIDERS].join(', ')}`
    );
  }

  const model =
    typeof args.model === 'string' && args.model.trim()
      ? args.model.trim()
      : DEFAULT_MODEL;

  const reasoningEffort =
    typeof args.reasoning_effort === 'string' && args.reasoning_effort.trim()
      ? args.reasoning_effort.trim()
      : DEFAULT_REASONING_EFFORT;
  if (!VALID_REASONING_EFFORTS.has(reasoningEffort)) {
    throw new Error(
      `Invalid reasoning_effort "${reasoningEffort}". Allowed: ${[...VALID_REASONING_EFFORTS].join(', ')}`
    );
  }

  const permissionMode =
    typeof args.permission_mode === 'string' && args.permission_mode.trim()
      ? args.permission_mode.trim()
      : DEFAULT_PERMISSION_MODE;
  if (!VALID_PERMISSION_MODES.has(permissionMode)) {
    throw new Error(
      `Invalid permission_mode "${permissionMode}". Allowed: ${[...VALID_PERMISSION_MODES].join(', ')}`
    );
  }

  const approvalPolicy =
    typeof args.approval_policy === 'string' && args.approval_policy.trim()
      ? args.approval_policy.trim()
      : DEFAULT_APPROVAL_POLICY;
  if (!VALID_APPROVAL_POLICIES.has(approvalPolicy)) {
    throw new Error(
      `Invalid approval_policy "${approvalPolicy}". Allowed: ${[...VALID_APPROVAL_POLICIES].join(', ')}`
    );
  }

  const sessionId =
    typeof args.session_id === 'string' && args.session_id.length > 0
      ? args.session_id
      : undefined;

  const worktree = Boolean(args.worktree);
  const worktreeBase =
    typeof args.worktree_base === 'string' && args.worktree_base.trim()
      ? args.worktree_base.trim()
      : 'HEAD';
  const worktreeBranch =
    typeof args.worktree_branch === 'string' && args.worktree_branch.trim()
      ? args.worktree_branch.trim()
      : undefined;

  if (worktree && sessionId) {
    throw new Error(
      'Cannot combine `worktree: true` with `session_id`. To send a follow-up to an existing worktree session, pass its `cwd` (worktree path) and `session_id` with `worktree: false`.'
    );
  }

  const addDirs = [];
  if (Array.isArray(args.add_dirs)) {
    for (const dir of args.add_dirs) {
      if (typeof dir !== 'string' || dir.trim().length === 0) {
        throw new Error('Every item in `add_dirs` must be a non-empty path.');
      }
      addDirs.push(path.resolve(dir.trim()));
    }
  }

  const persona =
    typeof args.persona === 'string' && args.persona.trim().length > 0
      ? args.persona.trim()
      : undefined;

  let maxDurationSeconds = DEFAULT_MAX_DURATION_SECONDS;
  if (args.max_duration_seconds !== undefined) {
    const n = Number(args.max_duration_seconds);
    if (!Number.isFinite(n) || n < 10 || n > MAX_DURATION_SECONDS) {
      throw new Error(
        `max_duration_seconds must be between 10 and ${MAX_DURATION_SECONDS}.`
      );
    }
    maxDurationSeconds = Math.floor(n);
  }

  return {
    task,
    cwd,
    dshHome,
    provider,
    model,
    reasoningEffort,
    permissionMode,
    approvalPolicy,
    sessionId,
    worktree,
    worktreeBase,
    worktreeBranch,
    addDirs,
    persona,
    maxDurationSeconds,
  };
}

function parseWaitSeconds(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > MAX_WAIT_SECONDS) {
    throw new Error(`wait_seconds must be between 0 and ${MAX_WAIT_SECONDS}.`);
  }
  return n;
}

function startDshJob(opts) {
  const runtime = detectDshRuntime();
  if (!runtime) {
    throw new Error(buildNotFoundHint());
  }

  pruneOldJobs();

  const jobId = `dsh-${randomBytes(4).toString('hex')}`;

  let worktreeMeta = null;
  let effectiveCwd = opts.cwd;
  if (opts.worktree) {
    worktreeMeta = createJobWorktree({
      cwd: opts.cwd,
      jobId,
      baseRef: opts.worktreeBase,
      branchName: opts.worktreeBranch,
    });
    effectiveCwd = worktreeMeta.effectiveCwd;
  }

  const patchPath = path.join(os.tmpdir(), `dsh-subagent-${jobId}.yml`);
  try {
    const pwshPath = detectWindowsPwsh();
    const patchYaml = buildPatchYaml({
      provider: opts.provider,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      persona: opts.persona,
      pwshPath,
    });
    fs.writeFileSync(patchPath, patchYaml, 'utf8');
  } catch (err) {
    if (worktreeMeta) {
      try {
        cleanupJobWorktree(worktreeMeta, { deleteBranch: true, force: true });
      } catch {
        // ignore rollback failure
      }
    }
    throw err;
  }

  const dshArgs = [
    ...runtime.baseArgs,
    '--profile',
    'headless',
    '--patch',
    patchPath,
    '--permission-mode',
    opts.permissionMode,
    '--approval-policy',
    opts.approvalPolicy,
  ];
  if (opts.sessionId) {
    dshArgs.push('--session-id', opts.sessionId);
  }
  for (const dir of opts.addDirs) {
    dshArgs.push('--add-dir', dir);
  }
  dshArgs.push('--json', '-');

  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const job = {
    jobId,
    status: 'running',
    sessionId: opts.sessionId || null,
    cwd: effectiveCwd,
    originalCwd: opts.cwd,
    worktree: worktreeMeta,
    provider: opts.provider,
    model: opts.model,
    reasoningEffort: opts.reasoningEffort,
    permissionMode: opts.permissionMode,
    approvalPolicy: opts.approvalPolicy,
    taskPreview: truncateText(opts.task, 240),
    startedAt: Date.now(),
    endedAt: null,
    turn: 0,
    step: 0,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    },
    toolCalls: [],
    toolCallMap: new Map(),
    recentEvents: [],
    latestThinking: '',
    partialText: '',
    finalText: null,
    finalReason: null,
    error: null,
    exitCode: null,
    stderrLines: [],
    patchPath,
    child: null,
    timeoutHandle: null,
    donePromise,
  };

  let child;
  try {
    child = spawn(runtime.command, dshArgs, {
      cwd: effectiveCwd,
      env: {
        ...process.env,
        ...runtime.env,
        DSH_HOME: opts.dshHome,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: runtime.shell,
    });
  } catch (err) {
    safeUnlink(patchPath);
    if (worktreeMeta) {
      try {
        cleanupJobWorktree(worktreeMeta, { deleteBranch: true, force: true });
      } catch {
        // ignore rollback failure
      }
    }
    throw err;
  }

  job.child = child;
  jobs.set(jobId, job);

  const pushEvent = (ev) => {
    job.recentEvents.push(ev);
    if (job.recentEvents.length > MAX_RECENT_EVENTS) {
      job.recentEvents.shift();
    }
  };

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        pushEvent({ type: 'raw_stdout', text: truncateText(line, 400) });
        continue;
      }

      if (ev.type === 'session') {
        if (ev.sessionId) job.sessionId = ev.sessionId;
        pushEvent({ type: 'session', sessionId: ev.sessionId, cwd: ev.cwd });
      } else if (ev.type === 'status') {
        if (typeof ev.turn === 'number') job.turn = ev.turn;
        if (typeof ev.step === 'number') job.step = ev.step;
        if (ev.usage && typeof ev.usage === 'object') {
          job.usage.inputTokens += Number(ev.usage.inputTokens || 0);
          job.usage.outputTokens += Number(ev.usage.outputTokens || 0);
          job.usage.cacheReadTokens += Number(ev.usage.cacheReadTokens || 0);
          job.usage.cacheWriteTokens += Number(ev.usage.cacheWriteTokens || 0);
          job.usage.totalTokens += Number(ev.usage.totalTokens || 0);
        }
        pushEvent({
          type: 'status',
          phase: ev.phase,
          turn: ev.turn,
          step: ev.step,
          reason: ev.reason,
        });
      } else if (ev.type === 'thinking') {
        if (typeof ev.text === 'string' && ev.text.length > 0) {
          job.latestThinking = truncateText(ev.text, MAX_PREVIEW_CHARS);
          pushEvent({
            type: 'thinking',
            text: truncateText(ev.text, 300),
          });
        }
      } else if (ev.type === 'text') {
        if (typeof ev.text === 'string' && ev.text.length > 0) {
          job.partialText = ev.text;
          pushEvent({
            type: 'text',
            text: truncateText(ev.text, 400),
          });
        }
      } else if (ev.type === 'tool_call') {
        const entry = {
          callId: ev.callId,
          tool: ev.tool,
          inputPreview: previewJson(ev.input, 300),
          status: 'running',
          error: null,
        };
        job.toolCalls.push(entry);
        if (ev.callId) job.toolCallMap.set(ev.callId, entry);
        pushEvent({
          type: 'tool_call',
          tool: ev.tool,
          callId: ev.callId,
          inputPreview: entry.inputPreview,
        });
      } else if (ev.type === 'tool_result') {
        const entry = ev.callId ? job.toolCallMap.get(ev.callId) : null;
        if (entry) {
          entry.status = ev.status || 'completed';
          if (ev.error) entry.error = ev.error;
        }
        pushEvent({
          type: 'tool_result',
          callId: ev.callId,
          status: ev.status,
          error: ev.error || undefined,
          resultPreview:
            typeof ev.result === 'string'
              ? truncateText(ev.result, 300)
              : undefined,
        });
      } else if (ev.type === 'final') {
        if (ev.sessionId) job.sessionId = ev.sessionId;
        job.finalText = typeof ev.text === 'string' ? ev.text : '';
        job.finalReason = ev.reason ?? null;
        pushEvent({
          type: 'final',
          sessionId: ev.sessionId,
          reason: ev.reason ?? null,
        });
      } else if (ev.type === 'error') {
        const msg = ev.message || ev.code || JSON.stringify(ev);
        job.error = msg;
        pushEvent({ type: 'error', message: truncateText(String(msg), 600) });
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      job.stderrLines.push(truncateText(trimmed, 500));
      if (job.stderrLines.length > 40) job.stderrLines.shift();
    }
  });

  const finalize = (exitCode, spawnErr) => {
    if (job.endedAt !== null) return;
    job.endedAt = Date.now();
    job.exitCode = exitCode;
    if (job.timeoutHandle) {
      clearTimeout(job.timeoutHandle);
      job.timeoutHandle = null;
    }
    safeUnlink(job.patchPath);

    if (spawnErr) {
      job.status = 'failed';
      job.error = `Failed to spawn DSH: ${spawnErr.message}`;
    } else if (job.status === 'cancelled' || job.status === 'timed_out') {
      // preserve explicit terminal status
    } else if (
      exitCode === 0 &&
      job.finalReason &&
      job.finalReason.kind === 'completed'
    ) {
      job.status = 'completed';
    } else {
      job.status = 'failed';
      if (!job.error) {
        const reasonStr = job.finalReason
          ? JSON.stringify(job.finalReason)
          : `exit code ${exitCode}`;
        const tailStderr = job.stderrLines.slice(-3).join(' | ');
        job.error = tailStderr
          ? `DSH failed (${reasonStr}): ${tailStderr}`
          : `DSH failed (${reasonStr})`;
      }
    }
    resolveDone(job);
  };

  child.on('error', (err) => finalize(null, err));
  child.on('close', (code) => finalize(code, null));

  job.timeoutHandle = setTimeout(() => {
    if (job.status === 'running') {
      job.status = 'timed_out';
      job.error = `Timed out after ${opts.maxDurationSeconds}s.`;
      killProcessTree(child);
    }
  }, opts.maxDurationSeconds * 1000);

  // Send prompt verbatim over UTF-8 stdin and close stdin.
  child.stdin.on('error', () => {
    // ignore EPIPE if child exited early
  });
  child.stdin.end(opts.task, 'utf8');

  return job;
}

async function waitForJob(job, waitSeconds) {
  if (job.status !== 'running' || waitSeconds <= 0) {
    return job;
  }
  let timer;
  try {
    await Promise.race([
      job.donePromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitSeconds * 1000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return job;
}

async function waitForMultipleJobs(jobList, { mode = 'all', waitSeconds = DEFAULT_WAIT_SECONDS }) {
  const running = jobList.filter((j) => j.status === 'running');
  if (running.length === 0 || waitSeconds <= 0) {
    return;
  }
  if (mode === 'any' && running.length < jobList.length) {
    // At least one requested job is already finished.
    return;
  }

  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(resolve, waitSeconds * 1000);
  });

  try {
    if (mode === 'any') {
      await Promise.race([
        ...running.map((j) => j.donePromise),
        timeoutPromise,
      ]);
    } else {
      await Promise.race([
        Promise.all(running.map((j) => j.donePromise)),
        timeoutPromise,
      ]);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function serializeJob(job, { includeEvents = false, includeThinking = false } = {}) {
  const now = job.endedAt ?? Date.now();
  const res = {
    jobId: job.jobId,
    status: job.status,
    sessionId: job.sessionId,
    model: job.model,
    provider: job.provider,
    reasoningEffort: job.reasoningEffort,
    permissionMode: job.permissionMode,
    cwd: job.cwd,
    durationMs: now - job.startedAt,
    turn: job.turn,
    step: job.step,
    usage: job.usage,
    toolCallsCount: job.toolCalls.length,
    toolCalls: job.toolCalls.slice(-20).map((t) => ({
      tool: t.tool,
      status: t.status,
      inputPreview: t.inputPreview,
      ...(t.error ? { error: t.error } : {}),
    })),
  };

  if (job.worktree) {
    res.worktree = inspectJobWorktree(job.worktree);
  }

  if (job.status === 'completed') {
    res.answer = job.finalText ?? job.partialText ?? '';
    res.reason = job.finalReason;
  } else if (job.status === 'running') {
    res.partialText = truncateText(job.partialText, 2000);
    res.note =
      'Subagent is still running in the background. Call `dsh_job_status` or `dsh_wait` with this `jobId` (and optional `wait_seconds`) to wait for completion, or `dsh_cancel_job` to stop it.';
  } else {
    res.error = job.error;
    res.exitCode = job.exitCode;
    res.reason = job.finalReason;
    if (job.finalText || job.partialText) {
      res.partialAnswer = job.finalText || job.partialText;
    }
    if (job.stderrLines.length > 0) {
      res.stderrTail = job.stderrLines.slice(-10);
    }
  }

  if (includeThinking && job.latestThinking) {
    res.latestThinking = job.latestThinking;
  }
  if (includeEvents) {
    res.recentEvents = job.recentEvents;
    if (job.stderrLines.length > 0 && !res.stderrTail) {
      res.stderrTail = job.stderrLines.slice(-10);
    }
  }
  return res;
}

const WORKTREE_SCHEMA_PROPS = {
  worktree: {
    type: 'boolean',
    default: false,
    description:
      'If true, creates an isolated Git worktree and branch (outside the repo) from `cwd` so multiple subagents can edit code concurrently without conflicts. Review diffs via `dsh_worktree_diff` and clean up via `dsh_worktree_cleanup`.',
  },
  worktree_base: {
    type: 'string',
    default: 'HEAD',
    description:
      'Optional Git commit/branch/tag to base the isolated worktree on (default "HEAD"). Only used when `worktree: true`.',
  },
  worktree_branch: {
    type: 'string',
    description:
      'Optional custom Git branch name for the worktree (defaults to `dsh-wt/<jobId>`). Only used when `worktree: true`.',
  },
};

const TOOLS = [
  {
    name: 'dsh_delegate',
    description:
      'Delegate a task to a DeepSeek subagent powered by local DeepSeek Harness (DSH). Defaults to `deepseek-flash` (DeepSeek-V4.1-Flash, 1M context, native vision via `read` tool) and auto-detects local `deepseek-account` login or `DEEPSEEK_API_KEY`. Waits up to `wait_seconds` (default 90s, max 150s — safely under MCP 180s RPC timeout) for completion; if still running, keeps it alive in the background and returns a `jobId` for `dsh_job_status` / `dsh_wait`. Set `worktree: true` to isolate code edits in a dedicated Git worktree. Supports multi-turn resume via `session_id` (with KV cache reuse). Note on Windows: `read-only` supports `read`/`glob`/`grep`/`web_search`/`web_fetch`; `workspace-write` adds `write`/`edit`; use `danger-full-access` on Windows when PowerShell (`pwsh`) command execution is required.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description:
            'Complete, self-contained task brief for the DeepSeek subagent (goal, relevant paths, constraints, expected output format).',
        },
        cwd: {
          type: 'string',
          description:
            'Absolute working directory for the subagent. Always pass the project/workspace root when operating on files.',
        },
        model: {
          type: 'string',
          default: DEFAULT_MODEL,
          description:
            'DeepSeek model ID. Recommended: "deepseek-flash" (DeepSeek-V4.1-Flash, default, fast, 1M ctx, vision) or "deepseek-v4-pro" (DeepSeek-V4-Pro, stronger reasoning/complex coding).',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['off', 'low', 'high', 'max'],
          default: DEFAULT_REASONING_EFFORT,
          description:
            'Reasoning effort level. Use "low" for fast turnaround, "high" (default) for deep review/architecture, "max" for hardest problems.',
        },
        permission_mode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          default: DEFAULT_PERMISSION_MODE,
          description:
            'Permission preset. Default "read-only" (safe research/code review). Use "workspace-write" for file edits (and bash on macOS/Linux), or "danger-full-access" on Windows when PowerShell (`pwsh`) execution is required.',
        },
        approval_policy: {
          type: 'string',
          enum: ['never', 'ask'],
          default: DEFAULT_APPROVAL_POLICY,
          description:
            'Approval policy for unattended execution. Keep "never" (default) because headless subagents have no interactive prompt.',
        },
        session_id: {
          type: 'string',
          description:
            'Optional DSH session ID (from a previous `dsh_delegate` or `dsh_spawn` result) to continue the same conversation in the same `cwd` with KV cache reuse.',
        },
        ...WORKTREE_SCHEMA_PROPS,
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional additional physical absolute directories writable under `workspace-write` (e.g. a shared `.git` dir).',
        },
        persona: {
          type: 'string',
          description:
            'Optional custom persona/role system prompt prefix for the subagent (e.g. "You are a security code reviewer subagent.").',
        },
        provider: {
          type: 'string',
          enum: ['deepseek-account', 'deepseek-official'],
          description:
            'Optional DSH LLM provider route. Auto-detects `deepseek-account` (local DSH login) or `deepseek-official` (`DEEPSEEK_API_KEY`) when omitted.',
        },
        allow_peak: {
          type: 'boolean',
          default: false,
          description:
            'One-time bypass of DeepSeek peak-hour auto-guard for this call only. Default false — NEVER set true unless the user explicitly asks to override peak-hour protection.',
        },
        wait_seconds: {
          type: 'number',
          default: DEFAULT_WAIT_SECONDS,
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description:
            'Maximum seconds to wait synchronously before returning a running `jobId`. Default 90 (max 150, safely under MCP 180s RPC timeout).',
        },
        max_duration_seconds: {
          type: 'number',
          default: DEFAULT_MAX_DURATION_SECONDS,
          minimum: 10,
          maximum: MAX_DURATION_SECONDS,
          description:
            'Hard timeout in seconds before terminating the subagent process. Default 1200.',
        },
        include_thinking: {
          type: 'boolean',
          default: false,
          description: 'Include latest reasoning snippet in the response.',
        },
        include_events: {
          type: 'boolean',
          default: false,
          description: 'Include recent structured NDJSON event trace.',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'dsh_spawn',
    description:
      'Launch a DeepSeek subagent asynchronously in the background and immediately return its `jobId` (and worktree path/branch when `worktree: true`). Ideal for parallel fan-out: call `dsh_spawn` multiple times, then collect results in one shot via `dsh_wait`.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Complete task brief for the DeepSeek subagent.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory for the subagent.',
        },
        model: {
          type: 'string',
          default: DEFAULT_MODEL,
          description: 'DeepSeek model ID ("deepseek-flash" or "deepseek-v4-pro").',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['off', 'low', 'high', 'max'],
          default: DEFAULT_REASONING_EFFORT,
        },
        permission_mode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          default: DEFAULT_PERMISSION_MODE,
        },
        approval_policy: {
          type: 'string',
          enum: ['never', 'ask'],
          default: DEFAULT_APPROVAL_POLICY,
        },
        session_id: {
          type: 'string',
          description: 'Optional existing DSH session ID to resume.',
        },
        ...WORKTREE_SCHEMA_PROPS,
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
        },
        persona: {
          type: 'string',
        },
        provider: {
          type: 'string',
          enum: ['deepseek-account', 'deepseek-official'],
        },
        allow_peak: {
          type: 'boolean',
          default: false,
          description:
            'One-time bypass of DeepSeek peak-hour auto-guard for this call only. Default false — NEVER set true unless the user explicitly asks to override peak-hour protection.',
        },
        max_duration_seconds: {
          type: 'number',
          default: DEFAULT_MAX_DURATION_SECONDS,
          minimum: 10,
          maximum: MAX_DURATION_SECONDS,
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'dsh_wait',
    description:
      'Wait for multiple parallel DeepSeek subagent jobs in a single call. Use `mode: "all"` (default) to wait until every listed job finishes, or `mode: "any"` to return as soon as at least one finishes (or when `wait_seconds` elapses). Automatically includes worktree change summaries for `worktree: true` jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        job_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 20,
          description: 'Array of `jobId`s returned by `dsh_spawn` or `dsh_delegate`.',
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          default: 'all',
          description:
            '"all" waits until all listed jobs reach a terminal state; "any" returns as soon as any listed job reaches a terminal state.',
        },
        wait_seconds: {
          type: 'number',
          default: DEFAULT_WAIT_SECONDS,
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description:
            'Max seconds to wait before returning current snapshots (default 90, max 150).',
        },
        include_thinking: {
          type: 'boolean',
          default: false,
        },
        include_events: {
          type: 'boolean',
          default: false,
        },
      },
      required: ['job_ids'],
    },
  },
  {
    name: 'dsh_job_status',
    description:
      'Inspect or wait for a single DeepSeek subagent job started by `dsh_spawn` or a long-running `dsh_delegate`. Pass `wait_seconds` (e.g. 60 or 120, max 150) to block until the job finishes or the wait window elapses.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The `jobId` returned by `dsh_spawn` or `dsh_delegate`.',
        },
        wait_seconds: {
          type: 'number',
          default: 0,
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description:
            'Optional seconds to wait for job completion before returning current status. Default 0 (immediate poll).',
        },
        include_thinking: {
          type: 'boolean',
          default: false,
        },
        include_events: {
          type: 'boolean',
          default: false,
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'dsh_worktree_diff',
    description:
      'Inspect the unified Git diff (committed + uncommitted tracked edits + untracked new files) produced by a DeepSeek subagent running in an isolated `worktree: true` job, for review before merging or applying.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The `jobId` of a `worktree: true` subagent job.',
        },
        max_chars: {
          type: 'number',
          default: DEFAULT_DIFF_MAX_CHARS,
          minimum: 1000,
          maximum: MAX_DIFF_CHARS,
          description: 'Maximum characters of unified diff text to return (default 32000, max 120000).',
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'dsh_worktree_cleanup',
    description:
      'Remove a finished subagent job\'s isolated Git worktree directory and optionally delete its temporary branch. Refuses if the job is still running (cancel it first).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The `jobId` of a finished `worktree: true` subagent job.',
        },
        delete_branch: {
          type: 'boolean',
          default: true,
          description: 'Also delete the temporary Git branch created for this worktree (default true). Set false if you want to keep the branch for merging later.',
        },
        force: {
          type: 'boolean',
          default: true,
          description: 'Force removal even when the worktree contains uncommitted or untracked changes (default true).',
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'dsh_list_jobs',
    description:
      'List DeepSeek subagent jobs launched during this MCP server session (active, recently finished, and any uncleaned worktrees).',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['all', 'running', 'completed', 'failed', 'cancelled', 'timed_out'],
          default: 'all',
        },
      },
    },
  },
  {
    name: 'dsh_cancel_job',
    description: 'Cancel and terminate a running DeepSeek subagent job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The `jobId` of the running subagent job to cancel.',
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'dsh_peak_guard',
    description:
      'Toggle or inspect the DeepSeek peak-hour pricing auto-guard switch. When enabled, `dsh_delegate` and `dsh_spawn` automatically pause during DeepSeek weekday peak hours (09:00–12:00 & 14:00–18:00 CST / 01:00–04:00 & 06:00–10:00 UTC, 2x off-peak pricing; weekends & Chinese statutory public holidays are always off-peak). Switch state persists across restarts in `${PLUGIN_DATA}/settings.json`.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'enable', 'disable', 'configure'],
          default: 'status',
          description:
            '"status" checks switch state and current peak/off-peak period; "enable" turns peak-hour auto-disable ON; "disable" turns it OFF; "configure" customizes windows or holiday dates.',
        },
        windows_cst: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional custom peak windows in 24h Beijing Time (CST, UTC+8), e.g. ["09:00-12:00", "14:00-18:00"].',
        },
        weekends_off_peak: {
          type: 'boolean',
          description:
            'Treat Saturday & Sunday (CST) as off-peak all day (default true, matching DeepSeek official pricing).',
        },
        include_builtin_holidays: {
          type: 'boolean',
          description:
            'Include built-in 2026–2027 Chinese statutory public holidays as off-peak all day (default true).',
        },
        extra_holidays: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional extra off-peak holiday dates in YYYY-MM-DD (CST), e.g. ["2028-01-01"].',
        },
        reset: {
          type: 'boolean',
          default: false,
          description:
            'Restore official DeepSeek default peak windows and holiday settings (keeps switch on/off state unless action is enable/disable).',
        },
      },
    },
  },
  {
    name: 'dsh_info',
    description:
      'Check local DeepSeek Harness (DSH) installation health, auto-detected runtime path, version, authentication status, peak-hour pricing guard status, shell configuration, active worktrees, and available DeepSeek models.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function handleToolCall(name, args = {}) {
  try {
    if (name === 'dsh_delegate') {
      if (!args.allow_peak) {
        const peakStatus = evaluatePeakGuard();
        if (peakStatus.blockedNow) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(buildPeakBlockedPayload(peakStatus), null, 2),
              },
            ],
            isError: true,
          };
        }
      }
      const opts = validateTaskOptions(args);
      const waitSeconds = parseWaitSeconds(
        args.wait_seconds,
        DEFAULT_WAIT_SECONDS
      );
      const job = startDshJob(opts);
      await waitForJob(job, waitSeconds);
      const payload = serializeJob(job, {
        includeEvents: Boolean(args.include_events),
        includeThinking: Boolean(args.include_thinking),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError:
          job.status === 'failed' ||
          job.status === 'timed_out' ||
          job.status === 'cancelled',
      };
    }

    if (name === 'dsh_spawn') {
      if (!args.allow_peak) {
        const peakStatus = evaluatePeakGuard();
        if (peakStatus.blockedNow) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(buildPeakBlockedPayload(peakStatus), null, 2),
              },
            ],
            isError: true,
          };
        }
      }
      const opts = validateTaskOptions(args);
      const job = startDshJob(opts);
      const payload = {
        jobId: job.jobId,
        status: job.status,
        model: job.model,
        provider: job.provider,
        reasoningEffort: job.reasoningEffort,
        permissionMode: job.permissionMode,
        cwd: job.cwd,
        ...(job.worktree
          ? {
              worktree: {
                enabled: true,
                path: job.worktree.worktreeRoot,
                effectiveCwd: job.worktree.effectiveCwd,
                branch: job.worktree.branch,
                repoRoot: job.worktree.repoRoot,
                baseRef: job.worktree.baseRef,
                baseCommit: job.worktree.baseCommit,
                parentRepoHadUncommittedChanges:
                  job.worktree.parentRepoHadUncommittedChanges,
              },
            }
          : {}),
        note: 'DeepSeek subagent launched in background. Collect results with `dsh_wait` (for multiple jobs) or `dsh_job_status`.',
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    }

    if (name === 'dsh_wait') {
      if (!Array.isArray(args.job_ids) || args.job_ids.length === 0) {
        throw new Error('`job_ids` must be a non-empty array of job IDs.');
      }
      if (args.job_ids.length > 20) {
        throw new Error('`job_ids` supports at most 20 jobs per call.');
      }
      const mode =
        typeof args.mode === 'string' && args.mode.trim()
          ? args.mode.trim()
          : 'all';
      if (!VALID_WAIT_MODES.has(mode)) {
        throw new Error(`Invalid mode "${mode}". Allowed: all, any`);
      }
      const waitSeconds = parseWaitSeconds(
        args.wait_seconds,
        DEFAULT_WAIT_SECONDS
      );

      const seen = new Set();
      const matchedJobs = [];
      const unknownJobIds = [];
      for (const rawId of args.job_ids) {
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const job = jobs.get(id);
        if (job) matchedJobs.push(job);
        else unknownJobIds.push(id);
      }

      if (matchedJobs.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { error: 'None of the provided job_ids exist.', unknownJobIds },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      await waitForMultipleJobs(matchedJobs, { mode, waitSeconds });

      const summary = {
        total: matchedJobs.length,
        running: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        timedOut: 0,
      };
      for (const j of matchedJobs) {
        if (j.status === 'running') summary.running += 1;
        else if (j.status === 'completed') summary.completed += 1;
        else if (j.status === 'failed') summary.failed += 1;
        else if (j.status === 'cancelled') summary.cancelled += 1;
        else if (j.status === 'timed_out') summary.timedOut += 1;
      }

      const allDone = summary.running === 0;
      const satisfied =
        mode === 'all' ? allDone : summary.running < matchedJobs.length;

      const payload = {
        mode,
        satisfied,
        allDone,
        summary,
        jobs: matchedJobs.map((j) =>
          serializeJob(j, {
            includeEvents: Boolean(args.include_events),
            includeThinking: Boolean(args.include_thinking),
          })
        ),
        ...(unknownJobIds.length > 0 ? { unknownJobIds } : {}),
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    }

    if (name === 'dsh_job_status') {
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
      const job = jobs.get(jobId);
      if (!job) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `Unknown job_id: ${jobId}` }),
            },
          ],
          isError: true,
        };
      }
      const waitSeconds = parseWaitSeconds(args.wait_seconds, 0);
      await waitForJob(job, waitSeconds);
      const payload = serializeJob(job, {
        includeEvents: Boolean(args.include_events),
        includeThinking: Boolean(args.include_thinking),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError:
          job.status === 'failed' ||
          job.status === 'timed_out' ||
          job.status === 'cancelled',
      };
    }

    if (name === 'dsh_worktree_diff') {
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
      const job = jobs.get(jobId);
      if (!job) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `Unknown job_id: ${jobId}` }),
            },
          ],
          isError: true,
        };
      }
      if (!job.worktree) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Job ${jobId} was not started with \`worktree: true\`.`,
              }),
            },
          ],
          isError: true,
        };
      }
      let maxChars = DEFAULT_DIFF_MAX_CHARS;
      if (args.max_chars !== undefined) {
        const n = Number(args.max_chars);
        if (!Number.isFinite(n) || n < 1000 || n > MAX_DIFF_CHARS) {
          throw new Error(
            `max_chars must be between 1000 and ${MAX_DIFF_CHARS}.`
          );
        }
        maxChars = Math.floor(n);
      }
      const diffPayload = getJobWorktreeDiff(job.worktree, { maxChars });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { jobId, jobStatus: job.status, ...diffPayload },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'dsh_worktree_cleanup') {
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
      const job = jobs.get(jobId);
      if (!job) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `Unknown job_id: ${jobId}` }),
            },
          ],
          isError: true,
        };
      }
      if (!job.worktree) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Job ${jobId} does not have an isolated worktree.`,
              }),
            },
          ],
          isError: true,
        };
      }
      if (job.status === 'running') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Job ${jobId} is still running. Call \`dsh_cancel_job\` before cleaning up its worktree.`,
              }),
            },
          ],
          isError: true,
        };
      }
      const deleteBranch =
        args.delete_branch === undefined ? true : Boolean(args.delete_branch);
      const force = args.force === undefined ? true : Boolean(args.force);
      const cleaned = cleanupJobWorktree(job.worktree, { deleteBranch, force });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ jobId, ...cleaned }, null, 2),
          },
        ],
      };
    }

    if (name === 'dsh_list_jobs') {
      const filter = typeof args.status === 'string' ? args.status : 'all';
      const list = [...jobs.values()]
        .filter((j) => filter === 'all' || j.status === filter)
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((j) => ({
          jobId: j.jobId,
          status: j.status,
          sessionId: j.sessionId,
          model: j.model,
          permissionMode: j.permissionMode,
          cwd: j.cwd,
          durationMs: (j.endedAt ?? Date.now()) - j.startedAt,
          toolCallsCount: j.toolCalls.length,
          ...(j.worktree
            ? {
                worktree: {
                  path: j.worktree.worktreeRoot,
                  branch: j.worktree.branch,
                  cleanedUp: j.worktree.cleanedUp,
                },
              }
            : {}),
          taskPreview: j.taskPreview,
        }));
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: list.length, jobs: list }, null, 2),
          },
        ],
      };
    }

    if (name === 'dsh_cancel_job') {
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
      const job = jobs.get(jobId);
      if (!job) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: `Unknown job_id: ${jobId}` }),
            },
          ],
          isError: true,
        };
      }
      if (job.status !== 'running') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  jobId,
                  status: job.status,
                  message: `Job is already in terminal state "${job.status}".`,
                },
                null,
                2
              ),
            },
          ],
        };
      }
      job.status = 'cancelled';
      job.error = 'Cancelled by parent agent.';
      killProcessTree(job.child);
      await waitForJob(job, 5);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                jobId,
                status: job.status,
                sessionId: job.sessionId,
                ...(job.worktree
                  ? {
                      worktree: {
                        path: job.worktree.worktreeRoot,
                        branch: job.worktree.branch,
                        cleanedUp: job.worktree.cleanedUp,
                        note: 'Worktree preserved for inspection; call `dsh_worktree_cleanup` when no longer needed.',
                      },
                    }
                  : {}),
                message: 'Subagent job cancelled.',
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'dsh_peak_guard') {
      const action =
        typeof args.action === 'string' && args.action.trim()
          ? args.action.trim().toLowerCase()
          : 'status';
      if (!['status', 'enable', 'disable', 'configure'].includes(action)) {
        throw new Error(
          `Invalid action "${action}". Allowed: status, enable, disable, configure`
        );
      }

      if (action !== 'status') {
        const patch = {};
        if (action === 'enable') patch.enabled = true;
        if (action === 'disable') patch.enabled = false;
        if (args.reset === true) patch.reset = true;
        if (args.windows_cst !== undefined) patch.windowsCst = args.windows_cst;
        if (args.weekends_off_peak !== undefined) {
          patch.weekendsOffPeak = Boolean(args.weekends_off_peak);
        }
        if (args.include_builtin_holidays !== undefined) {
          patch.includeBuiltinHolidays = Boolean(args.include_builtin_holidays);
        }
        if (args.extra_holidays !== undefined) {
          patch.extraHolidays = args.extra_holidays;
        }
        updatePeakGuardConfig(patch);
      }

      const status = evaluatePeakGuard();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ action, ...status }, null, 2),
          },
        ],
      };
    }

    if (name === 'dsh_info') {
      const dshHome = resolveDshHome();
      const runtime = detectDshRuntime({ refresh: true });
      const auth = detectAuthSources(dshHome);
      const pwshPath = detectWindowsPwsh();
      const peakGuard = evaluatePeakGuard();
      const allJobs = [...jobs.values()];
      const activeWorktrees = allJobs.filter(
        (j) => j.worktree && !j.worktree.cleanedUp
      ).length;

      const info = {
        server: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
          platform: process.platform,
          nodeVersion: process.version,
        },
        dsh: runtime
          ? {
              healthy: Boolean(runtime.version),
              mode: runtime.mode,
              source: runtime.source,
              command: runtime.command,
              version: runtime.version,
              dshHome,
            }
          : {
              healthy: false,
              dshHome,
              error: buildNotFoundHint(),
            },
        auth,
        peakGuard,
        worktree: {
          baseDir: resolveWorktreeBaseDir(),
          activeWorktrees,
        },
        shell:
          process.platform === 'win32'
            ? {
                pwshPath,
                pwshExists: Boolean(pwshPath),
                windowsSandboxNote:
                  'On Windows, DSH ACL sandbox may block pwsh under read-only/workspace-write (0xC0000142). Use danger-full-access when shell commands are needed; built-in read/write/edit/glob/grep/web tools work in read-only and workspace-write.',
              }
            : {
                defaultShell: 'bash',
              },
        models: [
          {
            id: 'deepseek-flash',
            name: 'DeepSeek-V4.1-Flash',
            default: DEFAULT_MODEL === 'deepseek-flash',
            contextWindow: 1048576,
            modalities: ['text', 'image'],
            reasoningEfforts: ['off', 'low', 'high', 'max'],
            notes: 'Fast agentic coding, 1M context, native vision via read tool.',
          },
          {
            id: 'deepseek-v4-pro',
            name: 'DeepSeek-V4-Pro',
            default: DEFAULT_MODEL === 'deepseek-v4-pro',
            contextWindow: 1048576,
            modalities: ['text'],
            reasoningEfforts: ['off', 'low', 'high', 'max'],
            notes: 'Stronger agentic coding, knowledge, and difficult reasoning.',
          },
        ],
        activeJobs: allJobs.filter((j) => j.status === 'running').length,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
        isError: !info.dsh.healthy,
      };
    }

    return {
      content: [
        { type: 'text', text: JSON.stringify({ error: `Unknown tool: ${name}` }) },
      ],
      isError: true,
    };
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        },
      ],
      isError: true,
    };
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    sendError(null, -32600, 'Invalid JSON-RPC request');
    return;
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    const requestedVersion =
      params && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
    sendResult(id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
    });
    return;
  }

  if (
    method === 'notifications/initialized' ||
    method === 'notifications/cancelled'
  ) {
    return;
  }

  if (method === 'ping') {
    if (!isNotification) sendResult(id, {});
    return;
  }

  if (method === 'tools/list') {
    if (!isNotification) sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    if (isNotification) return;
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    if (typeof toolName !== 'string') {
      sendError(id, -32602, 'Invalid params: missing tool name');
      return;
    }
    const result = await handleToolCall(toolName, toolArgs);
    sendResult(id, result);
    return;
  }

  if (!isNotification) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

function cleanupAll() {
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      job.status = 'cancelled';
      killProcessTree(job.child);
    }
    // Keep finished worktrees intact so the user/parent never loses subagent edits on server exit.
    safeUnlink(job.patchPath);
  }
}

process.on('SIGINT', () => {
  cleanupAll();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupAll();
  process.exit(0);
});
process.on('exit', cleanupAll);

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleMessage(parsed).catch((err) => {
    logErr(`Unhandled error: ${err?.stack || err}`);
    if (parsed && parsed.id !== undefined && parsed.id !== null) {
      sendError(parsed.id, -32603, err?.message || 'Internal error');
    }
  });
});

rl.on('close', () => {
  cleanupAll();
  process.exit(0);
});
