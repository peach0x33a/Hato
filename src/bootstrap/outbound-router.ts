import type { HatoConfig } from "../config/app.js";
import { resolvePlatformHomeBinding } from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import { resolveImOutboundTarget } from "../dispatch/proactive-care.js";
import type { QqAdapter } from "../gateway/qq.js";
import type { TelegramAdapter } from "../gateway/tg.js";
import type { ChannelAdapter, ChannelName } from "../gateway/types.js";

export interface OutboundTarget {
  channel: "tg" | "qq";
  adapter: ChannelAdapter;
  targetId: string;
}

export interface OutboundRouterDeps {
  getConfig: () => HatoConfig;
  getTelegramAdapter: () => TelegramAdapter | null;
  getQqAdapter: () => QqAdapter | null;
  repo: HatoRepository;
}

export interface OutboundRouter {
  resolveTgTarget(): string | null;
  resolveQqTarget(): string | null;
  resolveStrictOutboundTarget(channel: "tg" | "qq"): OutboundTarget | null;
  resolveOutboundTarget(preferredChannel?: ChannelName | "last_active"): OutboundTarget | null;
}

/**
 * Resolves strict and fallback IM outbound delivery targets across Telegram and QQ.
 */
export function createOutboundRouter(deps: OutboundRouterDeps): OutboundRouter {
  const resolveTgTarget = (): string | null =>
    resolvePlatformHomeBinding("tg", deps.getConfig()).targetId;

  const resolveQqTarget = (): string | null =>
    resolvePlatformHomeBinding("qq", deps.getConfig()).targetId;

  const resolveStrictOutboundTarget = (channel: "tg" | "qq"): OutboundTarget | null => {
    if (channel === "qq") {
      const qqAdapter = deps.getQqAdapter();
      const qqTargetId = resolveQqTarget();
      return qqAdapter && qqTargetId ? { channel: "qq", adapter: qqAdapter, targetId: qqTargetId } : null;
    }
    const tgAdapter = deps.getTelegramAdapter();
    const tgTargetId = resolveTgTarget();
    return tgAdapter && tgTargetId ? { channel: "tg", adapter: tgAdapter, targetId: tgTargetId } : null;
  };

  const resolveOutboundTarget = (
    preferredChannel?: ChannelName | "last_active",
  ): OutboundTarget | null => {
    const hatoConfig = deps.getConfig();
    const qqAdapter = deps.getQqAdapter();
    const tgAdapter = deps.getTelegramAdapter();
    return resolveImOutboundTarget({
      preferredChannel,
      hatoConfig,
      lastActiveImChannel: deps.repo.getLastActiveImChannel(hatoConfig.owner.canonical_user_id),
      tg: { adapter: tgAdapter, targetId: resolveTgTarget() },
      qq: {
        adapter: qqAdapter,
        targetId: resolveQqTarget(),
        online: qqAdapter?.getStatus().online ?? false,
      },
    });
  };

  return {
    resolveTgTarget,
    resolveQqTarget,
    resolveStrictOutboundTarget,
    resolveOutboundTarget,
  };
}
