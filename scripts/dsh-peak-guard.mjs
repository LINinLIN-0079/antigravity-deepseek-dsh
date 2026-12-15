#!/usr/bin/env node
/**
 * DeepSeek Peak-Hour Pricing Auto-Guard & Persistent Toggle Switch.
 *
 * Official DeepSeek API Peak / Off-Peak schedule:
 *   - Peak hours (2x off-peak pricing):
 *       Mon–Fri 09:00–12:00 & 14:00–18:00 Beijing Time (CST, UTC+8)
 *       (= 01:00–04:00 & 06:00–10:00 UTC)
 *   - Off-peak hours (50% of peak pricing):
 *       All other weekday hours, all day Saturday & Sunday (CST),
 *       and all day on official Chinese statutory public holidays.
 *
 * State persists in `${PLUGIN_DATA}/settings.json` (or `DSH_SETTINGS_FILE` / os.tmpdir fallback).
 * Can also be used directly from CLI:
 *   node scripts/dsh-peak-guard.mjs status|enable|disable|reset
 *
 * Zero external dependencies — Node.js built-ins only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_PEAK_WINDOWS_CST = ['09:00-12:00', '14:00-18:00'];

/**
 * Official State Council Chinese statutory public holidays (CST calendar dates).
 * Weekends (including makeup workdays on Sat/Sun) are already treated as off-peak
 * by `weekendsOffPeak: true` per DeepSeek's official pricing policy.
 */
export const BUILTIN_CN_HOLIDAYS = [
  // 2026 (post peak-pricing launch)
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',
  // 2027 (State Council notice 国办发明电〔2026〕10号)
  '2027-01-01', '2027-01-02', '2027-01-03', // New Year
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08',
  '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13', // Spring Festival
  '2027-04-03', '2027-04-04', '2027-04-05', // Qingming
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', // Labor Day
  '2027-06-09', // Dragon Boat
  '2027-09-15', // Mid-Autumn
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04',
  '2027-10-05', '2027-10-06', '2027-10-07', // National Day
];

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WINDOW_RE = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;

export function resolveSettingsPath() {
  if (process.env.DSH_SETTINGS_FILE && process.env.DSH_SETTINGS_FILE.trim()) {
    return path.resolve(process.env.DSH_SETTINGS_FILE.trim());
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return path.join(path.resolve(process.env.PLUGIN_DATA.trim()), 'settings.json');
  }
  return path.join(os.tmpdir(), 'dsh-subagent-settings.json');
}

function parseBoolEnv(val) {
  if (typeof val !== 'string') return undefined;
  const s = val.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'enable', 'enabled'].includes(s)) return true;
  if (['0', 'false', 'no', 'off', 'disable', 'disabled'].includes(s)) return false;
  return undefined;
}

export function parseWindowString(str) {
  if (typeof str !== 'string') {
    throw new Error(`Invalid peak window (expected "HH:MM-HH:MM"): ${String(str)}`);
  }
  const m = str.trim().match(WINDOW_RE);
  if (!m) {
    throw new Error(`Invalid peak window format "${str}". Use "HH:MM-HH:MM" (24h CST), e.g. "09:00-12:00".`);
  }
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (
    sh > 23 ||
    sm > 59 ||
    eh > 24 ||
    em > 59 ||
    (eh === 24 && em !== 0) ||
    startMin >= endMin
  ) {
    throw new Error(
      `Invalid peak window range "${str}". Start must be earlier than end within 00:00–24:00.`
    );
  }
  return { startMin, endMin, label: `${m[1]}:${m[2]}-${m[3]}:${m[4]}` };
}

function normalizeAndMergeWindows(windowStrings) {
  const parsed = windowStrings
    .map(parseWindowString)
    .sort((a, b) => a.startMin - b.startMin);
  const merged = [];
  for (const w of parsed) {
    const prev = merged[merged.length - 1];
    if (prev && w.startMin <= prev.endMin) {
      prev.endMin = Math.max(prev.endMin, w.endMin);
      prev.label = `${formatMinutes(prev.startMin)}-${formatMinutes(prev.endMin)}`;
    } else {
      merged.push({ ...w });
    }
  }
  return merged;
}

function formatMinutes(totalMin) {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function normalizeHolidayList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!DATE_RE.test(s)) {
      throw new Error(`Invalid holiday date "${raw}". Expected YYYY-MM-DD.`);
    }
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out.sort();
}

function parseEnvWindows() {
  const raw = process.env.DSH_PEAK_WINDOWS;
  if (!raw || !raw.trim()) return null;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return null;
  return normalizeAndMergeWindows(items).map((w) => w.label);
}

function parseEnvHolidays() {
  const raw = process.env.DSH_PEAK_HOLIDAYS;
  if (!raw || !raw.trim()) return [];
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => DATE_RE.test(s));
  return items;
}

function readPersistedSettings(settingsPath = resolveSettingsPath()) {
  try {
    if (!fs.existsSync(settingsPath)) return {};
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedSettings(data, settingsPath = resolveSettingsPath()) {
  const dir = path.dirname(settingsPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${settingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, settingsPath);
}

/**
 * Load effective peak-guard configuration.
 * Precedence: persisted settings.json -> environment variables -> official DeepSeek defaults.
 */
export function loadPeakGuardConfig(settingsPath = resolveSettingsPath()) {
  const persisted = readPersistedSettings(settingsPath);
  const pg =
    persisted.peakGuard && typeof persisted.peakGuard === 'object'
      ? persisted.peakGuard
      : {};

  const envEnabled = parseBoolEnv(process.env.DSH_PEAK_GUARD);
  const enabled =
    typeof pg.enabled === 'boolean'
      ? pg.enabled
      : envEnabled !== undefined
        ? envEnabled
        : false;

  const source =
    typeof pg.enabled === 'boolean'
      ? 'settings-file'
      : envEnabled !== undefined
        ? 'env:DSH_PEAK_GUARD'
        : 'default';

  let windowsCst = [...DEFAULT_PEAK_WINDOWS_CST];
  if (Array.isArray(pg.windowsCst) && pg.windowsCst.length > 0) {
    try {
      windowsCst = normalizeAndMergeWindows(pg.windowsCst).map((w) => w.label);
    } catch {
      windowsCst = [...DEFAULT_PEAK_WINDOWS_CST];
    }
  } else {
    const envWin = parseEnvWindows();
    if (envWin) windowsCst = envWin;
  }

  const weekendsOffPeak =
    typeof pg.weekendsOffPeak === 'boolean' ? pg.weekendsOffPeak : true;

  const includeBuiltinHolidays =
    typeof pg.includeBuiltinHolidays === 'boolean'
      ? pg.includeBuiltinHolidays
      : true;

  const extraHolidays = Array.isArray(pg.extraHolidays)
    ? pg.extraHolidays.filter((d) => typeof d === 'string' && DATE_RE.test(d))
    : [];

  const envHolidays = parseEnvHolidays();

  return {
    enabled,
    source,
    settingsPath,
    windowsCst,
    weekendsOffPeak,
    includeBuiltinHolidays,
    extraHolidays: [...new Set([...extraHolidays, ...envHolidays])].sort(),
    updatedAt: typeof pg.updatedAt === 'string' ? pg.updatedAt : null,
  };
}

/**
 * Update and persist peak-guard switch / schedule settings.
 */
export function updatePeakGuardConfig(
  patch = {},
  settingsPath = resolveSettingsPath()
) {
  const persisted = readPersistedSettings(settingsPath);
  const current = loadPeakGuardConfig(settingsPath);

  if (patch.reset === true) {
    const nextPg = {
      enabled:
        typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      windowsCst: [...DEFAULT_PEAK_WINDOWS_CST],
      weekendsOffPeak: true,
      includeBuiltinHolidays: true,
      extraHolidays: [],
      updatedAt: new Date().toISOString(),
    };
    writePersistedSettings({ ...persisted, peakGuard: nextPg }, settingsPath);
    return loadPeakGuardConfig(settingsPath);
  }

  const nextPg = {
    enabled:
      typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    windowsCst:
      patch.windowsCst !== undefined
        ? normalizeAndMergeWindows(patch.windowsCst).map((w) => w.label)
        : current.windowsCst,
    weekendsOffPeak:
      typeof patch.weekendsOffPeak === 'boolean'
        ? patch.weekendsOffPeak
        : current.weekendsOffPeak,
    includeBuiltinHolidays:
      typeof patch.includeBuiltinHolidays === 'boolean'
        ? patch.includeBuiltinHolidays
        : current.includeBuiltinHolidays,
    extraHolidays:
      patch.extraHolidays !== undefined
        ? normalizeHolidayList(patch.extraHolidays)
        : (persisted.peakGuard?.extraHolidays ?? []),
    updatedAt: new Date().toISOString(),
  };

  writePersistedSettings({ ...persisted, peakGuard: nextPg }, settingsPath);
  return loadPeakGuardConfig(settingsPath);
}

function cstPartsOf(utcMs) {
  const d = new Date(utcMs + CST_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const weekday = d.getUTCDay(); // 0=Sun .. 6=Sat
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const second = d.getUTCSeconds();
  const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
  const dayIndex = Math.floor((utcMs + CST_OFFSET_MS) / DAY_MS);
  const minuteOfDay = hour * 60 + minute;
  return {
    year,
    month,
    day,
    weekday,
    weekdayName: WEEKDAY_LABELS[weekday],
    hour,
    minute,
    second,
    minuteOfDay,
    dayIndex,
    dateKey,
    cstIso: `${dateKey}T${timeStr}+08:00`,
    cstDisplay: `${dateKey} ${timeStr} CST (${WEEKDAY_LABELS[weekday]})`,
  };
}

function cstDayMinuteToUtcMs(dayIndex, minuteOfDay) {
  return dayIndex * DAY_MS + minuteOfDay * 60_000 - CST_OFFSET_MS;
}

function formatDuration(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return 'unknown';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/**
 * Evaluate whether `atMs` (default Date.now()) falls in DeepSeek peak pricing,
 * whether DSH subagent calls should be blocked, and when the next rate transition occurs.
 */
export function evaluatePeakGuard({
  atMs = Date.now(),
  config = loadPeakGuardConfig(),
} = {}) {
  const parts = cstPartsOf(atMs);
  const windows = normalizeAndMergeWindows(config.windowsCst);
  const holidaySet = new Set([
    ...(config.includeBuiltinHolidays ? BUILTIN_CN_HOLIDAYS : []),
    ...(config.extraHolidays || []),
  ]);

  const isOffPeakCalendarDay = (dayIndex) => {
    const p = cstPartsOf(cstDayMinuteToUtcMs(dayIndex, 0));
    if (holidaySet.has(p.dateKey)) return { offPeak: true, reason: 'cn_public_holiday' };
    if (config.weekendsOffPeak && (p.weekday === 0 || p.weekday === 6)) {
      return { offPeak: true, reason: 'weekend' };
    }
    return { offPeak: false, reason: 'weekday' };
  };

  const todayDayState = isOffPeakCalendarDay(parts.dayIndex);
  let isPeakNow = false;
  let activeWindow = null;
  let periodReason = todayDayState.reason;

  if (!todayDayState.offPeak) {
    for (const w of windows) {
      if (parts.minuteOfDay >= w.startMin && parts.minuteOfDay < w.endMin) {
        isPeakNow = true;
        activeWindow = w.label;
        periodReason = 'weekday_peak_window';
        break;
      }
    }
    if (!isPeakNow) {
      periodReason = 'weekday_off_peak_window';
    }
  }

  // Compute next state transition timestamp (UTC ms)
  let nextChangeUtcMs = null;
  if (isPeakNow) {
    const currentWin = windows.find((w) => w.label === activeWindow);
    if (currentWin) {
      nextChangeUtcMs = cstDayMinuteToUtcMs(parts.dayIndex, currentWin.endMin);
    }
  } else if (windows.length > 0) {
    // Check remaining windows today first (only if today is a peak-eligible weekday)
    if (!todayDayState.offPeak) {
      const nextToday = windows.find((w) => w.startMin > parts.minuteOfDay);
      if (nextToday) {
        nextChangeUtcMs = cstDayMinuteToUtcMs(parts.dayIndex, nextToday.startMin);
      }
    }
    // Otherwise scan up to 30 future CST days for next non-weekend, non-holiday day
    if (nextChangeUtcMs === null) {
      for (let offset = 1; offset <= 30; offset += 1) {
        const dIdx = parts.dayIndex + offset;
        if (!isOffPeakCalendarDay(dIdx).offPeak) {
          nextChangeUtcMs = cstDayMinuteToUtcMs(dIdx, windows[0].startMin);
          break;
        }
      }
    }
  }

  const minutesUntilChange =
    nextChangeUtcMs !== null
      ? Math.max(0, Math.ceil((nextChangeUtcMs - atMs) / 60_000))
      : null;
  const nextParts = nextChangeUtcMs !== null ? cstPartsOf(nextChangeUtcMs) : null;

  const blockedNow = Boolean(config.enabled && isPeakNow);

  return {
    enabled: config.enabled,
    source: config.source,
    settingsPath: config.settingsPath,
    isPeakNow,
    blockedNow,
    currentPeriod: isPeakNow ? 'peak' : 'off-peak',
    pricingMultiplier: isPeakNow ? '2x (peak)' : '1x (off-peak, 50% of peak)',
    reason: periodReason,
    currentTimeCst: parts.cstDisplay,
    currentTimeCstIso: parts.cstIso,
    currentTimeUtcIso: new Date(atMs).toISOString(),
    activeWindowCst: activeWindow,
    nextPeriod: isPeakNow ? 'off-peak' : 'peak',
    nextChangeAtCst: nextParts ? nextParts.cstDisplay : null,
    nextChangeAtUtcIso:
      nextChangeUtcMs !== null ? new Date(nextChangeUtcMs).toISOString() : null,
    minutesUntilChange,
    timeUntilChange:
      minutesUntilChange !== null ? formatDuration(minutesUntilChange) : null,
    schedule: {
      timezone: 'Asia/Shanghai (CST, UTC+8)',
      windowsCst: config.windowsCst,
      weekendsOffPeak: config.weekendsOffPeak,
      includeBuiltinHolidays: config.includeBuiltinHolidays,
      extraHolidays: config.extraHolidays,
      updatedAt: config.updatedAt,
    },
  };
}

export function buildPeakBlockedPayload(status) {
  return {
    code: 'PEAK_HOURS_BLOCKED',
    error:
      `DeepSeek peak-hour auto-guard is ON and it is currently a DeepSeek peak pricing window ` +
      `(${status.activeWindowCst} CST, 2x off-peak pricing). DSH subagent call was skipped to save cost.`,
    recommendation:
      'Handle this task directly with the primary agent during peak hours, or wait until off-peak resumes. ' +
      'Only disable the guard (`dsh_peak_guard` action: "disable") or pass `allow_peak: true` if the user explicitly requests it.',
    peakGuard: status,
  };
}

// Allow direct CLI usage: `node scripts/dsh-peak-guard.mjs [status|enable|disable|reset]`
const isDirectCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  const cmd = (process.argv[2] || 'status').trim().toLowerCase();
  try {
    if (cmd === 'enable' || cmd === 'on') {
      updatePeakGuardConfig({ enabled: true });
    } else if (cmd === 'disable' || cmd === 'off') {
      updatePeakGuardConfig({ enabled: false });
    } else if (cmd === 'reset') {
      updatePeakGuardConfig({ reset: true });
    } else if (cmd !== 'status') {
      process.stderr.write(
        'Usage: node scripts/dsh-peak-guard.mjs [status|enable|disable|reset]\n'
      );
      process.exit(1);
    }
    const status = evaluatePeakGuard();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
