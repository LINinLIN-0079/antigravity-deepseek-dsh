/**
 * Cross-platform auto-detection for local DeepSeek Harness (DSH),
 * authentication sources, and PowerShell 7 on Windows.
 *
 * Zero external dependencies — Node.js built-ins only.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ASAR_DSH_REL = path.join(
  'resources',
  'app.asar',
  'dsh',
  'node_modules',
  '@deepseek-ai',
  'dsh',
  'lib',
  'bin.js'
);

export function resolveDshHome() {
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim()) {
    return path.resolve(process.env.DSH_HOME.trim());
  }
  return path.join(os.homedir(), '.dsh');
}

function isFile(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function deriveElectronBin(exePath) {
  const dir = path.dirname(exePath);
  if (process.platform === 'darwin') {
    // <App>.app/Contents/MacOS/<Binary> -> <App>.app/Contents/Resources/app.asar/...
    return path.join(
      dir,
      '..',
      'Resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'lib',
      'bin.js'
    );
  }
  return path.join(dir, ASAR_DSH_REL);
}

function verifyCandidateVersion(candidate, dshHome) {
  try {
    const out = execFileSync(
      candidate.command,
      [...candidate.baseArgs, '--version'],
      {
        env: {
          ...process.env,
          ...candidate.env,
          DSH_HOME: dshHome,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 8000,
        windowsHide: true,
        shell:
          process.platform === 'win32' &&
          /\.(cmd|bat)$/i.test(candidate.command),
      }
    );
    const ver = out.toString('utf8').trim();
    if (ver.length > 0 && /^\d+\.\d+/.test(ver)) {
      return { ok: true, version: ver };
    }
    return { ok: false, version: null };
  } catch {
    return { ok: false, version: null };
  }
}

function findDshOnPath() {
  const rawPath = process.env.PATH || '';
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  const names =
    process.platform === 'win32'
      ? ['dsh.cmd', 'dsh.exe', 'dsh.bat', 'dsh']
      : ['dsh'];

  const results = [];
  const seen = new Set();
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      const key =
        process.platform === 'win32' ? full.toLowerCase() : full;
      if (seen.has(key)) continue;
      seen.add(key);
      if (isFile(full)) {
        results.push(full);
      }
    }
  }
  return results;
}

function queryWindowsUninstallLocations() {
  if (process.platform !== 'win32') return [];
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const locations = [];
  const seen = new Set();

  for (const root of roots) {
    let matchOut = '';
    try {
      matchOut = execFileSync(
        'reg',
        ['query', root, '/s', '/f', 'DeepSeek Harness', '/d'],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 4000,
          windowsHide: true,
        }
      ).toString('utf8');
    } catch {
      continue;
    }

    const keys = [];
    for (const line of matchOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^HKEY_/i.test(trimmed)) {
        keys.push(trimmed);
      }
    }

    for (const key of keys) {
      try {
        const keyOut = execFileSync('reg', ['query', key], {
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
          windowsHide: true,
        }).toString('utf8');
        const locMatch = keyOut.match(
          /^\s*InstallLocation\s+REG_\w+\s+(.+)$/m
        );
        if (locMatch && locMatch[1]) {
          const dir = locMatch[1].trim().replace(/^"|"$/g, '');
          const norm = dir.toLowerCase();
          if (dir && !seen.has(norm)) {
            seen.add(norm);
            locations.push(dir);
          }
        }
      } catch {
        // ignore unreadable key
      }
    }
  }
  return locations;
}

function findDesktopExecutables() {
  const candidates = [];
  const seen = new Set();
  const addIfExists = (exePath, source) => {
    if (!exePath) return;
    const resolved = path.resolve(exePath);
    const key =
      process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    if (isFile(resolved)) {
      candidates.push({ exePath: resolved, source });
    }
  };

  if (process.platform === 'win32') {
    const exeNames = ['DeepSeek Harness.exe', 'DSH Desktop.exe'];

    // 1. Windows Uninstall Registry (handles any custom install drive/folder)
    for (const dir of queryWindowsUninstallLocations()) {
      for (const name of exeNames) {
        addIfExists(path.join(dir, name), 'windows-registry');
      }
    }

    // 2. Standard Windows install directories
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const commonDirs = [
      localAppData && path.join(localAppData, 'Programs', 'DeepSeek Harness'),
      localAppData && path.join(localAppData, 'Programs', 'dsh-desktop'),
      localAppData && path.join(localAppData, 'Programs', 'DSH Desktop'),
      path.join(programFiles, 'DeepSeek Harness'),
      path.join(programFiles, 'DSH Desktop'),
    ].filter(Boolean);

    for (const dir of commonDirs) {
      for (const name of exeNames) {
        addIfExists(path.join(dir, name), 'windows-standard-path');
      }
    }
  } else if (process.platform === 'darwin') {
    const home = os.homedir();
    const macApps = [
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      path.join(
        home,
        'Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
      ),
      '/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop',
      path.join(
        home,
        'Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop'
      ),
    ];
    for (const appExe of macApps) {
      addIfExists(appExe, 'macos-applications');
    }
  } else {
    const linuxBins = [
      '/opt/DeepSeek Harness/deepseek-harness',
      '/opt/dsh-desktop/dsh-desktop',
      '/usr/lib/deepseek-harness/deepseek-harness',
    ];
    for (const bin of linuxBins) {
      addIfExists(bin, 'linux-standard-path');
    }
  }

  return candidates;
}

let cachedRuntime = undefined;

/**
 * Resolve how to execute local DSH across Windows / macOS / Linux.
 * Priority:
 *   1. Explicit env overrides (`DSH_EXE` [+ `DSH_BIN`] or `DSH_CMD`)
 *   2. Working `dsh` CLI on `PATH` (e.g. `npm i -g @deepseek-ai/dsh`)
 *   3. Installed DeepSeek Harness Desktop Electron runtime (registry / standard paths)
 */
export function detectDshRuntime({ refresh = false } = {}) {
  if (!refresh && cachedRuntime !== undefined) {
    return cachedRuntime;
  }

  const dshHome = resolveDshHome();

  // 1a. Explicit Electron exe override
  if (process.env.DSH_EXE && process.env.DSH_EXE.trim()) {
    const exe = path.resolve(process.env.DSH_EXE.trim());
    const bin =
      process.env.DSH_BIN && process.env.DSH_BIN.trim()
        ? path.resolve(process.env.DSH_BIN.trim())
        : deriveElectronBin(exe);
    const runtime = {
      mode: 'electron',
      command: exe,
      baseArgs: [bin],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      shell: false,
      source: 'env:DSH_EXE',
      version: null,
    };
    const check = verifyCandidateVersion(runtime, dshHome);
    runtime.version = check.version;
    cachedRuntime = runtime;
    return runtime;
  }

  // 1b. Explicit CLI command override
  if (process.env.DSH_CMD && process.env.DSH_CMD.trim()) {
    const cmd = process.env.DSH_CMD.trim();
    const runtime = {
      mode: 'cli',
      command: cmd,
      baseArgs: [],
      env: {},
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
      source: 'env:DSH_CMD',
      version: null,
    };
    const check = verifyCandidateVersion(runtime, dshHome);
    runtime.version = check.version;
    cachedRuntime = runtime;
    return runtime;
  }

  // 2. Global `dsh` on PATH (verified to actually execute `--version`)
  for (const binPath of findDshOnPath()) {
    const candidate = {
      mode: 'cli',
      command: binPath,
      baseArgs: [],
      env: {},
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath),
      source: 'path:dsh',
      version: null,
    };
    const check = verifyCandidateVersion(candidate, dshHome);
    if (check.ok) {
      candidate.version = check.version;
      cachedRuntime = candidate;
      return candidate;
    }
  }

  // 3. Installed DeepSeek Harness Desktop (Electron app.asar bundled CLI)
  for (const { exePath, source } of findDesktopExecutables()) {
    const candidate = {
      mode: 'electron',
      command: exePath,
      baseArgs: [deriveElectronBin(exePath)],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      shell: false,
      source,
      version: null,
    };
    const check = verifyCandidateVersion(candidate, dshHome);
    if (check.ok) {
      candidate.version = check.version;
      cachedRuntime = candidate;
      return candidate;
    }
  }

  cachedRuntime = null;
  return null;
}

/**
 * Inspect authentication presence without ever reading or returning secret values.
 */
export function detectAuthSources(dshHome = resolveDshHome()) {
  const credPath = path.join(dshHome, '.credentials.yaml');
  let credentialsFileExists = false;
  let hasDeepSeekAccount = false;

  if (isFile(credPath)) {
    credentialsFileExists = true;
    try {
      const raw = fs.readFileSync(credPath, 'utf8');
      hasDeepSeekAccount = raw.includes('deepseek-account-platform/default:');
    } catch {
      hasDeepSeekAccount = false;
    }
  }

  let hasDeepSeekApiKey = Boolean(
    process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim()
  );
  if (!hasDeepSeekApiKey) {
    const envPath = path.join(dshHome, '.env');
    if (isFile(envPath)) {
      try {
        const rawEnv = fs.readFileSync(envPath, 'utf8');
        hasDeepSeekApiKey = /^\s*DEEPSEEK_API_KEY\s*=\s*\S+/m.test(rawEnv);
      } catch {
        // ignore
      }
    }
  }

  const defaultProvider = hasDeepSeekAccount
    ? 'deepseek-account'
    : hasDeepSeekApiKey
      ? 'deepseek-official'
      : 'deepseek-account';

  return {
    credentialsFileExists,
    hasDeepSeekAccount,
    hasDeepSeekApiKey,
    defaultProvider,
  };
}

/**
 * Detect PowerShell 7 on Windows (skipping WindowsApps Store alias which DSH sandbox rejects).
 * Returns null on non-Windows platforms.
 */
export function detectWindowsPwsh() {
  if (process.platform !== 'win32') return null;

  if (process.env.DSH_PWSH_PATH && isFile(process.env.DSH_PWSH_PATH.trim())) {
    return path.resolve(process.env.DSH_PWSH_PATH.trim());
  }

  const standard = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
  ];
  for (const p of standard) {
    if (isFile(p)) return p;
  }

  const rawPath = process.env.PATH || '';
  for (const dir of rawPath.split(path.delimiter).filter(Boolean)) {
    if (/\\WindowsApps\\?$/i.test(dir)) continue;
    const candidate = path.join(dir, 'pwsh.exe');
    if (isFile(candidate)) return candidate;
  }

  return null;
}

export function buildNotFoundHint() {
  return (
    'Local DeepSeek Harness (DSH) installation was not found. ' +
    'Install DeepSeek Harness Desktop (https://harness.deepseek.com) or `npm i -g @deepseek-ai/dsh`, ' +
    'or set environment variable `DSH_CMD` (path to `dsh` CLI) or `DSH_EXE` (path to DeepSeek Harness desktop executable).'
  );
}
