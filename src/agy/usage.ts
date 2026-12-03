import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolvePersonaLoopConfig, type HatoConfig } from "../config/app.js";
import { resolveSystemHomeDir } from "../config/paths.js";

const execFileAsync = promisify(execFile);

const DEFAULT_USAGE_TIMEOUT_MS = 20_000;
const USAGE_CACHE_TTL_MS = 30_000;
const EPOCH_PLACEHOLDER_CUTOFF_MS = 86_400_000;

export type AgyUsageRole = "persona" | "worker";

export interface AgyUsageBucket {
  id: string;
  name: string;
  description?: string;
  window: string;
  remainingFraction: number;
  remainingPercent: number;
  usedPercent: number;
  resetTime: string | null;
}

export interface AgyUsageGroup {
  name: string;
  description?: string;
  buckets: AgyUsageBucket[];
}

export interface AgyUsageSnapshot {
  ok: boolean;
  active: boolean;
  roles: AgyUsageRole[];
  command: string;
  fetchedAt: string;
  description?: string;
  groups: AgyUsageGroup[];
  rawText?: string;
  error?: string;
}

export interface AgyUsageContext {
  active: boolean;
  personaActive: boolean;
  workerActive: boolean;
  roles: AgyUsageRole[];
  command: string;
  env: Record<string, string>;
}

export type AgyUsageExecFn = (
  command: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }>;

interface CachedUsageEntry {
  snapshot: AgyUsageSnapshot;
  expiresAtMs: number;
}

const usageCache = new Map<string, CachedUsageEntry>();
const inFlightQueries = new Map<string, Promise<AgyUsageSnapshot>>();

export function clearAgyUsageCache(): void {
  usageCache.clear();
  inFlightQueries.clear();
}

export function resolveAgyUsageContext(config: HatoConfig): AgyUsageContext {
  const personaLoop = resolvePersonaLoopConfig(config);
  const personaActive = personaLoop.loop === "agy";
  const workerAgy = config.worker.external_cli.antigravity_cli;
  const workerActive =
    config.worker.default_backend === "antigravity-cli" ||
    (workerAgy !== undefined && workerAgy.enabled !== false);

  const roles: AgyUsageRole[] = [];
  if (personaActive) roles.push("persona");
  if (workerActive) roles.push("worker");

  const command = personaActive
    ? personaLoop.agy.command
    : workerAgy?.command?.trim() || "agy";

  const env: Record<string, string> = {};
  if (workerActive && config.worker.external_cli.env) {
    for (const [k, v] of Object.entries(config.worker.external_cli.env)) {
      if (k.trim()) env[k.trim()] = v;
    }
  }
  if (personaActive) {
    for (const [k, v] of Object.entries(personaLoop.agy.env)) {
      if (k.trim()) env[k.trim()] = v;
    }
  }

  return {
    active: roles.length > 0,
    personaActive,
    workerActive,
    roles,
    command,
    env,
  };
}

function normalizeResetTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= EPOCH_PLACEHOLDER_CUTOFF_MS) {
    return null;
  }
  return new Date(ms).toISOString();
}

function clampFraction(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(1, num));
}

function parseJsonWithFallback(rawOutput: string): unknown {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new Error("agy usage 返回为空");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("无法解析 agy usage --json 输出为 JSON");
  }
}

export function parseAgyUsagePayload(
  rawOutput: string,
):
  | { ok: true; description?: string; groups: AgyUsageGroup[]; rawText?: string }
  | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = parseJsonWithFallback(rawOutput);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "agy usage JSON 格式无效" };
  }

  const root = parsed as Record<string, unknown>;
  if (typeof root.status === "string" && root.status.toUpperCase() !== "SUCCESS") {
    const errDetail =
      typeof root.error === "string" && root.error.trim()
        ? root.error.trim()
        : typeof root.response === "string" && root.response.trim()
          ? root.response.trim()
          : `status=${root.status}`;
    return { ok: false, error: `agy usage 返回失败：${errDetail}` };
  }

  const commandObj =
    root.command && typeof root.command === "object" && !Array.isArray(root.command)
      ? (root.command as Record<string, unknown>)
      : null;
  const dataObj =
    commandObj?.data && typeof commandObj.data === "object" && !Array.isArray(commandObj.data)
      ? (commandObj.data as Record<string, unknown>)
      : null;

  if (!dataObj || !Array.isArray(dataObj.groups)) {
    return { ok: false, error: "agy usage JSON 缺少 command.data.groups" };
  }

  const groups: AgyUsageGroup[] = [];
  for (const rawGroup of dataObj.groups) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const g = rawGroup as Record<string, unknown>;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: AgyUsageBucket[] = [];

    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
      const b = rawBucket as Record<string, unknown>;
      const remainingFraction = clampFraction(b.remaining_fraction);
      const remainingPercent = Math.round(remainingFraction * 100);
      buckets.push({
        id: typeof b.id === "string" ? b.id : String(b.name ?? "unknown"),
        name: typeof b.name === "string" ? b.name : String(b.id ?? "Quota"),
        ...(typeof b.description === "string" && b.description.trim()
          ? { description: b.description.trim() }
          : {}),
        window: typeof b.window === "string" ? b.window : "unknown",
        remainingFraction,
        remainingPercent,
        usedPercent: Math.max(0, 100 - remainingPercent),
        resetTime: normalizeResetTime(b.reset_time),
      });
    }

    groups.push({
      name: typeof g.name === "string" ? g.name : "Models",
      ...(typeof g.description === "string" && g.description.trim()
        ? { description: g.description.trim() }
        : {}),
      buckets,
    });
  }

  return {
    ok: true,
    ...(typeof dataObj.description === "string" && dataObj.description.trim()
      ? { description: dataObj.description.trim() }
      : {}),
    groups,
    ...(typeof root.response === "string" && root.response.trim()
      ? { rawText: root.response.trim() }
      : {}),
  };
}

async function defaultExecAgyUsage(
  command: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
  try {
    const res = await execFileAsync(command, args, {
      timeout: options.timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: options.env,
    });
    return {
      ok: true,
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
    };
  } catch (err) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      ok: false,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      error: e.message ?? String(err),
    };
  }
}

export async function queryAgyUsage(
  config: HatoConfig,
  options?: {
    exec?: AgyUsageExecFn;
    refresh?: boolean;
    force?: boolean;
    timeoutMs?: number;
  },
): Promise<AgyUsageSnapshot> {
  const ctx = resolveAgyUsageContext(config);
  const fetchedAt = new Date().toISOString();

  if (!ctx.active && !options?.force) {
    return {
      ok: false,
      active: false,
      roles: [],
      command: ctx.command,
      fetchedAt,
      groups: [],
      error: "当前未将 agy 配置为 Persona 或 Worker",
    };
  }

  const useCache = !options?.exec;
  const cacheKey = `${ctx.command}::${JSON.stringify(ctx.env)}::${ctx.roles.join(",")}`;

  if (useCache && !options?.refresh) {
    const cached = usageCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.snapshot;
    }
    const pending = inFlightQueries.get(cacheKey);
    if (pending) {
      return pending;
    }
  }

  const runQuery = async (): Promise<AgyUsageSnapshot> => {
    const execFn = options?.exec ?? defaultExecAgyUsage;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    const env: NodeJS.ProcessEnv = { ...process.env, ...ctx.env };
    if (!env.HOME?.trim()) {
      const fallbackHome = resolveSystemHomeDir();
      if (fallbackHome) {
        env.HOME = fallbackHome;
      }
    }
    const res = await execFn(ctx.command, ["usage", "--json"], {
      timeoutMs,
      env,
    });

    const rawCandidate = res.stdout.trim() || res.stderr.trim();
    if (!res.ok && !rawCandidate.startsWith("{")) {
      return {
        ok: false,
        active: ctx.active,
        roles: ctx.roles,
        command: ctx.command,
        fetchedAt: new Date().toISOString(),
        groups: [],
        error: res.error || res.stderr.trim() || "执行 agy usage --json 失败",
      };
    }

    const parsed = parseAgyUsagePayload(rawCandidate);
    if (!parsed.ok) {
      return {
        ok: false,
        active: ctx.active,
        roles: ctx.roles,
        command: ctx.command,
        fetchedAt: new Date().toISOString(),
        groups: [],
        error: res.ok ? parsed.error : res.error || parsed.error,
      };
    }

    const snapshot: AgyUsageSnapshot = {
      ok: true,
      active: ctx.active,
      roles: ctx.roles,
      command: ctx.command,
      fetchedAt: new Date().toISOString(),
      ...(parsed.description ? { description: parsed.description } : {}),
      groups: parsed.groups,
      ...(parsed.rawText ? { rawText: parsed.rawText } : {}),
    };

    if (useCache) {
      usageCache.set(cacheKey, {
        snapshot,
        expiresAtMs: Date.now() + USAGE_CACHE_TTL_MS,
      });
    }
    return snapshot;
  };

  if (!useCache) {
    return runQuery();
  }

  const promise = runQuery().finally(() => {
    inFlightQueries.delete(cacheKey);
  });
  inFlightQueries.set(cacheKey, promise);
  return promise;
}

function formatResetTime(resetTime: string | null, timezone?: string): string {
  if (!resetTime) return "满额";
  const date = new Date(resetTime);
  if (Number.isNaN(date.getTime())) return resetTime;

  const formatWithZone = (tz?: string) =>
    new Intl.DateTimeFormat("zh-CN", {
      ...(tz ? { timeZone: tz } : {}),
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);

  try {
    return formatWithZone(timezone);
  } catch {
    try {
      return formatWithZone("UTC") + " UTC";
    } catch {
      return resetTime;
    }
  }
}

function formatBucketWindowLabel(bucket: AgyUsageBucket): string {
  if (bucket.window === "5h") return "5小时剩余";
  if (bucket.window === "weekly") return "每周剩余";
  return bucket.name;
}

function formatRolesLabel(roles: readonly AgyUsageRole[]): string {
  if (roles.length === 0) return "手动查询";
  return roles.map((r) => (r === "persona" ? "Persona" : "Worker")).join(" / ");
}

export function formatAgyUsageMarkdown(
  snapshot: AgyUsageSnapshot,
  timezone?: string,
): string {
  if (!snapshot.active && !snapshot.ok) {
    return "当前未将 Antigravity (`agy`) 配置为 Persona 或 Worker。如需强制查询本地 `agy` 账号额度，请发送 `/usage force`。";
  }

  if (!snapshot.ok) {
    return `⚠️ 查询 Antigravity (agy) 额度失败：${snapshot.error || "未知错误"}`;
  }

  const lines: string[] = [
    `📊 Antigravity (agy) 额度用量 · ${formatRolesLabel(snapshot.roles)}`,
  ];

  if (snapshot.groups.length === 0) {
    lines.push("暂无分组额度数据。");
    return lines.join("\n");
  }

  for (const group of snapshot.groups) {
    lines.push("");
    lines.push(`**${group.name}**`);
    for (const bucket of group.buckets) {
      const label = formatBucketWindowLabel(bucket);
      const resetLabel = formatResetTime(bucket.resetTime, timezone);
      const suffix = bucket.resetTime ? `重置 ${resetLabel}` : resetLabel;
      lines.push(`- ${label}：**${bucket.remainingPercent}%**（${suffix}）`);
    }
  }

  return lines.join("\n");
}
