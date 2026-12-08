import { existsSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { queryAgyUsage } from "../agy/usage.js";
import type { BrowserRuntime } from "../browser/runtime.js";
import {
  resolveUpdatesConfig,
  resolveWebConsoleConfig,
  type HatoConfig,
} from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository } from "../db/repo.js";
import {
  computeTurnCostUsd,
  parseSinceSpec,
  summarizeTurnTraces,
  type ModelCostRates,
} from "../stats/metrics.js";
import { getRuntimeLogs } from "../utils/logger.js";
import {
  HATO_GITHUB_URL,
  checkForUpdates,
  getCachedUpdateStatus,
  readCurrentHatoVersion,
} from "../utils/update-check.js";
import { consoleAuthPolicy, sendJson } from "./http-utils.js";

export interface StatsRoutesDeps {
  startedAtMs: number;
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getProxyRouter: () => ScopedProxyRouter;
  getRepo: () => HatoRepository;
  getBrowserRuntime: () => BrowserRuntime;
  getBoundAddress: () => { host: string; port: number } | null;
}

export function handleHealth(
  deps: Pick<StatsRoutesDeps, "startedAtMs" | "getConfig" | "getProxyRouter" | "getBrowserRuntime" | "getBoundAddress">,
  boundHost: string,
  res: ServerResponse,
): void {
  const hato = deps.getConfig();
  const consoleCfg = resolveWebConsoleConfig(hato);
  const auth = consoleAuthPolicy(consoleCfg, boundHost);
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  let inDocker = existsSync("/.dockerenv");
  if (!inDocker) {
    try {
      if (existsSync("/proc/1/cgroup")) {
        const cgroup = readFileSync("/proc/1/cgroup", "utf8");
        inDocker = /(docker|containerd|kubepods|podman|lxc)/i.test(cgroup);
      }
    } catch {
      // ignore
    }
  }
  const updatesCfg = resolveUpdatesConfig(hato);
  const currentVersion = readCurrentHatoVersion();
  const cachedUpdate = updatesCfg.checkEnabled
    ? getCachedUpdateStatus({ channel: updatesCfg.channel })
    : null;
  if (
    updatesCfg.checkEnabled &&
    (!cachedUpdate ||
      Date.now() - cachedUpdate.checkedAtMs >= updatesCfg.checkIntervalHours * 3600 * 1000)
  ) {
    void checkForUpdates({
      channel: updatesCfg.channel,
      ttlHours: updatesCfg.checkIntervalHours,
      fetchFn: deps.getProxyRouter().createScopedFetch("updates.github"),
    }).catch(() => undefined);
  }
  sendJson(res, 200, {
    ok: true,
    version: currentVersion,
    githubUrl: HATO_GITHUB_URL,
    update: cachedUpdate
      ? {
          channel: cachedUpdate.channel,
          hasUpdate: cachedUpdate.hasUpdate,
          latestTag: cachedUpdate.latestTag,
          releaseUrl: cachedUpdate.releaseUrl,
        }
      : {
          channel: updatesCfg.channel,
          hasUpdate: false,
          latestTag: null,
          releaseUrl: `${HATO_GITHUB_URL}/releases`,
        },
    uptimeSec: Math.round((Date.now() - deps.startedAtMs) / 1000),
    telegramEnabled: hato.gateway.telegram.enabled,
    pendingTakeover: deps.getBrowserRuntime().isPendingTakeover(),
    authRequired: auth.required,
    unauthenticatedPublicBind: false,
    runtime: {
      isRoot,
      inDocker,
      showRootWarning: isRoot && !inDocker,
    },
    console: {
      host: boundHost,
      port: deps.getBoundAddress()?.port ?? consoleCfg.port,
    },
  });
}

export async function handleAgyUsage(
  deps: Pick<StatsRoutesDeps, "getConfig">,
  url: URL,
  res: ServerResponse,
): Promise<void> {
  const refreshRaw = url.searchParams.get("refresh")?.trim().toLowerCase();
  const forceRaw = url.searchParams.get("force")?.trim().toLowerCase();
  const refresh = refreshRaw === "1" || refreshRaw === "true";
  const force = forceRaw === "1" || forceRaw === "true";
  const snapshot = await queryAgyUsage(deps.getConfig(), { refresh, force });
  sendJson(res, 200, snapshot);
}

function buildCostResolver(
  registry: ModelRegistry,
): (provider: string, modelId: string) => ModelCostRates | undefined {
  const providers = registry.getFileConfig().providers;
  const byTarget = new Map<string, ModelCostRates>();
  const byModelId = new Map<string, ModelCostRates>();
  for (const [slug, prov] of Object.entries(providers)) {
    for (const m of prov.models) {
      if (!m.cost) continue;
      byTarget.set(`${slug}/${m.id}`, m.cost);
      if (!byModelId.has(m.id)) {
        byModelId.set(m.id, m.cost);
      }
    }
  }
  return (provider: string, modelId: string) =>
    byTarget.get(`${provider}/${modelId}`) ?? byModelId.get(modelId);
}

export function handleStatics(
  deps: Pick<StatsRoutesDeps, "getConfig" | "getRepo" | "getModelRegistry">,
  url: URL,
  res: ServerResponse,
): void {
  const repo = deps.getRepo();
  const uid = deps.getConfig().owner.canonical_user_id;
  const limitParam = Number(url.searchParams.get("limit") ?? "30");
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(200, limitParam) : 30;
  const slot = url.searchParams.get("slot")?.trim() || undefined;
  const sessionId = url.searchParams.get("sessionId")?.trim() || "";
  const sinceRaw = url.searchParams.get("since")?.trim();
  const scope = url.searchParams.get("scope")?.trim();
  const resolveCostRates = buildCostResolver(deps.getModelRegistry());

  const attachCost = <T extends Parameters<typeof computeTurnCostUsd>[0] & { provider: string; modelId: string }>(
    rows: readonly T[],
  ) =>
    rows.map((row) => {
      const rates = resolveCostRates(row.provider, row.modelId);
      return {
        ...row,
        costUsd: rates ? Number(computeTurnCostUsd(row, rates).costUsd.toFixed(6)) : null,
      };
    });

  if (sessionId) {
    const session = repo.getChatSession(sessionId);
    if (!session || session.canonicalUserId !== uid) {
      sendJson(res, 404, { ok: false, error: `未找到历史会话 ${sessionId}` });
      return;
    }
    const traces = repo.listTurnTraces({
      canonicalUserId: uid,
      limit,
      slot,
      sinceMs: session.startedAt,
      untilMs: session.endedAt,
    });
    const summary = summarizeTurnTraces(traces, resolveCostRates);
    sendJson(res, 200, { ok: true, session, summary, traces: attachCost(traces) });
    return;
  }

  const sinceMs = sinceRaw ? parseSinceSpec(sinceRaw) : undefined;
  const afterMs = scope === "history" ? undefined : repo.getSessionResetAt(uid) ?? undefined;

  const traces = repo.listTurnTraces({ canonicalUserId: uid, limit, slot, sinceMs, afterMs });
  const summary = summarizeTurnTraces(traces, resolveCostRates);
  sendJson(res, 200, { ok: true, summary, traces: attachCost(traces) });
}

export function handleGetLogs(parsedUrl: URL, res: ServerResponse): void {
  const rawLimit = Number(parsedUrl.searchParams.get("limit") ?? "300");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.floor(rawLimit))) : 300;
  const category = parsedUrl.searchParams.get("category") ?? undefined;
  const scope = parsedUrl.searchParams.get("scope") ?? undefined;
  const q = parsedUrl.searchParams.get("q") ?? undefined;
  sendJson(res, 200, { ok: true, logs: getRuntimeLogs({ limit, category, scope, q }) });
}
