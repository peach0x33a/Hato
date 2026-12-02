import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname } from "node:path";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import { formatLocalDateTime } from "../time/clock.js";
import { logWarn, summarizeError } from "../utils/logger.js";

const WEEKDAY_INDEX: Record<string, number> = {
  周日: 0,
  周一: 1,
  周二: 2,
  周三: 3,
  周四: 4,
  周五: 5,
  周六: 6,
};

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  const parts = field.split(",");
  const foldDow = (n: number): number => (max === 7 && n === 7 ? 0 : n);

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;

    const [rangePart, stepStr] = part.split("/");
    const step = stepStr ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) continue;

    if (rangePart === "*") {
      for (let n = min; n <= max; n += step) {
        if (foldDow(n) === value) return true;
      }
      continue;
    }

    if (rangePart!.includes("-")) {
      const [startStr, endStr] = rangePart!.split("-");
      const start = Number(startStr);
      const end = Number(endStr);
      if (Number.isInteger(start) && Number.isInteger(end) && start >= min && end <= max && start <= end) {
        for (let n = start; n <= end; n += step) {
          if (foldDow(n) === value) return true;
        }
      }
      continue;
    }

    const exact = Number(rangePart);
    if (Number.isInteger(exact) && exact >= min && exact <= max) {
      if (foldDow(exact) === value) return true;
    }
  }
  return false;
}

function isValidCronToken(token: string, min: number, max: number): boolean {
  const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(token);
  if (!match) return false;
  const range = match[1]!;
  const step = match[2] === undefined ? 1 : Number(match[2]);
  if (!Number.isSafeInteger(step) || step < 1) return false;
  if (range === "*") return true;
  const [from, to] = range.split("-").map(Number);
  if (to === undefined) return match[2] === undefined && from! >= min && from! <= max;
  return from! >= min && to <= max && from! <= to;
}

function isValidCronField(field: string, min: number, max: number): boolean {
  const tokens = field.split(",");
  return tokens.length > 0 && tokens.every((t) => isValidCronToken(t, min, max));
}

/**
 * Validates a standard 5-field cron expression (`min hour dom month dow`).
 */
export function isValidCronExpression(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  return (
    isValidCronField(minF, 0, 59) &&
    isValidCronField(hourF, 0, 23) &&
    isValidCronField(domF, 1, 31) &&
    isValidCronField(monF, 1, 12) &&
    isValidCronField(dowF, 0, 7)
  );
}

/**
 * Evaluates a standard 5-field cron expression (`min hour dom month dow`)
 * in the target IANA timezone.
 *
 * Per standard Vixie/Cronie semantics (`DOM_STAR` / `DOW_STAR`):
 * - When neither DOM nor DOW starts with `*`, the day matches if EITHER matches (OR).
 * - When either DOM or DOW starts with `*` (including stepped wildcards like `*\/1`, `*\/2`), BOTH must match (AND).
 */
export function matchesCronExpression(expr: string, epochMs: number, timeZone: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];

  const local = formatLocalDateTime(epochMs, timeZone);
  const dow = WEEKDAY_INDEX[local.weekdayZh] ?? 0;

  if (
    !matchCronField(minF, local.minute, 0, 59) ||
    !matchCronField(hourF, local.hour, 0, 23) ||
    !matchCronField(monF, local.month, 1, 12)
  ) {
    return false;
  }

  return matchesCronDay(domF, dowF, local.day, dow);
}

function matchesCronDay(dom: string, dow: string, day: number, weekday: number): boolean {
  const domMatch = matchCronField(dom, day, 1, 31);
  const dowMatch = matchCronField(dow, weekday, 0, 7);
  return dom.startsWith("*") || dow.startsWith("*") ? domMatch && dowMatch : domMatch || dowMatch;
}

/** Find the next actual minute, including both occurrences of a repeated local time. */
export function nextCronTime(expr: string, nowMs: number, timeZone: string): number | null {
  if (!isValidCronExpression(expr)) return null;
  const [min, hour, dom, mon, dow] = expr.trim().split(/\s+/) as [string, string, string, string, string];
  const today = formatLocalDateTime(nowMs, timeZone);
  const dayMs = 86_400_000;
  const start = Date.UTC(today.year, today.month - 1, today.day);
  // Leap days restricted to particular weekdays can be decades apart.
  // Every Gregorian date/weekday combination recurs in this cycle.
  const end = Date.UTC(today.year + 400, today.month - 1, today.day);
  const nextMinute = Math.floor(nowMs / 60_000) * 60_000 + 60_000;
  const times: number[] = [];
  for (let h = 0; h < 24; h++) {
    if (!matchCronField(hour, h, 0, 23)) continue;
    for (let m = 0; m < 60; m++) {
      if (matchCronField(min, m, 0, 59)) times.push((h * 60 + m) * 60_000);
    }
  }
  const offsetAt = (ms: number) => {
    const p = formatLocalDateTime(ms, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms;
  };
  for (let civilMs = start; civilMs <= end; civilMs += dayMs) {
    const date = new Date(civilMs);
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!matchCronField(mon, month, 1, 12) || !matchesCronDay(dom, dow, day, date.getUTCDay())) continue;
    // These instants bracket the entire local date in IANA zones (UTC-12 to +14).
    // A transition can give a wall time two valid offsets, or none at all.
    const offsets = new Set([offsetAt(civilMs - 14 * 3_600_000), offsetAt(civilMs + dayMs + 12 * 3_600_000)]);
    let next: number | null = null;
    for (const offset of offsets) {
      for (const time of times) {
        const instant = civilMs + time - offset;
        if (instant < nextMinute) continue;
        if (next !== null && instant >= next) break;
        if (offsetAt(instant) === offset) {
          next = instant;
          break;
        }
      }
    }
    if (next !== null) return next;
  }
  return null;
}

export interface ScriptExecutionResult {
  exitCode: number;
  stdoutTail: string;
  stderrTail: string;
}

export interface ScriptSchedulerDeps {
  getHatoConfig: () => HatoConfig;
  repo: HatoRepository;
  getProtectedSecretNames?: () => ReadonlySet<string>;
  runScript?: (scriptPath: string, requiredSecrets: readonly string[], signal: AbortSignal) => Promise<ScriptExecutionResult>;
  onScriptOutput?: (params: {
    signal: AbortSignal;
    scriptId: string;
    name: string;
    notifyChannel: string;
    exitCode: number;
    stdoutTail: string;
    stderrTail: string;
  }) => Promise<void>;
}

const SAFE_SCRIPT_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
] as const;

function parseRequiredSecrets(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const DANGEROUS_SECRET_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "HATO_HOME",
]);

export function buildSanitizedScriptEnv(
  requiredSecrets: readonly string[] = [],
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  blockedSecrets?: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_SCRIPT_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  for (const rawKey of requiredSecrets) {
    const key = rawKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (DANGEROUS_SECRET_KEYS.has(key.toUpperCase())) continue;
    if (blockedSecrets?.has(key)) continue;
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Periodically evaluates enabled entries in `script_registry`, executes due scripts,
 * records `job_runs`, and emits notifications on output or failure.
 */
export class ScriptScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeTick: Promise<void> | null = null;
  private stopping = false;
  private closed = false;
  private readonly abort = new AbortController();
  private disposing: Promise<void> | null = null;
  private lastEvaluatedMinute: number | null = null;
  private readonly lastMinuteByScript = new Map<string, number>();

  constructor(private readonly deps: ScriptSchedulerDeps) {}

  start(intervalMs = 15_000): void {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        logWarn("SCRIPT", `tick failed: ${summarizeError(err)}`);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  dispose(graceMs = 5_000): Promise<void> {
    if (this.disposing) return this.disposing;
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.disposing = this.drain(graceMs);
    return this.disposing;
  }

  private async drain(graceMs: number): Promise<void> {
    const active = this.activeTick;
    if (active && !(await finishedWithin(active, graceMs))) {
      this.abort.abort();
      if (!(await finishedWithin(active, 1_000))) {
        logWarn("SCRIPT", "Timed out waiting for cancelled script work to settle");
      }
    }
    this.closed = true;
  }

  tick(nowMs = Date.now()): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (!this.activeTick) {
      this.activeTick = this.runTick(nowMs).finally(() => { this.activeTick = null; });
    }
    return this.activeTick;
  }

  private async runTick(nowMs: number): Promise<void> {
    const cfg = this.deps.getHatoConfig();
    const tz = cfg.owner.timezone;

    const blockedSecrets = new Set<string>(this.deps.getProtectedSecretNames?.() ?? []);
    for (const candidate of [
      cfg.gateway.telegram.bot_token_env,
      cfg.gateway.qq.client_secret_env,
      cfg.web?.console?.auth_token_env,
      cfg.memory?.memoryecho?.api_key_env,
      cfg.web?.search?.api_key_env,
    ]) {
      if (typeof candidate === "string" && candidate.trim()) {
        blockedSecrets.add(candidate.trim());
      }
    }

    // Wall-clock minutes repeat at DST fall-back. Track the actual instant both
    // in memory and when recovering the most recent run from SQLite.
    const minute = Math.floor(nowMs / 60_000);
    const previous = this.lastEvaluatedMinute ?? minute;
    const first = Math.min(minute, Math.max(previous + 1, minute - 5));
    this.lastEvaluatedMinute = Math.max(previous, minute);

    const batches = this.deps.repo.listEnabledScripts().map((script) => {
      let lastMinute = this.lastMinuteByScript.get(script.id);
      if (lastMinute === undefined) {
        const lastRun = this.deps.repo.listJobRuns(script.id, 1)[0];
        if (lastRun) lastMinute = Math.floor(lastRun.ranAt / 60_000);
      }
      const due: number[] = [];
      for (let candidate = first; candidate <= minute; candidate++) {
        if (lastMinute !== undefined && candidate <= lastMinute) continue;
        if (matchesCronExpression(script.cronExpr, candidate * 60_000, tz)) due.push(candidate);
      }
      return { script, due };
    }).filter(({ due }) => due.length > 0);

    let next = 0;
    const runNext = async (): Promise<void> => {
      while (!this.stopping && next < batches.length) {
        const { script, due } = batches[next++]!;
        for (const dueMinute of due) {
          if (this.stopping) return;
          const current = this.deps.repo.getScript(script.id);
          if (!current?.enabled || current.cronExpr !== script.cronExpr) break;
          this.lastMinuteByScript.set(script.id, dueMinute);
          const requiredSecrets = parseRequiredSecrets(current.requiredSecretsJson);
          try {
            const result = this.deps.runScript
              ? await this.deps.runScript(current.scriptPath, requiredSecrets, this.abort.signal)
              : await defaultExecuteScript(current.scriptPath, requiredSecrets, blockedSecrets, this.abort.signal);
            if (this.closed) return;
            this.deps.repo.recordScriptRun({ scriptId: script.id, ranAt: dueMinute * 60_000, ...result });
            if (!this.abort.signal.aborted && this.deps.onScriptOutput &&
                (result.exitCode !== 0 || result.stdoutTail.trim())) {
              await this.deps.onScriptOutput({
                signal: this.abort.signal, scriptId: script.id, name: current.name,
                notifyChannel: current.notifyChannel, ...result,
              });
            }
          } catch (err) {
            logWarn("SCRIPT", `script "${script.name}" (${script.id}) failed: ${summarizeError(err)}`);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(16, batches.length) }, runNext));
  }
}

async function finishedWithin(active: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      active.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function defaultExecuteScript(
  scriptPath: string,
  requiredSecrets: readonly string[],
  blockedSecrets: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<ScriptExecutionResult> {
  if (!existsSync(scriptPath)) {
    return {
      exitCode: 127,
      stdoutTail: "",
      stderrTail: `Script not found: ${scriptPath}`,
    };
  }
  const ext = extname(scriptPath).toLowerCase();
  let cmd = scriptPath;
  let args: string[] = [];
  if (ext === ".py") {
    cmd = "python3";
    args = [scriptPath];
  } else if (ext === ".sh") {
    cmd = "bash";
    args = [scriptPath];
  } else if (ext === ".ts" || ext === ".js" || ext === ".mjs") {
    cmd = "bun";
    args = [scriptPath];
  }
  return new Promise((resolveRun) => {
    const grouped = process.platform !== "win32";
    const child = spawn(cmd, args, {
      cwd: dirname(scriptPath),
      env: buildSanitizedScriptEnv(requiredSecrets, process.env, blockedSecrets),
      detached: grouped,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutTail = "";
    let stderrTail = "";
    let stoppedReason = "";
    let outputBytes = 0;
    const stop = (reason: string) => {
      if (stoppedReason) return;
      stoppedReason = reason;
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
          logWarn("SCRIPT", `could not stop script process: ${summarizeError(err)}`);
        }
      }
    };
    const receive = (chunk: string, stderr: boolean) => {
      outputBytes += Buffer.byteLength(chunk);
      if (stderr) stderrTail = (stderrTail + chunk).slice(-2000);
      else stdoutTail = (stdoutTail + chunk).slice(-2000);
      if (outputBytes > 1024 * 1024) stop("Script output exceeded 1 MiB");
    };
    const onAbort = () => stop("Script cancelled during shutdown");
    const timer = setTimeout(() => stop("Script exceeded its 60-second timeout"), 60_000);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => receive(chunk, false));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => receive(chunk, true));
    child.once("error", (err) => { stoppedReason ||= err.message; });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolveRun({ exitCode: stoppedReason ? 1 : code ?? 1, stdoutTail, stderrTail: stoppedReason || stderrTail });
    });
  });
}
