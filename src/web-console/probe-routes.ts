import type { IncomingMessage, ServerResponse } from "node:http";
import {
  resolveHindsightConfig,
  resolveMemoryEchoConfig,
  resolveMemoryProvider,
  resolvePersonaLoopConfig,
  resolveTavilySearchConfig,
  resolveWorkerExternalCliConfig,
  type HatoConfig,
} from "../config/app.js";
import { isAgyPersonaActive } from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import type { ModelsDevRegistry } from "../config/models-dev.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { readEnvMap } from "../config/store.js";
import { fetchUpstreamModels } from "../config/upstream-models.js";
import type { HatoRepository } from "../db/repo.js";
import {
  fetchTelegramUserProfiles,
  probeAdHocModel,
  probeMemoryService,
  probeModelSlot,
  probeQqGateway,
  probeTavilySearch,
  probeTelegramGateway,
  type TelegramUserProfileResult,
} from "../setup/probe.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import {
  EXTERNAL_CLI_BACKENDS,
  probeAllExternalClis,
  probeExternalCliModels,
  probePersonaAgyModels,
  type ExternalCliBackend,
  type ExternalCliProbeEntry,
  type PersonaAgyModelsProbeResult,
} from "../worker/cli-probe.js";
import { pruneCache, readJsonBody, sendJson } from "./http-utils.js";

const RUNTIME_SETTING_WORKER_CLI_PROBES = "console.worker_cli_probes_cache";
const RUNTIME_SETTING_PERSONA_AGY_MODELS = "console.persona_agy_models_cache";

export interface ProbeRoutesState {
  cachedCliProbes: ExternalCliProbeEntry[] | null;
  cliProbeInFlight: Promise<ExternalCliProbeEntry[]> | null;
  cachedPersonaAgyModels: { command: string; result: PersonaAgyModelsProbeResult } | null;
  personaAgyModelsInFlight: Promise<PersonaAgyModelsProbeResult> | null;
  tgProfileCache: Map<string, { expiresAt: number; profile: TelegramUserProfileResult }>;
}

export function createProbeRoutesState(): ProbeRoutesState {
  return {
    cachedCliProbes: null,
    cliProbeInFlight: null,
    cachedPersonaAgyModels: null,
    personaAgyModelsInFlight: null,
    tgProfileCache: new Map(),
  };
}

export interface ProbeRoutesDeps {
  envPath: string;
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getProxyRouter: () => ScopedProxyRouter;
  getRepo: () => HatoRepository;
  modelsDevRegistry: ModelsDevRegistry;
  probeExternalClis?: (config: HatoConfig) => Promise<ExternalCliProbeEntry[]>;
}

function checkApiKeyEnvOriginAllowed(
  registry: ModelRegistry,
  api: string,
  apiKeyEnv: string,
  apiKeyOverride: string | undefined,
  targetBaseUrl: string,
): { ok: true } | { ok: false; status: number; error: string } {
  if (api === "hato-faux-api" || apiKeyOverride || !apiKeyEnv) {
    return { ok: true };
  }
  const providers = registry.listProviders();
  const fileConfig = registry.getFileConfig();
  const matchingProviders = providers.filter((p) => p.apiKeyEnv === apiKeyEnv);
  let targetOrigin: string;
  try {
    targetOrigin = new URL(targetBaseUrl).origin;
  } catch {
    return { ok: false, status: 400, error: "无效的 Base URL" };
  }
  for (const p of matchingProviders) {
    const provCfg = fileConfig.providers[p.slug];
    const candidateUrls = [
      p.baseUrl,
      ...(provCfg?.models.map((m) => m.base_url).filter((u): u is string => Boolean(u)) ?? []),
    ];
    for (const candidate of candidateUrls) {
      try {
        if (new URL(candidate).origin === targetOrigin) {
          return { ok: true };
        }
      } catch {
        // ignore invalid stored URL
      }
    }
  }
  return {
    ok: false,
    status: 403,
    error:
      "出于安全限制，未显式传入 API Key 时仅允许将已配置供应商的密钥变量发往其已保存的 Base URL 源站。",
  };
}

function toStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([k, v]) => k.trim().length > 0 && v !== undefined && v !== null)
    .map(([k, v]) => [k, String(v)] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export async function handleProbe(
  deps: ProbeRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as { target?: unknown };
  const target = typeof body.target === "string" ? body.target : "all";
  const hato = deps.getConfig();
  const proxyRouter = deps.getProxyRouter();
  const modelRegistry = deps.getModelRegistry();
  const envMap = readEnvMap(deps.envPath);

  const results: Record<string, unknown> = {};

  if (target === "all" || target === "telegram") {
    if (!hato.gateway.telegram.enabled) {
      results.telegram = {
        ok: false,
        skipped: true,
        latencyMs: 0,
        message: "Telegram 网关未启用",
      };
    } else {
      const botToken =
        envMap[hato.gateway.telegram.bot_token_env]?.trim() ||
        process.env[hato.gateway.telegram.bot_token_env]?.trim() ||
        "";
      const tgRes = await probeTelegramGateway({
        baseUrl: hato.gateway.telegram.base_url,
        botToken,
        proxyRouter,
      });
      results.telegram = {
        ...tgRes,
        message: tgRes.ok
          ? `Telegram Bot${tgRes.username ? ` @${tgRes.username}` : ""} 连接正常`
          : tgRes.error ?? "Telegram 连接失败",
      };
    }
  }

  if (target === "all" || target === "qq") {
    if (!hato.gateway.qq.enabled) {
      results.qq = {
        ok: false,
        skipped: true,
        latencyMs: 0,
        message: "QQ 网关未启用",
      };
    } else {
      const clientSecret =
        envMap[hato.gateway.qq.client_secret_env]?.trim() ||
        process.env[hato.gateway.qq.client_secret_env]?.trim() ||
        "";
      const qqRes = await probeQqGateway({
        baseUrl: hato.gateway.qq.base_url,
        appId: hato.gateway.qq.app_id,
        clientSecret,
        proxyRouter,
      });
      results.qq = {
        ...qqRes,
        message: qqRes.ok
          ? "QQ App Access Token 与官方网关可达"
          : qqRes.error ?? "QQ 网关连接失败",
      };
    }
  }

  if (target === "persona") {
    if (isAgyPersonaActive(hato)) {
      const loopCfg = resolvePersonaLoopConfig(hato);
      const startedAt = Date.now();
      const agyProbe = await probePersonaAgyModels(hato, {
        proxyEnv: proxyRouter.getWorkerProxyEnv("llm-calling"),
      });
      results.persona = {
        ok: agyProbe.installed && !agyProbe.error,
        slot: "persona",
        target: `agy/${loopCfg.agy.model}`,
        providerSlug: "agy",
        api: "agy-acp",
        baseUrl: agyProbe.resolvedPath ?? "",
        apiKeyEnv: "",
        latencyMs: Date.now() - startedAt,
        proxy: proxyRouter.resolveScope("llm-calling"),
        ...(agyProbe.installed && !agyProbe.error
          ? { replyPreview: `ACP CLI 就绪 (models=${agyProbe.models.length})` }
          : { error: agyProbe.error ?? `未检测到 ${agyProbe.command}` }),
      };
    } else {
      results.persona = await probeModelSlot({
        slot: "persona",
        modelRegistry,
        proxyRouter,
        envOverrides: envMap,
      });
    }
  }

  if (target === "all" || target === "tavily") {
    const searchCfg = resolveTavilySearchConfig(hato);
    const apiKey =
      envMap[searchCfg.apiKeyEnv]?.trim() || process.env[searchCfg.apiKeyEnv]?.trim() || "";
    const tavilyRes = await probeTavilySearch({
      config: searchCfg,
      proxyRouter,
      apiKey,
    });
    results.tavily = {
      ...tavilyRes,
      message: tavilyRes.ok
        ? `Tavily 搜索正常（返回 ${tavilyRes.resultCount ?? 0} 条）`
        : tavilyRes.error ?? "Tavily 连接失败",
    };
  }

  if (target === "all" || target === "memory") {
    const provider = resolveMemoryProvider(hato);
    const memoryEcho = resolveMemoryEchoConfig(hato);
    const hindsightCfg = resolveHindsightConfig(hato);
    const activeEnvName = provider === "hindsight" ? hindsightCfg.apiKeyEnv : memoryEcho.apiKeyEnv;
    const apiKey =
      (activeEnvName ? envMap[activeEnvName]?.trim() || process.env[activeEnvName]?.trim() : "") ||
      "";
    const memRes = await probeMemoryService({
      provider,
      memoryEcho,
      hindsight: hato.memory.hindsight,
      proxyRouter,
      apiKey,
    });
    results.memory = {
      ...memRes,
      message: memRes.ok
        ? memRes.provider === "hindsight"
          ? `Hindsight 服务连接正常 (${memRes.baseUrl})`
          : `MemoryEcho 连接正常${typeof memRes.vaultCount === "number" ? `（${memRes.vaultCount} 个 Vault）` : ""}`
        : memRes.error ?? "记忆服务连接失败",
    };
  }

  if (target === "all" || target === "models_dev") {
    const mdRes = await deps.modelsDevRegistry.probe();
    results.models_dev = {
      ok: mdRes.ok,
      latencyMs: mdRes.latencyMs,
      ...(mdRes.ok ? { modelCount: mdRes.modelCount, providerCount: mdRes.providerCount } : {}),
      message: mdRes.ok
        ? `models.dev 可达（${mdRes.modelCount} 个模型 / ${mdRes.providerCount} 个供应商）`
        : mdRes.error ?? "models.dev 连接失败",
    };
  }

  sendJson(res, 200, { ok: true, results });
}

export async function handleTelegramUsersLookup(
  deps: Pick<ProbeRoutesDeps, "envPath" | "getConfig" | "getProxyRouter">,
  state: ProbeRoutesState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req).catch(() => ({}))) as {
    userIds?: unknown;
    refresh?: unknown;
  };
  const hato = deps.getConfig();
  const refresh = body.refresh === true;
  const rawIds = Array.isArray(body.userIds)
    ? body.userIds.filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    : hato.owner.channels.tg.user_ids;

  const cleanIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawIds) {
    const id = String(raw).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cleanIds.push(id);
    if (cleanIds.length >= 25) break;
  }

  const baseUrl = hato.gateway.telegram.base_url.replace(/\/+$/, "");
  const envMap = readEnvMap(deps.envPath);
  const botToken =
    envMap[hato.gateway.telegram.bot_token_env]?.trim() ||
    process.env[hato.gateway.telegram.bot_token_env]?.trim() ||
    "";

  const now = Date.now();
  const resultsById = new Map<string, TelegramUserProfileResult>();
  const missingIds: string[] = [];

  for (const id of cleanIds) {
    const cacheKey = `${baseUrl}::${id}`;
    const cached = !refresh ? state.tgProfileCache.get(cacheKey) : undefined;
    if (cached && cached.expiresAt > now) {
      resultsById.set(id, cached.profile);
    } else {
      missingIds.push(id);
    }
  }

  if (missingIds.length > 0) {
    const fetched = await fetchTelegramUserProfiles({
      baseUrl,
      botToken,
      userIds: missingIds,
      proxyRouter: deps.getProxyRouter(),
    });
    const ttlMs = 5 * 60_000;
    pruneCache(state.tgProfileCache);
    for (const profile of fetched) {
      resultsById.set(profile.id, profile);
      if (profile.ok) {
        state.tgProfileCache.set(`${baseUrl}::${profile.id}`, {
          expiresAt: Date.now() + ttlMs,
          profile,
        });
      }
    }
  }

  const profiles = cleanIds
    .map((id) => resultsById.get(id))
    .filter((p): p is TelegramUserProfileResult => Boolean(p));
  sendJson(res, 200, { ok: true, profiles });
}

export async function handleFetchUpstreamModels(
  deps: Pick<ProbeRoutesDeps, "envPath" | "getModelRegistry" | "getProxyRouter" | "modelsDevRegistry">,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as {
    providerSlug?: unknown;
    api?: unknown;
    baseUrl?: unknown;
    apiKeyEnv?: unknown;
    apiKeyOverride?: unknown;
    providerHeaders?: unknown;
  };

  const providerSlug = typeof body.providerSlug === "string" ? body.providerSlug.trim() : "";
  const api = typeof body.api === "string" ? body.api.trim() : "";
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  const apiKeyEnv = typeof body.apiKeyEnv === "string" ? body.apiKeyEnv.trim() : "";
  const apiKeyOverride = typeof body.apiKeyOverride === "string" ? body.apiKeyOverride.trim() : undefined;

  if (!providerSlug || !api || !baseUrl) {
    sendJson(res, 400, { ok: false, error: "拉取上游模型需要提供供应商名称、协议与 Base URL" });
    return;
  }

  const originCheck = checkApiKeyEnvOriginAllowed(
    deps.getModelRegistry(),
    api,
    apiKeyEnv,
    apiKeyOverride,
    baseUrl,
  );
  if (!originCheck.ok) {
    sendJson(res, originCheck.status, { ok: false, error: originCheck.error });
    return;
  }

  const envOverrides = readEnvMap(deps.envPath);
  const effectiveApiKey =
    apiKeyOverride ||
    (apiKeyEnv ? envOverrides[apiKeyEnv] || process.env[apiKeyEnv] : undefined);

  try {
    const result = await fetchUpstreamModels({
      providerSlug,
      api,
      baseUrl,
      apiKey: effectiveApiKey,
      providerHeaders: toStringMap(body.providerHeaders),
      proxyRouter: deps.getProxyRouter(),
    });
    const enriched = result.models.map((item) => {
      const matched = deps.modelsDevRegistry.matchModelFromCache(item.id, {
        providerSlug,
        api,
      });
      return matched ? { ...item, modelsDev: matched } : item;
    });
    sendJson(res, 200, {
      ok: true,
      models: enriched,
      fetchedFrom: result.fetchedFrom,
      latencyMs: result.latencyMs,
    });
  } catch (err) {
    sendJson(res, 502, { ok: false, error: summarizeError(err) });
  }
}

export async function handleTestModel(
  deps: Pick<ProbeRoutesDeps, "envPath" | "getModelRegistry" | "getProxyRouter">,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as {
    providerSlug?: unknown;
    api?: unknown;
    baseUrl?: unknown;
    apiKeyEnv?: unknown;
    apiKeyOverride?: unknown;
    providerHeaders?: unknown;
    providerCompat?: unknown;
    model?: {
      id?: unknown;
      name?: unknown;
      api?: unknown;
      base_url?: unknown;
      headers?: unknown;
      reasoning?: unknown;
      input?: unknown;
      context_window?: unknown;
      max_tokens?: unknown;
      compat?: unknown;
    };
  };

  const providerSlug = typeof body.providerSlug === "string" ? body.providerSlug.trim() : "";
  const api = typeof body.api === "string" ? body.api.trim() : "";
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  const apiKeyEnv = typeof body.apiKeyEnv === "string" ? body.apiKeyEnv.trim() : "";
  const apiKeyOverride = typeof body.apiKeyOverride === "string" ? body.apiKeyOverride.trim() : undefined;
  const modelId = typeof body.model?.id === "string" ? body.model.id.trim() : "";

  if (!providerSlug || !modelId || !api || !baseUrl) {
    sendJson(res, 400, { ok: false, error: "测试模型需要提供供应商名称、协议、Base URL 与模型 ID" });
    return;
  }

  // Guard against exfiltrating arbitrary env secrets to attacker-controlled baseUrls.
  const effectiveTestBaseUrl =
    (typeof body.model?.base_url === "string" && body.model.base_url.trim()) || baseUrl;
  const originCheck = checkApiKeyEnvOriginAllowed(
    deps.getModelRegistry(),
    api,
    apiKeyEnv,
    apiKeyOverride,
    effectiveTestBaseUrl,
  );
  if (!originCheck.ok) {
    sendJson(res, originCheck.status, { ok: false, error: originCheck.error });
    return;
  }

  const toPlainRecord = (val: unknown): Record<string, unknown> | undefined =>
    val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : undefined;

  const result = await probeAdHocModel({
    providerSlug,
    api,
    baseUrl,
    apiKeyEnv,
    apiKeyOverride,
    providerHeaders: toStringMap(body.providerHeaders),
    providerCompat: toPlainRecord(body.providerCompat),
    model: {
      id: modelId,
      name: typeof body.model?.name === "string" ? body.model.name.trim() : undefined,
      api: typeof body.model?.api === "string" ? body.model.api.trim() : undefined,
      base_url: typeof body.model?.base_url === "string" ? body.model.base_url.trim() : undefined,
      headers: toStringMap(body.model?.headers),
      reasoning: typeof body.model?.reasoning === "boolean" ? body.model.reasoning : undefined,
      input: Array.isArray(body.model?.input)
        ? (body.model.input.filter((x) => x === "text" || x === "image") as Array<"text" | "image">)
        : undefined,
      context_window:
        typeof body.model?.context_window === "number" ? body.model.context_window : undefined,
      max_tokens: typeof body.model?.max_tokens === "number" ? body.model.max_tokens : undefined,
      compat: toPlainRecord(body.model?.compat),
    },
    modelRegistry: deps.getModelRegistry(),
    proxyRouter: deps.getProxyRouter(),
    envOverrides: readEnvMap(deps.envPath),
  });

  if (!result.ok) {
    logWarn(
      "LLM",
      `[TEST] ${result.target} (${result.api}) failed in ${result.latencyMs}ms: ${result.error ?? "unknown error"}`,
    );
  }

  sendJson(res, 200, { ok: true, result });
}

export async function handleWorkerCliProbe(
  deps: Pick<ProbeRoutesDeps, "getConfig" | "getRepo" | "probeExternalClis">,
  state: ProbeRoutesState,
  method: string,
  parsedUrl: URL,
  res: ServerResponse,
): Promise<void> {
  const config = deps.getConfig();
  const forceRefresh = method === "POST" || parsedUrl.searchParams.get("refresh") === "1";
  const repo = deps.getRepo?.();
  if (!forceRefresh && !state.cachedCliProbes) {
    try {
      const persisted = repo?.getRuntimeSetting?.<ExternalCliProbeEntry[]>(
        RUNTIME_SETTING_WORKER_CLI_PROBES,
      );
      if (Array.isArray(persisted) && persisted.length > 0) {
        state.cachedCliProbes = persisted;
      }
    } catch {
      // ignore persisted cache read errors
    }
  }

  let probes: ExternalCliProbeEntry[];
  if (!forceRefresh && state.cachedCliProbes) {
    probes = state.cachedCliProbes;
  } else {
    const probeFn = deps.probeExternalClis ?? probeAllExternalClis;
    const run =
      !forceRefresh && state.cliProbeInFlight
        ? state.cliProbeInFlight
        : probeFn(config).then((result) => {
            state.cachedCliProbes = result;
            try {
              repo?.setRuntimeSetting?.(RUNTIME_SETTING_WORKER_CLI_PROBES, result);
            } catch {
              // ignore persisted cache write errors
            }
            return result;
          });
    state.cliProbeInFlight = run;
    try {
      probes = await run;
    } finally {
      if (state.cliProbeInFlight === run) {
        state.cliProbeInFlight = null;
      }
    }
  }
  const resolved = resolveWorkerExternalCliConfig(config);
  sendJson(res, 200, {
    ok: true,
    hatoOnlyScope: true,
    permissionPreset: resolved.permissionPreset,
    probes,
  });
}

export async function handleWorkerCliModels(
  deps: Pick<ProbeRoutesDeps, "getConfig" | "getRepo">,
  state: ProbeRoutesState,
  url: URL,
  res: ServerResponse,
): Promise<void> {
  const rawBackend = url.searchParams.get("backend")?.trim() ?? "";
  if (!EXTERNAL_CLI_BACKENDS.includes(rawBackend as ExternalCliBackend)) {
    sendJson(res, 400, { ok: false, error: `不支持的后端: ${rawBackend || "(空)"}` });
    return;
  }
  const backend = rawBackend as ExternalCliBackend;
  const models = await probeExternalCliModels(backend, deps.getConfig());
  if (state.cachedCliProbes) {
    state.cachedCliProbes = state.cachedCliProbes.map((p) =>
      p.backend === backend ? { ...p, models } : p,
    );
    try {
      deps
        .getRepo?.()
        ?.setRuntimeSetting?.(RUNTIME_SETTING_WORKER_CLI_PROBES, state.cachedCliProbes);
    } catch {
      // ignore persisted cache write errors
    }
  }
  sendJson(res, 200, { ok: true, backend, models });
}

export async function handlePersonaAgyModels(
  deps: Pick<ProbeRoutesDeps, "getConfig" | "getProxyRouter" | "getRepo">,
  state: ProbeRoutesState,
  url: URL,
  res: ServerResponse,
): Promise<void> {
  const config = deps.getConfig();
  const loopCfg = resolvePersonaLoopConfig(config);
  const forceRefresh = url.searchParams.get("refresh") === "1";
  const repo = deps.getRepo?.();
  if (!forceRefresh && !state.cachedPersonaAgyModels) {
    try {
      const persisted = repo?.getRuntimeSetting?.<{
        command: string;
        result: PersonaAgyModelsProbeResult;
      }>(RUNTIME_SETTING_PERSONA_AGY_MODELS);
      if (persisted?.result && persisted.command === loopCfg.agy.command) {
        state.cachedPersonaAgyModels = persisted;
      }
    } catch {
      // ignore persisted cache read errors
    }
  }

  let result: PersonaAgyModelsProbeResult;
  if (
    !forceRefresh &&
    state.cachedPersonaAgyModels &&
    state.cachedPersonaAgyModels.command === loopCfg.agy.command
  ) {
    result = state.cachedPersonaAgyModels.result;
  } else {
    const proxyEnv = deps.getProxyRouter?.().getWorkerProxyEnv("llm-calling");
    const run =
      !forceRefresh && state.personaAgyModelsInFlight
        ? state.personaAgyModelsInFlight
        : probePersonaAgyModels(config, { proxyEnv }).then((probeRes) => {
            const payload = { command: loopCfg.agy.command, result: probeRes };
            state.cachedPersonaAgyModels = payload;
            try {
              repo?.setRuntimeSetting?.(RUNTIME_SETTING_PERSONA_AGY_MODELS, payload);
            } catch {
              // ignore persisted cache write errors
            }
            return probeRes;
          });
    state.personaAgyModelsInFlight = run;
    try {
      result = await run;
    } finally {
      if (state.personaAgyModelsInFlight === run) {
        state.personaAgyModelsInFlight = null;
      }
    }
  }
  sendJson(res, 200, { ok: true, ...result });
}
