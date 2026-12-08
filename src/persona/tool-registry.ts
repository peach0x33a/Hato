import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../browser/runtime.js";
import { resolvePersonaLoopConfig, resolveWebToolLimitsConfig, type HatoConfig } from "../config/app.js";
import { AGY_PERSONA_SLOT_ERROR, isAgyPersonaActive } from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import { updateModelSlotThinkingInFile } from "../config/store.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository } from "../db/repo.js";
import type { InboundBatch } from "../gateway/types.js";
import type { McpClientPool } from "../mcp/pool.js";
import type { MemoryStore } from "../memory/store.js";
import type { SkillEntry } from "../skills/loader.js";
import type { PersonaToolHost } from "./runtime-interface.js";
import type { SelfConfigDiffEntry, SelfConfigInput, SelfConfigTier } from "./self-config.js";
import { sortToolsCanonically } from "./tool-disclosure.js";
import { createPersonaReadOnlyTools } from "./tools.js";

const MAX_INSPECT_TICKETS_PER_TURN = 3;

export interface PersonaTurnGuardState {
  getWebToolCallCount: () => number;
  incrementWebToolCallCount: () => void;
  getConsecutiveWebFailures: () => number;
  resetConsecutiveWebFailures: () => void;
  incrementConsecutiveWebFailures: () => void;
  getDispatchedTicketIds: () => Set<string>;
  getInspectTicketsCount: () => number;
  incrementInspectTicketsCount: () => number;
}

export interface PersonaToolSetDeps {
  repo: HatoRepository;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  browserRuntime?: BrowserRuntime;
  mcpPool: McpClientPool | null;
  hatoConfigPath: string;
  getHatoConfig: () => HatoConfig;
  getMemoryStore: () => MemoryStore | null;
  getPersonalSkills: () => readonly SkillEntry[];
  getEffectiveTimezone: (canonicalUserId: string) => string;
  getActiveTurnOriginChannel: () => InboundBatch["originChannel"];
  getActivePhotoSender: () => SendPhotoToUserFn | null;
  getToolHost: () => PersonaToolHost;
  turnGuards: PersonaTurnGuardState;
  onDispatchedTask: (params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "delegate" | "image_gen";
    ticketId: string;
    status: string;
    summary: string;
  }) => void;
  onSentFile: (params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "send_file" | "send_message";
    filePath: string;
    caption?: string;
  }) => void;
  onPersonaThinkingLevelChanged: (level: ModelThinkingLevel) => void;
  onReloadRuntimeFallback: () => void;
  isTurnActive: () => boolean;
  markPendingTranscriptRefresh: () => void;
  onMemoryRecalled: (ids: string[]) => void;
  onBeforeToolExecute: (toolName: string, input: unknown) => Promise<void>;
}

/**
 * Builds the canonical, sorted Persona toolset wired to `PersonaToolHost` and per-turn guards.
 * Shared across Persona runtimes so builtin and external loops expose identical tool semantics.
 */
export function buildPersonaToolSet(deps: PersonaToolSetDeps): AgentTool<any>[] {
  const hatoConfig = deps.getHatoConfig();
  const canonicalUserId = hatoConfig.owner.canonical_user_id;
  const host = deps.getToolHost();

  const tools = createPersonaReadOnlyTools({
    repo: deps.repo,
    canonicalUserId,
    getTimezone: () => deps.getEffectiveTimezone(canonicalUserId),
    getHatoConfig: deps.getHatoConfig,
    proxyRouter: deps.proxyRouter,
    browserRuntime: deps.browserRuntime,
    getMemoryStore: deps.getMemoryStore,
    enableReadSkillTool: deps.getPersonalSkills().length > 0,
    extraTools: [...(deps.mcpPool?.getToolsForZone("personal") ?? [])],
    onBeforeWebTool: (toolName) => {
      const limits = resolveWebToolLimitsConfig(deps.getHatoConfig());
      const failures = deps.turnGuards.getConsecutiveWebFailures();
      if (failures >= limits.maxConsecutiveFailures) {
        return `Web tool (${toolName}) has failed ${failures} consecutive times this turn (circuit breaker triggered). Stop searching/fetching and answer directly from existing context or inform the user that external lookup is temporarily unavailable.`;
      }
      const count = deps.turnGuards.getWebToolCallCount();
      if (count >= limits.maxToolCallsPerTurn) {
        return `Per-turn web search/fetch limit reached (${limits.maxToolCallsPerTurn} calls). Stop calling ${toolName} and answer now based on already gathered information.`;
      }
      deps.turnGuards.incrementWebToolCallCount();
      return null;
    },
    onAfterWebTool: (_toolName, ok) => {
      if (ok) {
        deps.turnGuards.resetConsecutiveWebFailures();
      } else {
        deps.turnGuards.incrementConsecutiveWebFailures();
      }
    },
    onBeforeInspectTickets: (input) => {
      const dispatched = deps.turnGuards.getDispatchedTicketIds();
      const targetId = input.ticketId?.trim();
      if (dispatched.size > 0 && (!targetId || dispatched.has(targetId))) {
        return `Task (${[...dispatched].join(", ")}) was just dispatched asynchronously in this turn; the system will notify you automatically upon completion. Do NOT poll with inspect_tickets. Reply briefly to the user and end this turn.`;
      }
      const nextCount = deps.turnGuards.incrementInspectTicketsCount();
      if (nextCount > MAX_INSPECT_TICKETS_PER_TURN) {
        return `Per-turn inspect_tickets limit reached (${MAX_INSPECT_TICKETS_PER_TURN} calls). Background tasks are still running asynchronously and will notify you upon completion. Stop polling and reply to the user directly.`;
      }
      return null;
    },
    ...(host.stopTickets
      ? {
          onCancelTicket: async (input: { ticketId?: string }) =>
            host.stopTickets!(canonicalUserId, input.ticketId),
        }
      : {}),
    ...(host.delegate
      ? {
          onDelegate: (input: { hint: string; urgency?: "normal" | "high"; deliverFiles?: boolean }) => {
            const targetChannel = deps.getActiveTurnOriginChannel();
            const res = host.delegate!({
              canonicalUserId,
              originChannel: targetChannel,
              hint: input.hint,
              urgency: input.urgency,
              deliverFiles: input.deliverFiles,
            });
            if (res.ticketId) {
              deps.turnGuards.getDispatchedTicketIds().add(res.ticketId);
              deps.onDispatchedTask({
                canonicalUserId,
                channel: targetChannel,
                toolName: "delegate",
                ticketId: res.ticketId,
                status: res.status,
                summary: input.hint,
              });
            }
            return res;
          },
        }
      : {}),
    ...(host.imageGen
      ? {
          onImageGen: (input: {
            prompt: string;
            model?: string;
            size?: string;
            quality?: string;
            n?: number;
            filename?: string;
            referenceImagePaths?: string[];
            deliverFiles?: boolean;
          }) => {
            const targetChannel = deps.getActiveTurnOriginChannel();
            const res = host.imageGen!({
              canonicalUserId,
              originChannel: targetChannel,
              prompt: input.prompt,
              model: input.model,
              size: input.size,
              quality: input.quality,
              n: input.n,
              filename: input.filename,
              referenceImagePaths: input.referenceImagePaths,
              deliverFiles: input.deliverFiles,
            });
            if (res.ticketId) {
              deps.turnGuards.getDispatchedTicketIds().add(res.ticketId);
              deps.onDispatchedTask({
                canonicalUserId,
                channel: targetChannel,
                toolName: "image_gen",
                ticketId: res.ticketId,
                status: res.status,
                summary: input.prompt,
              });
            }
            return res;
          },
        }
      : {}),
    ...(host.sendFile
      ? {
          onSendFile: async (input: {
            path: string;
            caption?: string;
            channel?: "current" | "tg" | "qq";
          }) => {
            const explicit = input.channel && input.channel !== "current" ? input.channel : undefined;
            const targetChannel = explicit ?? deps.getActiveTurnOriginChannel();
            const res = await host.sendFile!({
              channel: targetChannel,
              strictChannel: Boolean(explicit),
              path: input.path,
              caption: input.caption,
            });
            if (res.ok) {
              deps.onSentFile({
                canonicalUserId,
                channel: targetChannel,
                toolName: "send_file",
                filePath: input.path,
                caption: input.caption,
              });
            }
            return res;
          },
        }
      : {}),
    ...(host.sendMessage
      ? {
          onSendMessage: async (input: {
            channel: InboundBatch["originChannel"];
            text?: string;
            filePath?: string;
            caption?: string;
          }) => {
            const res = await host.sendMessage!({
              canonicalUserId,
              channel: input.channel,
              text: input.text,
              filePath: input.filePath,
              caption: input.caption,
            });
            if (res.ok && input.filePath && input.channel !== "web") {
              deps.onSentFile({
                canonicalUserId,
                channel: input.channel,
                toolName: "send_message",
                filePath: input.filePath,
                caption: input.caption,
              });
            }
            return res;
          },
        }
      : {}),
    ...(host.sensitiveFileConfirm
      ? {
          onRequestSensitiveFileConfirm: (input: {
            channel: "current" | "tg" | "qq" | "web";
            path: string;
            caption?: string;
            text?: string;
          }) => {
            const explicit = input.channel !== "current" ? input.channel : undefined;
            return host.sensitiveFileConfirm!({
              canonicalUserId,
              channel: explicit ?? deps.getActiveTurnOriginChannel(),
              strictChannel: Boolean(explicit),
              path: input.path,
              caption: input.caption,
              text: input.text,
            });
          },
        }
      : {}),
    ...(host.selfConfigConfirm
      ? {
          onRequestSelfConfigConfirm: (input: {
            action: SelfConfigInput;
            summaryTitle: string;
            promptText: string;
            tier?: SelfConfigTier;
            diff?: SelfConfigDiffEntry[];
          }) =>
            host.selfConfigConfirm!({
              canonicalUserId,
              channel: deps.getActiveTurnOriginChannel(),
              action: input.action,
              summaryTitle: input.summaryTitle,
              promptText: input.promptText,
              tier: input.tier,
              diff: input.diff,
            }),
        }
      : {}),
    ...(host.botProfile ? { onBotProfile: host.botProfile } : {}),
    ...(host.renderMarkdownImage
      ? {
          onRenderMarkdownImage: async (input: {
            markdown: string;
            theme?: "light" | "dark";
            caption?: string;
          }) => {
            const photoSender = deps.getActivePhotoSender();
            if (!photoSender) {
              return { ok: false, message: "当前对话渠道暂不支持直接发送图片。" };
            }
            try {
              const buffer = await host.renderMarkdownImage!(input.markdown, {
                theme: input.theme ?? "light",
              });
              await photoSender(buffer, input.caption);
              return {
                ok: true,
                message: "已将 Markdown 渲染为图片并发送给用户。",
                bytes: buffer.byteLength,
              };
            } catch (err) {
              return {
                ok: false,
                message: `渲染或发送图片失败：${err instanceof Error ? err.message : String(err)}`,
              };
            }
          },
        }
      : {}),
    ...(host.stickers
      ? {
          onStickerSearch: (input: { query: string; emotion?: string; limit?: number }) =>
            host.stickers!.onSearch({
              canonicalUserId,
              query: input.query,
              emotion: input.emotion,
              limit: input.limit,
            }),
          onSendSticker: (input: { stickerId: string; channel?: "current" | "tg" | "qq" }) => {
            const explicit = input.channel && input.channel !== "current" ? input.channel : undefined;
            return host.stickers!.onSend({
              canonicalUserId,
              stickerId: input.stickerId,
              channel: explicit ?? deps.getActiveTurnOriginChannel(),
              strictChannel: Boolean(explicit),
            });
          },
          onStickerSave: (input: {
            path?: string;
            packUrl?: string;
            note?: string;
            source?: "user_send" | "auto_save";
          }) =>
            host.stickers!.onSave({
              canonicalUserId,
              path: input.path,
              packUrl: input.packUrl,
              note: input.note,
              source: input.source,
            }),
          onStickerCollect: (input: { action: "start" | "stop" | "status" }) =>
            host.stickers!.onCollect({
              canonicalUserId,
              action: input.action,
            }),
        }
      : {}),
    ...(host.notebook
      ? {
          onNotebookSave: (input: {
            summary: string;
            reason: string;
            title?: string;
            content?: string;
            imagePath?: string;
            tags?: string[];
          }) =>
            host.notebook!.onSave({
              canonicalUserId,
              ...input,
            }),
          onNotebookSearch: (input: {
            query?: string;
            kind?: "all" | "text" | "image" | "mixed";
            limit?: number;
          }) =>
            host.notebook!.onSearch({
              canonicalUserId,
              ...input,
            }),
          onNotebookRead: (input: { entryId: string }) =>
            host.notebook!.onRead({
              canonicalUserId,
              entryId: input.entryId,
            }),
          onNotebookManage: (input: {
            action: "update" | "delete";
            entryId: string;
            title?: string;
            summary?: string;
            reason?: string;
            content?: string;
            tags?: string[];
            imagePath?: string;
            removeImage?: boolean;
          }) =>
            host.notebook!.onManage({
              canonicalUserId,
              ...input,
            }),
        }
      : {}),
    selfConfigDeps: {
      hatoConfigPath: deps.hatoConfigPath,
      getHatoConfig: deps.getHatoConfig,
      getModelRegistry: () => deps.modelRegistry,
      repo: deps.repo,
      getProxyEnv: () => deps.proxyRouter.getWorkerProxyEnv("llm-calling"),
      onThinkingUpdated: (slot, effectiveLevel) => {
        if (slot === "persona") {
          deps.onPersonaThinkingLevelChanged(effectiveLevel as ModelThinkingLevel);
        }
      },
      onReloadRuntime: async () => {
        if (deps.isTurnActive()) {
          deps.markPendingTranscriptRefresh();
        }
        const currentHost = deps.getToolHost();
        if (currentHost.reload) {
          await currentHost.reload();
        } else {
          deps.onReloadRuntimeFallback();
        }
      },
    },
    onSetThinkingLevel: async (input) => {
      const targetSlot = input.slot ?? "persona";
      const hatoCfg = deps.getHatoConfig();
      if (targetSlot === "persona" && isAgyPersonaActive(hatoCfg)) {
        return {
          ok: false,
          slot: "persona",
          requested: input.level,
          effective: resolvePersonaLoopConfig(hatoCfg).agy.effort ?? "default",
          scope: "persist",
          reasoningSupported: false,
          error: AGY_PERSONA_SLOT_ERROR,
        };
      }
      const requestedScope = input.scope ?? "turn";
      const scope: "persist" | "turn" =
        requestedScope === "turn" && targetSlot === "persona" ? "turn" : "persist";
      if (scope === "turn") {
        const resolved = deps.modelRegistry.resolveSlot("persona");
        const effective = deps.modelRegistry.resolveSlotThinkingLevel(
          "persona",
          input.level === "auto" ? undefined : (input.level as ModelThinkingLevel),
        );
        deps.onPersonaThinkingLevelChanged(effective);
        return {
          ok: true,
          slot: "persona",
          requested: input.level,
          effective,
          scope: "turn",
          reasoningSupported: Boolean(resolved.model.reasoning),
        };
      }
      const nextLevel = input.level === "auto" ? null : input.level;
      const currentHost = deps.getToolHost();
      const updated = currentHost.setModelSlotThinking
        ? await currentHost.setModelSlotThinking(targetSlot, nextLevel)
        : (() => {
            const res = updateModelSlotThinkingInFile(deps.modelRegistry, targetSlot, nextLevel, {
              backup: true,
            });
            deps.onReloadRuntimeFallback();
            return res.result;
          })();
      if (updated.slot === "persona") {
        deps.onPersonaThinkingLevelChanged(updated.effective);
      }
      return {
        ok: true,
        slot: updated.slot,
        requested: input.level,
        effective: updated.effective,
        scope: "persist",
        reasoningSupported: updated.reasoningSupported,
      };
    },
    onMemoryRecalled: deps.onMemoryRecalled,
    onBeforeToolExecute: deps.onBeforeToolExecute,
  });

  return sortToolsCanonically(tools);
}
