import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveAgyUsageContext } from "../agy/usage.js";
import type { BrowserRuntime } from "../browser/runtime.js";
import { resolveMemoryProvider, resolvePersonaLoopConfig, type HatoConfig } from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ConfigMutationService } from "../config/mutation.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import {
  readEnvMap,
  resolveAllHomeBindings,
  resolvePlatformHomeBinding,
  unbindHomeChannel,
  type PlatformHomeBinding,
} from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import { QqOpenApiClient } from "../gateway/qq-client.js";
import type { HomeChannelPlatform, ProactiveChannelOption } from "../gateway/types.js";
import { fetchTelegramBotAvatar, probeTelegramGateway } from "../setup/probe.js";
import { pruneCache, readJsonBody, sendJson, type WebConsoleReloadResult } from "./http-utils.js";

export interface BotAvatarCacheEntry {
  expiresAt: number;
  avatarUrl?: string;
  username?: string;
  displayName?: string;
  botId?: string;
}

export interface HomeRoutesState {
  botAvatarCache: Map<string, BotAvatarCacheEntry>;
}

export function createHomeRoutesState(): HomeRoutesState {
  return {
    botAvatarCache: new Map(),
  };
}

export function invalidateBotProfileCache(state: HomeRoutesState, channel?: "tg" | "qq"): void {
  if (!channel) {
    state.botAvatarCache.clear();
    return;
  }
  for (const key of state.botAvatarCache.keys()) {
    if (key.startsWith(`${channel}:`)) {
      state.botAvatarCache.delete(key);
    }
  }
}

export interface HomeRoutesDeps {
  hatoConfigPath: string;
  envPath: string;
  startedAtMs: number;
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getProxyRouter: () => ScopedProxyRouter;
  getRepo: () => HatoRepository;
  getBrowserRuntime: () => BrowserRuntime;
  configMutation: ConfigMutationService<WebConsoleReloadResult>;
  reloadAll: () => Promise<WebConsoleReloadResult>;
  getGatewayStatus?: () => {
    telegram: { enabled: boolean; running: boolean; online: boolean; username?: string };
    qq: { enabled: boolean; running: boolean; online: boolean; sessionId?: string };
  };
  toggleGateway?: (channel: "tg" | "qq", enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  unbindHome?: (options: {
    channel: HomeChannelPlatform;
    clearChannelWhitelist?: boolean;
  }) => Promise<{
    ok: boolean;
    previousHome: PlatformHomeBinding;
    home: PlatformHomeBinding;
    clearedWhitelist: boolean;
    error?: string;
  }>;
  setProactiveChannel?: (proactiveChannel: ProactiveChannelOption) => Promise<{
    ok: boolean;
    proactiveChannel: ProactiveChannelOption;
    error?: string;
  }>;
}

export function buildHomeBindingsSnapshot(
  deps: Pick<HomeRoutesDeps, "getConfig" | "getRepo">,
  options?: { refresh?: boolean; refreshChannel?: HomeChannelPlatform },
) {
  const hato = deps.getConfig();
  const repo = deps.getRepo();

  const buildEntry = (channel: HomeChannelPlatform) => {
    const binding = resolvePlatformHomeBinding(channel, hato);
    if (
      !binding.bound &&
      options?.refresh &&
      (!options.refreshChannel || options.refreshChannel === channel)
    ) {
      repo.deleteHomePairingCode(channel);
    }
    const pairingInfo = binding.bound ? null : repo.getHomePairingCodeInfo(channel);
    return {
      channel,
      enabled: channel === "tg" ? hato.gateway.telegram.enabled : hato.gateway.qq.enabled,
      bound: binding.bound,
      targetId: binding.targetId,
      source: binding.source,
      whitelistCount:
        channel === "tg"
          ? hato.owner.channels.tg.user_ids.length
          : hato.owner.channels.qq.open_ids.length,
      pairing: pairingInfo
        ? {
            code: pairingInfo.code,
            command: `/sethome ${pairingInfo.code}`,
            expiresAt: pairingInfo.expiresAt,
          }
        : null,
    };
  };

  return {
    ok: true,
    proactiveChannel: hato.owner.proactive_channel,
    lastActiveChannel: repo.getLastActiveImChannel(hato.owner.canonical_user_id),
    platforms: {
      tg: buildEntry("tg"),
      qq: buildEntry("qq"),
    },
  };
}

export async function handleUnbindHome(
  deps: HomeRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as { channel?: unknown };
  const channel: HomeChannelPlatform | null =
    body.channel === "tg" ? "tg" : body.channel === "qq" ? "qq" : null;
  if (!channel) {
    sendJson(res, 400, { ok: false, error: "Invalid channel (expected 'tg' or 'qq')" });
    return;
  }
  const repo = deps.getRepo();

  if (deps.unbindHome) {
    const result = await deps.unbindHome({ channel, clearChannelWhitelist: true });
    if (!result.ok) {
      sendJson(res, 400, { ok: false, error: result.error ?? "解绑原 Home 失败" });
      return;
    }
    sendJson(res, 200, {
      ...buildHomeBindingsSnapshot(deps),
      channel,
      previousHome: result.previousHome,
      clearedWhitelist: result.clearedWhitelist,
    });
    return;
  }

  const { previousHome, clearedWhitelist } = await deps.configMutation.runExclusive(async () => {
    const hato = deps.getConfig();
    const resUnbind = unbindHomeChannel({
      channel,
      hatoConfigPath: deps.hatoConfigPath,
      repo,
      canonicalUserId: hato.owner.canonical_user_id,
      currentConfig: hato,
    });
    await deps.reloadAll();
    return resUnbind;
  });
  sendJson(res, 200, {
    ...buildHomeBindingsSnapshot(deps),
    channel,
    previousHome,
    clearedWhitelist,
  });
}

export async function handleSetProactiveChannel(
  deps: HomeRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as { proactiveChannel?: unknown };
  const proactiveChannel: ProactiveChannelOption | null =
    body.proactiveChannel === "tg" ||
    body.proactiveChannel === "qq" ||
    body.proactiveChannel === "last_active"
      ? body.proactiveChannel
      : null;
  if (!proactiveChannel) {
    sendJson(res, 400, {
      ok: false,
      error: "Invalid proactiveChannel (expected 'tg', 'qq', or 'last_active')",
    });
    return;
  }

  if (deps.setProactiveChannel) {
    const result = await deps.setProactiveChannel(proactiveChannel);
    if (!result.ok) {
      sendJson(res, 400, { ok: false, error: result.error ?? "更新默认推送渠道失败" });
      return;
    }
    sendJson(res, 200, buildHomeBindingsSnapshot(deps));
    return;
  }

  await deps.configMutation.patchHatoConfigAndReload(
    (base) => ({
      ...base,
      owner: {
        ...base.owner,
        proactive_channel: proactiveChannel,
      },
    }),
    { backup: true },
  );
  sendJson(res, 200, buildHomeBindingsSnapshot(deps));
}

export async function handleToggleGateway(
  deps: HomeRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as { channel?: unknown; enabled?: unknown };
  const channel = body.channel === "qq" ? "qq" : body.channel === "tg" ? "tg" : null;
  if (!channel || typeof body.enabled !== "boolean") {
    sendJson(res, 400, { ok: false, error: "Invalid channel or enabled flag" });
    return;
  }
  if (!deps.toggleGateway) {
    sendJson(res, 501, { ok: false, error: "Gateway toggle handler is not configured" });
    return;
  }
  const result = await deps.toggleGateway(channel, body.enabled);
  if (!result.ok) {
    sendJson(res, 400, { ok: false, error: result.error ?? "Failed to toggle gateway" });
    return;
  }
  sendJson(res, 200, { ok: true, channel, enabled: body.enabled });
}

async function resolveBotProfile(
  deps: Pick<HomeRoutesDeps, "envPath" | "getProxyRouter">,
  state: HomeRoutesState,
  channel: "tg" | "qq",
  hato: HatoConfig,
): Promise<{ avatarUrl?: string; username?: string; displayName?: string; botId?: string }> {
  const cacheKey =
    channel === "tg"
      ? `tg:${hato.gateway.telegram.base_url}:${hato.gateway.telegram.bot_token_env}`
      : `qq:${hato.gateway.qq.base_url}:${hato.gateway.qq.app_id}`;
  const cached = state.botAvatarCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      avatarUrl: cached.avatarUrl,
      username: cached.username,
      displayName: cached.displayName,
      botId: cached.botId,
    };
  }

  const envMap = readEnvMap(deps.envPath);
  const proxyRouter = deps.getProxyRouter();
  let avatarUrl: string | undefined;
  let username: string | undefined;
  let displayName: string | undefined;
  let botId: string | undefined;

  try {
    if (channel === "tg" && hato.gateway.telegram.enabled) {
      const botToken =
        envMap[hato.gateway.telegram.bot_token_env]?.trim() ||
        process.env[hato.gateway.telegram.bot_token_env]?.trim() ||
        "";
      if (botToken) {
        const me = await probeTelegramGateway({
          baseUrl: hato.gateway.telegram.base_url,
          botToken,
          proxyRouter,
          timeoutMs: 6000,
        });
        if (me.ok) {
          username = me.username || undefined;
          displayName = me.firstName?.trim() || undefined;
          if (me.botId) {
            botId = String(me.botId);
            avatarUrl = await fetchTelegramBotAvatar({
              baseUrl: hato.gateway.telegram.base_url,
              botToken,
              botId: me.botId,
              proxyRouter,
              timeoutMs: 12_000,
            });
          }
        }
      }
    } else if (channel === "qq" && hato.gateway.qq.enabled && hato.gateway.qq.app_id.trim()) {
      const clientSecret =
        envMap[hato.gateway.qq.client_secret_env]?.trim() ||
        process.env[hato.gateway.qq.client_secret_env]?.trim() ||
        "";
      if (clientSecret) {
        const client = new QqOpenApiClient({
          baseUrl: hato.gateway.qq.base_url,
          appId: hato.gateway.qq.app_id.trim(),
          clientSecret,
          proxyRouter,
        });
        const me = await client.getMe();
        avatarUrl = me.avatar || undefined;
        username = me.username?.trim() || undefined;
        botId = me.id?.trim() || hato.gateway.qq.app_id.trim();
      }
    }
  } catch {
    avatarUrl = undefined;
    username = undefined;
    displayName = undefined;
    botId = undefined;
  }

  pruneCache(state.botAvatarCache);
  state.botAvatarCache.set(cacheKey, {
    expiresAt: Date.now() + (avatarUrl || username || displayName ? 10 * 60_000 : 15_000),
    avatarUrl,
    username,
    displayName,
    botId,
  });
  return { avatarUrl, username, displayName, botId };
}

export async function handleGetOverview(
  deps: HomeRoutesDeps,
  state: HomeRoutesState,
  res: ServerResponse,
): Promise<void> {
  const hato = deps.getConfig();
  const repo = deps.getRepo();
  const registry = deps.getModelRegistry();
  const canonicalUserId = hato.owner.canonical_user_id;
  const dbStats = repo.getOverviewStats(canonicalUserId);

  const gwStatus = deps.getGatewayStatus?.() ?? {
    telegram: {
      enabled: hato.gateway.telegram.enabled,
      running: false,
      online: false,
    },
    qq: {
      enabled: hato.gateway.qq.enabled,
      running: false,
      online: false,
    },
  };

  const [tgProfile, qqProfile] = await Promise.all([
    resolveBotProfile(deps, state, "tg", hato),
    resolveBotProfile(deps, state, "qq", hato),
  ]);

  const slots = registry.listSlots();
  const personaTarget = slots.find((s) => s.slot === "persona")?.target ?? "";
  const routerTarget = slots.find((s) => s.slot === "router")?.target ?? "";
  const personaLoopCfg = resolvePersonaLoopConfig(hato);
  const effectivePersonaModel =
    personaLoopCfg.loop === "agy" ? `agy / ${personaLoopCfg.agy.model}` : personaTarget;
  const homes = {
    ...resolveAllHomeBindings(hato),
    lastActiveChannel: repo.getLastActiveImChannel(hato.owner.canonical_user_id),
  };

  sendJson(res, 200, {
    ok: true,
    uptimeSec: Math.round((Date.now() - deps.startedAtMs) / 1000),
    homes,
    gateways: {
      telegram: {
        ...gwStatus.telegram,
        username: gwStatus.telegram.username || tgProfile.username,
        displayName: tgProfile.displayName,
        botId: tgProfile.botId,
        avatarUrl: tgProfile.avatarUrl,
        whitelistCount: hato.owner.channels.tg.user_ids.length,
      },
      qq: {
        ...gwStatus.qq,
        username: qqProfile.username,
        botId: qqProfile.botId || hato.gateway.qq.app_id.trim() || undefined,
        avatarUrl: qqProfile.avatarUrl,
        whitelistCount: hato.owner.channels.qq.open_ids.length,
      },
    },
    ...dbStats,
    runtime: {
      personaModel: effectivePersonaModel,
      personaLoop: personaLoopCfg.loop,
      routerModel: routerTarget,
      workerBackend: hato.worker.default_backend,
      workerRoutingMode: hato.worker.routing_mode ?? "smart",
      memoryProvider: resolveMemoryProvider(hato),
      pendingTakeover: deps.getBrowserRuntime().isPendingTakeover(),
      agyActive: resolveAgyUsageContext(hato).active,
      agyRoles: resolveAgyUsageContext(hato).roles,
    },
  });
}

export function handleListSessions(
  deps: Pick<HomeRoutesDeps, "getConfig" | "getRepo">,
  res: ServerResponse,
): void {
  const hato = deps.getConfig();
  const repo = deps.getRepo();
  const sessions = repo.listChatSessions(hato.owner.canonical_user_id, 50);
  sendJson(res, 200, { ok: true, sessions });
}

export function handleChatMedia(
  deps: Pick<HomeRoutesDeps, "getConfig" | "getRepo">,
  parsedUrl: URL,
  res: ServerResponse,
): void {
  const msgId = parsedUrl.searchParams.get("msgId")?.trim() ?? "";
  const rawIdx = parsedUrl.searchParams.get("index") ?? "";
  const index = Number.parseInt(rawIdx, 10);
  if (!msgId || !Number.isInteger(index) || index < 0) {
    sendJson(res, 400, { ok: false, error: "Invalid media query parameters" });
    return;
  }
  const uid = deps.getConfig().owner.canonical_user_id;
  const msg = deps.getRepo().getRawMessageById(uid, msgId);
  const att = msg?.attachments?.[index];
  if (
    !att ||
    (att.kind !== "image" && att.kind !== "sticker") ||
    typeof att.localPath !== "string" ||
    !att.localPath.trim() ||
    !existsSync(att.localPath)
  ) {
    sendJson(res, 404, { ok: false, error: "Media not found" });
    return;
  }
  const lowerPath = att.localPath.toLowerCase();
  const fallbackMime = lowerPath.endsWith(".webp")
    ? "image/webp"
    : lowerPath.endsWith(".png")
      ? "image/png"
      : lowerPath.endsWith(".jpg") || lowerPath.endsWith(".jpeg")
        ? "image/jpeg"
        : lowerPath.endsWith(".gif")
          ? "image/gif"
          : "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": att.mimeType || fallbackMime,
    "Cache-Control": "private, max-age=300",
  });
  res.end(readFileSync(att.localPath));
}
