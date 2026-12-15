/**
 * Cross-platform Git worktree isolation helpers for concurrent DSH subagents.
 *
 * Each worktree lives outside the target repository (under PLUGIN_DATA or os.tmpdir)
 * so parallel coding subagents never overwrite each other or pollute the parent checkout.
 *
 * Zero external dependencies — Node.js built-ins + `git` CLI only.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function runGit(args, cwd, { allowFailure = false, timeout = 15000 } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.toString('utf8'), stderr: '' };
  } catch (err) {
    const stdout = err?.stdout ? err.stdout.toString('utf8') : '';
    const stderr = err?.stderr ? err.stderr.toString('utf8') : err?.message || String(err);
    if (allowFailure) {
      return { ok: false, stdout, stderr };
    }
    throw new Error(`git ${args.join(' ')} failed: ${stderr.trim() || stdout.trim()}`);
  }
}

export function resolveWorktreeBaseDir() {
  if (process.env.DSH_WORKTREE_DIR && process.env.DSH_WORKTREE_DIR.trim()) {
    return path.resolve(process.env.DSH_WORKTREE_DIR.trim());
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return path.join(path.resolve(process.env.PLUGIN_DATA.trim()), 'worktrees');
  }
  return path.join(os.tmpdir(), 'dsh-worktrees');
}

function sanitizeBranchName(name) {
  return name.replace(/[^a-zA-Z0-9._/-]/g, '-').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
}

/**
 * Create an isolated Git worktree and branch for a subagent job.
 */
export function createJobWorktree({
  cwd,
  jobId,
  baseRef = 'HEAD',
  branchName,
  baseDir = resolveWorktreeBaseDir(),
}) {
  const topRes = runGit(['rev-parse', '--show-toplevel'], cwd, { allowFailure: true });
  if (!topRes.ok) {
    throw new Error(
      `worktree: true requires \`cwd\` to be inside a Git repository (${cwd}). ${topRes.stderr.trim()}`
    );
  }
  const repoRoot = path.resolve(topRes.stdout.trim());

  const prefixRes = runGit(['rev-parse', '--show-prefix'], cwd, { allowFailure: true });
  const relPrefix = prefixRes.ok ? prefixRes.stdout.trim().replace(/[\\/]+$/, '') : '';

  const commitRes = runGit(['rev-parse', '--verify', `${baseRef}^{commit}`], repoRoot, {
    allowFailure: true,
  });
  if (!commitRes.ok) {
    throw new Error(
      `Cannot resolve worktree base ref "${baseRef}" to a commit in ${repoRoot}. Make sure the repository has at least one commit.`
    );
  }
  const baseCommit = commitRes.stdout.trim();

  const dirtyRes = runGit(['status', '--porcelain'], repoRoot, { allowFailure: true });
  const parentRepoHadUncommittedChanges = dirtyRes.ok && dirtyRes.stdout.trim().length > 0;

  const branch = sanitizeBranchName(branchName || `dsh-wt/${jobId}`);
  if (!branch) {
    throw new Error('Invalid worktree branch name.');
  }

  fs.mkdirSync(baseDir, { recursive: true });
  const worktreeRoot = path.join(baseDir, jobId);
  if (fs.existsSync(worktreeRoot)) {
    throw new Error(`Worktree path already exists: ${worktreeRoot}`);
  }

  runGit(['worktree', 'add', '-b', branch, worktreeRoot, baseCommit], repoRoot);

  const effectiveCwd = relPrefix ? path.join(worktreeRoot, relPrefix) : worktreeRoot;
  const finalCwd = fs.existsSync(effectiveCwd) ? effectiveCwd : worktreeRoot;

  return {
    enabled: true,
    repoRoot,
    worktreeRoot,
    effectiveCwd: finalCwd,
    relPrefix,
    branch,
    baseRef,
    baseCommit,
    parentRepoHadUncommittedChanges,
    cleanedUp: false,
    createdAt: Date.now(),
  };
}

/**
 * Inspect compact change summary of a job worktree (committed + uncommitted + untracked).
 */
export function inspectJobWorktree(wt) {
  if (!wt || wt.cleanedUp || !fs.existsSync(wt.worktreeRoot)) {
    return {
      enabled: Boolean(wt?.enabled),
      path: wt?.worktreeRoot || null,
      branch: wt?.branch || null,
      repoRoot: wt?.repoRoot || null,
      baseRef: wt?.baseRef || null,
      baseCommit: wt?.baseCommit || null,
      cleanedUp: true,
      commitsAhead: 0,
      changedFiles: [],
      diffStat: '',
    };
  }

  const aheadRes = runGit(
    ['rev-list', '--count', `${wt.baseCommit}..HEAD`],
    wt.worktreeRoot,
    { allowFailure: true }
  );
  const commitsAhead = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;

  const statusRes = runGit(['status', '--porcelain'], wt.worktreeRoot, {
    allowFailure: true,
  });
  const statusLines = statusRes.ok
    ? statusRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean)
    : [];

  // Committed files relative to baseCommit
  const committedFilesRes = runGit(
    ['diff', '--name-status', wt.baseCommit, 'HEAD'],
    wt.worktreeRoot,
    { allowFailure: true }
  );
  const committedLines = committedFilesRes.ok
    ? committedFilesRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];

  // Combined diff stat against baseCommit (includes committed + staged + unstaged tracked changes)
  const statRes = runGit(['diff', '--stat', wt.baseCommit], wt.worktreeRoot, {
    allowFailure: true,
  });

  const changedFilesSet = new Set();
  for (const line of committedLines) changedFilesSet.add(`[committed] ${line}`);
  for (const line of statusLines) changedFilesSet.add(line);

  return {
    enabled: true,
    path: wt.worktreeRoot,
    effectiveCwd: wt.effectiveCwd,
    branch: wt.branch,
    repoRoot: wt.repoRoot,
    baseRef: wt.baseRef,
    baseCommit: wt.baseCommit,
    parentRepoHadUncommittedChanges: wt.parentRepoHadUncommittedChanges,
    cleanedUp: false,
    commitsAhead,
    changedFiles: [...changedFilesSet].slice(0, 100),
    changedFilesCount: changedFilesSet.size,
    diffStat: statRes.ok ? statRes.stdout.trim() : '',
  };
}

/**
 * Retrieve the full unified diff (tracked changes vs baseCommit + untracked file contents)
 * for parent review prior to merging or applying.
 */
export function getJobWorktreeDiff(wt, { maxChars = 32000 } = {}) {
  if (!wt || wt.cleanedUp || !fs.existsSync(wt.worktreeRoot)) {
    throw new Error('Worktree no longer exists or has already been cleaned up.');
  }

  const summary = inspectJobWorktree(wt);

  // Unified diff covering committed + staged + unstaged tracked changes relative to baseCommit
  const trackedDiffRes = runGit(['diff', wt.baseCommit], wt.worktreeRoot, {
    allowFailure: true,
  });
  let combined = trackedDiffRes.ok ? trackedDiffRes.stdout : '';

  // Also include untracked new files (excluding ignored files)
  const untrackedRes = runGit(
    ['ls-files', '--others', '--exclude-standard'],
    wt.worktreeRoot,
    { allowFailure: true }
  );
  const untrackedFiles = untrackedRes.ok
    ? untrackedRes.stdout
        .split(/\r?\n/)
        .map((f) => f.trim())
        .filter(Boolean)
    : [];

  const untrackedSections = [];
  for (const relFile of untrackedFiles.slice(0, 30)) {
    const absFile = path.join(wt.worktreeRoot, relFile);
    try {
      const stat = fs.statSync(absFile);
      if (!stat.isFile()) continue;
      if (stat.size > 128 * 1024) {
        untrackedSections.push(
          `diff --git a/${relFile} b/${relFile}\nnew file (${stat.size} bytes, omitted because >128 KiB)\n`
        );
        continue;
      }
      const buf = fs.readFileSync(absFile);
      // Simple binary check (null byte in first 4KB)
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        untrackedSections.push(
          `diff --git a/${relFile} b/${relFile}\nnew binary file (${stat.size} bytes)\n`
        );
        continue;
      }
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      const plusLines = lines.map((l) => `+${l}`).join('\n');
      untrackedSections.push(
        `diff --git a/${relFile} b/${relFile}\n--- /dev/null\n+++ b/${relFile}\n@@ -0,0 +1,${lines.length} @@\n${plusLines}\n`
      );
    } catch {
      // ignore unreadable untracked file
    }
  }

  if (untrackedSections.length > 0) {
    if (combined && !combined.endsWith('\n')) combined += '\n';
    combined += untrackedSections.join('\n');
  }

  const totalChars = combined.length;
  const truncated = totalChars > maxChars;
  const diffText = truncated
    ? `${combined.slice(0, maxChars)}\n... [truncated ${totalChars - maxChars} chars; pass larger max_chars or inspect worktree directly at ${wt.worktreeRoot}]`
    : combined;

  return {
    ...summary,
    untrackedFiles,
    truncated,
    totalDiffChars: totalChars,
    diff: diffText,
  };
}

/**
 * Remove the Git worktree directory and optionally delete its temporary branch.
 */
export function cleanupJobWorktree(wt, { deleteBranch = true, force = true } = {}) {
  if (!wt) {
    throw new Error('Job does not have an associated worktree.');
  }
  if (wt.cleanedUp) {
    return {
      alreadyCleanedUp: true,
      path: wt.worktreeRoot,
      branch: wt.branch,
      branchDeleted: false,
    };
  }

  const removeArgs = ['worktree', 'remove'];
  if (force) removeArgs.push('--force');
  removeArgs.push(wt.worktreeRoot);

  const removeRes = runGit(removeArgs, wt.repoRoot, { allowFailure: true });
  if (!removeRes.ok && fs.existsSync(wt.worktreeRoot)) {
    if (!force) {
      throw new Error(
        `Failed to remove worktree (pass force: true to discard uncommitted edits): ${removeRes.stderr.trim()}`
      );
    }
    fs.rmSync(wt.worktreeRoot, { recursive: true, force: true });
  }

  runGit(['worktree', 'prune'], wt.repoRoot, { allowFailure: true });

  let branchDeleted = false;
  let branchWarning = null;
  if (deleteBranch && wt.branch) {
    const delFlag = force ? '-D' : '-d';
    const brRes = runGit(['branch', delFlag, wt.branch], wt.repoRoot, {
      allowFailure: true,
    });
    if (brRes.ok) {
      branchDeleted = true;
    } else if (!/not found/i.test(brRes.stderr)) {
      branchWarning = brRes.stderr.trim();
    }
  }

  wt.cleanedUp = true;

  return {
    alreadyCleanedUp: false,
    path: wt.worktreeRoot,
    branch: wt.branch,
    branchDeleted,
    ...(branchWarning ? { branchWarning } : {}),
  };
}
