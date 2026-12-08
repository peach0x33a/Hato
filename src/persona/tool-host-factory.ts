import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { HatoConfig } from "../config/app.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { getOptionalSecret } from "../config/secrets.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketCoordinator } from "../dispatch/coordinator.js";
import type { ConfirmationService } from "../gateway/confirmation.js";
import { QqOpenApiClient } from "../gateway/qq-client.js";
import type { ChannelAdapter } from "../gateway/types.js";
import type { NotebookService } from "../notebook/service.js";
import type { MarkdownImageRenderer } from "../render/markdown-image.js";
import { probeTelegramGateway, updateTelegramBotProfile } from "../setup/probe.js";
import type { StickerService } from "../stickers/service.js";
import type { StickerStore } from "../stickers/store.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import type { WebConsoleServer } from "../web-console/server.js";
import type { ImageGenJobRunner } from "./image-gen-runner.js";
import type {
  IPersonaRuntime,
  PersonaToolHost,
  SetModelSlotThinkingHandlerFn,
  StopTicketsHandlerFn,
} from "./runtime-interface.js";

export interface OutboundTarget {
  channel: "tg" | "qq";
  adapter: ChannelAdapter;
  targetId: string;
}

export interface PersonaToolHostFactoryDeps {
  getConfig: () => HatoConfig;
  getPersonaRuntime: () => IPersonaRuntime;
  getWebConsoleServer: () => WebConsoleServer | null;
  repo: HatoRepository;
  proxyRouter: ScopedProxyRouter;
  ticketCoordinator: TicketCoordinator;
  imageGenRunner: ImageGenJobRunner;
  stopTickets: StopTicketsHandlerFn;
  confirmationService: ConfirmationService;
  stickerStore: StickerStore;
  stickerService: StickerService;
  notebookService: NotebookService;
  markdownRenderer: MarkdownImageRenderer;
  reloadAll: () => Promise<void>;
  setModelSlotThinking?: SetModelSlotThinkingHandlerFn;
  resolveStrictOutboundTarget: (channel: "tg" | "qq") => OutboundTarget | null;
  resolveOutboundTarget: (preferred?: "tg" | "qq" | "web") => OutboundTarget | null;
  narrationSentFilesByTarget: Map<string, Set<string>>;
}

/**
 * Builds the unified PersonaToolHost backed by Hato's gateway adapters, ticket coordinator,
 * confirmation service, sticker/notebook stores, and hot-reload hooks.
 */
export function createPersonaToolHost(deps: PersonaToolHostFactoryDeps): PersonaToolHost {
  return {
    delegate: (input) => deps.ticketCoordinator.enqueueDelegation(input),
    imageGen: (input) => deps.imageGenRunner.enqueue(input),
    stopTickets: deps.stopTickets,

    sensitiveFileConfirm: async (input) => {
      if (input.channel === "web") {
        return {
          ok: false,
          message: "Web Console 暂不支持直接发送文件附件，请在 Telegram 或 QQ 渠道触发。",
        };
      }
      const strictTarget = deps.resolveStrictOutboundTarget(input.channel);
      if (!strictTarget) {
        return {
          ok: false,
          message: `${input.channel.toUpperCase()} 网关未就绪或未绑定 owner，无法发起敏感文件发送确认。`,
        };
      }
      return deps.confirmationService.requestConfirm({
        canonicalUserId: input.canonicalUserId,
        channel: input.channel,
        kind: "send_env_file",
        briefTitle: `确认发送敏感文件: ${basename(input.path)}`,
        progressNote: "等待主人确认外发敏感 .env 文件",
        promptText: `请求外发敏感凭据文件：${input.path}（目标通道：${input.channel.toUpperCase()}）。请确认是否允许发送该 .env 文件。`,
        payload: {
          kind: "send_env_file",
          channel: input.channel,
          strictChannel: true,
          targetId: strictTarget.targetId,
          path: input.path,
          caption: input.caption,
          text: input.text,
        },
        returnMessage: `目标文件 ${basename(input.path)} 属于敏感 .env 凭据文件，已发送二次确认请求，需主人显式确认后才会发出。`,
      });
    },

    selfConfigConfirm: (input) => {
      const isTier2 = input.tier === 2;
      return deps.confirmationService.requestConfirm({
        canonicalUserId: input.canonicalUserId,
        channel: input.channel,
        kind: "self_config",
        briefTitle: input.summaryTitle,
        progressNote: isTier2
          ? "等待主人确认高敏设置变更（Tier 2 · 5 分钟内有效）"
          : "等待主人确认修改设置",
        promptText: input.promptText,
        ttlMs: isTier2 ? 5 * 60 * 1000 : undefined,
        requireExplicitTokenOnText: isTier2,
        payload: {
          kind: "self_config",
          action: input.action,
          summaryTitle: input.summaryTitle,
          channel: input.channel,
          tier: input.tier ?? 1,
          ...(input.diff ? { diff: input.diff } : {}),
        },
        returnMessage: isTier2
          ? `已发送高敏设置变更确认请求（Tier 2）：${input.summaryTitle.slice(0, 48)}，请在 5 分钟内确认（文本渠道需附带工单号与一次性确认码）。`
          : `已发送设置修改确认请求：${input.summaryTitle.slice(0, 48)}，需主人点击确认按钮后才会生效。`,
      });
    },

    stickers: {
      onSearch: async ({ canonicalUserId, query, emotion, limit }) => {
        const matches = deps.stickerStore.search(canonicalUserId, query, { emotion, limit });
        if (matches.length === 0) {
          return "表情包库目前还没有已就绪的表情包。";
        }
        return matches
          .map(
            (s) =>
              `[${s.id}] 情绪:${s.emotions.join("/") || "通用"} | 描述:${s.caption} | 语境:${s.scenes.join("/") || "日常"}${s.tgFileId ? " | TG原生" : ""}`,
          )
          .join("\n");
      },
      onSend: async ({ canonicalUserId, stickerId, channel, strictChannel }) => {
        const rec = deps.stickerStore.getById(canonicalUserId, stickerId);
        if (!rec) {
          return { ok: false, message: `未找到表情包 ${stickerId}` };
        }
        if (channel === "web") {
          if (existsSync(rec.localPath)) {
            const sent = await deps
              .getPersonaRuntime()
              .sendPhotoInActiveTurn(readFileSync(rec.localPath))
              .catch(() => false);
            if (sent) {
              deps.stickerStore.recordUsed(canonicalUserId, rec.id);
              return {
                ok: true,
                message: `已发送表情包 ${rec.id} 到 Web Console`,
              };
            }
          }
          return {
            ok: false,
            message: `Web Console 当前无活跃图片通道，本地路径为: ${rec.localPath}`,
          };
        }
        const outbound = strictChannel
          ? deps.resolveStrictOutboundTarget(channel)
          : deps.resolveOutboundTarget(channel);
        if (!outbound) {
          return { ok: false, message: `${channel.toUpperCase()} 网关未就绪或未绑定 owner` };
        }
        if (outbound.adapter.sendSticker) {
          await outbound.adapter.sendSticker(outbound.targetId, {
            fileId: outbound.channel === "tg" ? rec.tgFileId ?? undefined : undefined,
            localPath: rec.localPath,
          });
        } else if (outbound.adapter.sendFile) {
          await outbound.adapter.sendFile(outbound.targetId, rec.localPath, basename(rec.localPath));
        } else {
          return { ok: false, message: `${outbound.channel.toUpperCase()} 网关不支持发送表情包` };
        }
        deps.stickerStore.recordUsed(canonicalUserId, rec.id);
        return {
          ok: true,
          message: `已发送表情包 ${rec.id} 到 ${outbound.channel.toUpperCase()}`,
        };
      },
      onSave: async ({ canonicalUserId, path, packUrl, note, source }) => {
        if (packUrl) {
          const personaRuntime = deps.getPersonaRuntime();
          const originChannel = personaRuntime.getActiveTurnOriginChannel();
          const res = await deps.stickerService.importTelegramPack({
            canonicalUserId,
            setNameOrUrl: packUrl,
            onComplete: (summary) => {
              const msg = `贴纸包「${summary.title}」导入完成：新增 ${summary.imported} 张，跳过重复 ${summary.skipped} 张${summary.failed > 0 ? `，失败 ${summary.failed} 张` : ""}。`;
              if (originChannel === "web") {
                deps.repo.appendRawMessage({
                  canonicalUserId,
                  channel: "web",
                  role: "executed_event",
                  content: msg,
                  createdAt: Date.now(),
                });
                personaRuntime.refreshTranscriptFromDb();
                deps.getWebConsoleServer()?.notifyChatHistoryUpdated("sticker_import");
                return;
              }
              const out = deps.resolveOutboundTarget(originChannel);
              if (out) {
                void out.adapter.sendText(out.targetId, msg).catch((err) => {
                  logWarn(
                    out.channel.toUpperCase(),
                    `failed to send sticker import notice: ${summarizeError(err)}`,
                  );
                });
              }
            },
          });
          return {
            ok: true,
            message: `已开始后台导入 Telegram 贴纸包「${res.title}」(${res.setName})：共 ${res.total} 张，排队打标 ${res.queued} 张，跳过重复 ${res.skipped} 张。`,
          };
        }
        if (!path) {
          return { ok: false, message: "请提供本地图片/贴纸 path 或 TG 贴纸包 pack_url。" };
        }
        const saved = await deps.stickerService.saveFromLocalFile({
          canonicalUserId,
          localPath: path,
          source: source ?? "user_send",
          note,
          awaitTag: true,
        });
        return {
          ok: true,
          message: saved.deduplicated
            ? `该表情包已在库中（${saved.record.id}）：${saved.record.caption}`
            : `已保存并完成视觉标注（${saved.record.id}）：描述=${saved.record.caption}；情绪=${saved.record.emotions.join("/")}`,
        };
      },
      onCollect: async ({ canonicalUserId, action }) => {
        if (action === "start") {
          deps.stickerService.setCollectMode(canonicalUserId, true);
          return {
            ok: true,
            message: "已开启批量收图模式：接下来用户发来的图片与贴纸都会自动入库并后台视觉打标。",
          };
        }
        if (action === "stop") {
          deps.stickerService.setCollectMode(canonicalUserId, false);
          const total = deps.stickerStore.list(canonicalUserId).length;
          return {
            ok: true,
            message: `已关闭批量收图模式，当前表情包库共 ${total} 张。`,
          };
        }
        const active = deps.stickerService.isCollectMode(canonicalUserId);
        const total = deps.stickerStore.list(canonicalUserId).length;
        return {
          ok: true,
          message: `批量收图模式当前${active ? "开启中" : "未开启"}，库内共 ${total} 张。`,
        };
      },
    },

    notebook: {
      onSave: async ({ canonicalUserId, summary, reason, title, content, imagePath, tags }) => {
        try {
          const saved = await deps.notebookService.saveEntry(canonicalUserId, {
            summary,
            reason,
            title,
            content,
            imagePath,
            tags,
          });
          const kindLabel = saved.kind === "mixed" ? "图文" : saved.kind === "image" ? "图片" : "纯文本";
          const idxLabel =
            saved.indexStatus === "synced"
              ? "已同步语义索引"
              : saved.indexStatus === "local_only"
                ? "仅本地索引"
                : `索引状态=${saved.indexStatus}`;
          const pathNote = saved.imagePath ? `，image_path=${saved.imagePath}` : "";
          return {
            ok: true,
            entryId: saved.id,
            message: `已存入小本本 [${saved.id}] (${kindLabel} · ${idxLabel}${pathNote})`,
          };
        } catch (err) {
          return {
            ok: false,
            message: `存入小本本失败: ${summarizeError(err)}`,
          };
        }
      },
      onSearch: async ({ canonicalUserId, query, kind, limit }) => {
        const res = await deps.notebookService.searchEntries(canonicalUserId, { query, kind, limit });
        if (res.entries.length === 0) {
          return query?.trim()
            ? `小本本中没有找到与「${query.trim()}」相关的条目。`
            : "小本本目前还是空的。";
        }
        const header = query?.trim()
          ? `小本本检索结果（${res.usedSemanticIndex ? "语义索引+本地" : "本地检索"}${res.degraded ? "，语义检索降级" : ""}，共 ${res.entries.length} 条）：`
          : `小本本最近条目（共 ${res.entries.length} 条）：`;
        const lines = res.entries.map((e) => {
          const tagText = e.tags.length > 0 ? ` | 标签: ${e.tags.join(", ")}` : "";
          const titleText = e.title ? ` ${e.title} |` : "";
          return `- [${e.id}] (${e.kind})${titleText} 概要: ${e.summary} | 原因: ${e.reason}${tagText} | 更新: ${new Date(e.updatedAt).toISOString().slice(0, 10)}`;
        });
        return [header, ...lines].join("\n");
      },
      onRead: async ({ canonicalUserId, entryId }) => {
        const entry = deps.notebookService.readEntry(canonicalUserId, entryId);
        if (!entry) {
          return { ok: false, text: `未找到小本本条目: ${entryId}` };
        }
        const lines = [
          `[${entry.id}] (${entry.kind})`,
          ...(entry.title ? [`标题: ${entry.title}`] : []),
          `概要: ${entry.summary}`,
          `存入原因: ${entry.reason}`,
          ...(entry.tags.length > 0 ? [`标签: ${entry.tags.join(", ")}`] : []),
          `索引状态: ${entry.indexStatus}`,
          ...(entry.imagePath ? [`image_path: ${entry.imagePath}`] : []),
          ...(entry.content.trim() ? ["", "正文内容:", entry.content] : []),
        ];
        return {
          ok: true,
          text: lines.join("\n"),
          imagePath: entry.imagePath,
        };
      },
      onManage: async ({
        canonicalUserId,
        action,
        entryId,
        title,
        summary,
        reason,
        content,
        tags,
        imagePath,
        removeImage,
      }) => {
        try {
          if (action === "delete") {
            const ok = await deps.notebookService.deleteEntry(canonicalUserId, entryId);
            return ok
              ? { ok: true, message: `已从小本本删除条目 ${entryId}（同步清理关联索引）。` }
              : { ok: false, message: `未找到小本本条目: ${entryId}` };
          }
          const updated = await deps.notebookService.updateEntry(canonicalUserId, entryId, {
            title,
            summary,
            reason,
            content,
            tags,
            imagePath,
            removeImage,
          });
          if (!updated) {
            return { ok: false, message: `未找到小本本条目: ${entryId}` };
          }
          return {
            ok: true,
            message: `已更新小本本条目 [${updated.id}] (${updated.kind} · 索引=${updated.indexStatus})`,
          };
        } catch (err) {
          return {
            ok: false,
            message: `操作小本本条目失败: ${summarizeError(err)}`,
          };
        }
      },
    },

    sendFile: async ({ channel, strictChannel, path, caption }) => {
      if (channel === "web") {
        return {
          ok: false,
          message: `Web Console 暂不支持直接发送文件附件，本地路径为: ${path}`,
        };
      }
      const outbound = strictChannel
        ? deps.resolveStrictOutboundTarget(channel)
        : deps.resolveOutboundTarget(channel);
      if (!outbound?.adapter.sendFile) {
        return {
          ok: false,
          message: `${channel.toUpperCase()} 网关未就绪或未绑定 owner，无法发送文件: ${path}`,
        };
      }
      await outbound.adapter.sendFile(outbound.targetId, path, basename(path), caption);
      deps.narrationSentFilesByTarget.get(`${outbound.channel}:${outbound.targetId}`)?.add(resolve(path));
      return {
        ok: true,
        message: `已发送文件到 ${outbound.channel.toUpperCase()}: ${basename(path)}`,
      };
    },

    sendMessage: async ({ canonicalUserId, channel, text, filePath, caption }) => {
      const trimmedText = text?.trim();
      if (channel === "web") {
        if (trimmedText) {
          deps.repo.appendRawMessage({
            canonicalUserId,
            channel: "web",
            role: "assistant",
            content: trimmedText,
            createdAt: Date.now(),
          });
          deps.getPersonaRuntime().refreshTranscriptFromDb();
        }
        if (filePath && !trimmedText) {
          return {
            ok: false,
            message: `Web Console 暂不支持直接发送文件附件，本地路径为: ${filePath}`,
          };
        }
        return {
          ok: true,
          message: filePath
            ? `已将文本消息写入 Web 控制台（文件附件请取本地路径: ${filePath}）`
            : "已发送消息到 Web 控制台",
        };
      }

      const outbound = deps.resolveStrictOutboundTarget(channel);
      if (!outbound) {
        return {
          ok: false,
          message: `${channel.toUpperCase()} 网关未就绪或未绑定 owner（可通过 /sethome 绑定），无法发送跨平台消息`,
        };
      }

      const sentParts: string[] = [];
      if (trimmedText) {
        await outbound.adapter.sendText(outbound.targetId, trimmedText);
        sentParts.push("文本消息");
      }
      if (filePath) {
        if (!outbound.adapter.sendFile) {
          return {
            ok: false,
            message: `${channel.toUpperCase()} 网关当前不支持发送文件: ${filePath}`,
          };
        }
        await outbound.adapter.sendFile(outbound.targetId, filePath, basename(filePath), caption);
        deps.narrationSentFilesByTarget
          .get(`${outbound.channel}:${outbound.targetId}`)
          ?.add(resolve(filePath));
        sentParts.push(`文件 ${basename(filePath)}`);
      }

      return {
        ok: true,
        message: `已发送到 ${outbound.channel.toUpperCase()}: ${sentParts.join(" + ")}`,
      };
    },

    botProfile: async (input) => {
      const hatoConfig = deps.getConfig();
      if (input.platform === "tg") {
        const botToken = getOptionalSecret(hatoConfig.gateway.telegram.bot_token_env);
        if (!botToken) {
          return { ok: false, message: `未配置环境变量 ${hatoConfig.gateway.telegram.bot_token_env}` };
        }
        if (input.action === "inspect") {
          const me = await probeTelegramGateway({
            baseUrl: hatoConfig.gateway.telegram.base_url,
            botToken,
            proxyRouter: deps.proxyRouter,
          });
          if (!me.ok) {
            return { ok: false, message: me.error ?? "获取 Telegram 机器人信息失败" };
          }
          return {
            ok: true,
            message: `Telegram 机器人: ${me.firstName ?? ""} (@${me.username ?? ""}), botId=${me.botId ?? ""}`,
            details: { botId: me.botId, username: me.username, firstName: me.firstName },
          };
        }
        const res = await updateTelegramBotProfile({
          baseUrl: hatoConfig.gateway.telegram.base_url,
          botToken,
          proxyRouter: deps.proxyRouter,
          name: input.name,
          description: input.description,
          shortDescription: input.shortDescription,
          avatarPath: input.avatarPath,
          removeAvatar: input.action === "remove_avatar",
        });
        if (!res.ok) {
          return { ok: false, message: res.error ?? "修改 Telegram 机器人资料失败" };
        }
        deps.getWebConsoleServer()?.invalidateBotProfileCache("tg");
        return {
          ok: true,
          message:
            res.updated.length > 0
              ? `已更新 Telegram 机器人资料: ${res.updated.join(", ")}`
              : "未提供需要修改的字段",
          details: { updated: res.updated },
        };
      }

      // QQ Official Bot
      const appId = hatoConfig.gateway.qq.app_id.trim();
      const clientSecret = getOptionalSecret(hatoConfig.gateway.qq.client_secret_env);
      if (!appId || !clientSecret) {
        return {
          ok: false,
          message: `未配置 QQ app_id 或环境变量 ${hatoConfig.gateway.qq.client_secret_env}`,
        };
      }
      if (input.action === "inspect") {
        try {
          const client = new QqOpenApiClient({
            baseUrl: hatoConfig.gateway.qq.base_url,
            appId,
            clientSecret,
            proxyRouter: deps.proxyRouter,
          });
          const me = await client.getMe();
          return {
            ok: true,
            message: `QQ 机器人: ${me.username ?? ""} (id=${me.id ?? appId})`,
            details: { id: me.id, username: me.username, avatar: me.avatar },
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      }
      return {
        ok: false,
        message:
          "QQ 开放平台 OpenAPI v2 暂未提供修改机器人名称或头像的接口，需前往 QQ 开放平台控制台（q.qq.com）修改并提交审核。",
      };
    },

    reload: async () => {
      await deps.reloadAll();
    },

    setModelSlotThinking: deps.setModelSlotThinking ?? null,

    renderMarkdownImage: (markdown, options) => deps.markdownRenderer.render(markdown, options),
  };
}
