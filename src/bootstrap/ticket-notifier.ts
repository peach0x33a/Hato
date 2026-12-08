import { basename } from "node:path";
import type { ActorLock, EventBus } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import {
  deliverTicketFiles,
  filterPendingAutoArtifacts,
  formatTicketArtifactPromptHint,
  loadArtifactImagesForModel,
  partitionTicketArtifacts,
} from "../dispatch/artifact-delivery.js";
import { parseWorkerMandate } from "../dispatch/schema.js";
import {
  ConfirmationService,
  parseConfirmMetaFromResultJson,
} from "../gateway/confirmation.js";
import type { TurnOrchestrator } from "../gateway/turn-orchestrator.js";
import type { ChannelName } from "../gateway/types.js";
import { isNoReplyOutput } from "../persona/agent.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import {
  formatUserFacingTicketFallback,
  logWarn,
  summarizeError,
} from "../utils/logger.js";
import { isSensitiveEnvFilePath } from "../utils/sensitive-path.js";
import { resolveAuthorizedWorkspacePath } from "../utils/workspace-path.js";
import type { WebConsoleServer } from "../web-console/server.js";
import type { OutboundRouter } from "./outbound-router.js";

export interface TicketNotifierDeps {
  bus: EventBus;
  actorLock: ActorLock;
  repo: HatoRepository;
  getConfig: () => HatoConfig;
  getPersonaRuntime: () => IPersonaRuntime;
  getTurnOrchestrator: () => TurnOrchestrator;
  getWebConsoleServer: () => WebConsoleServer | null;
  confirmationService: ConfirmationService;
  outboundRouter: OutboundRouter;
  narrationSentFilesByTarget: Map<string, Set<string>>;
}

/**
 * Registers all EventBus subscriptions connecting background tickets, confirmations,
 * executed events, and user batches to Persona narration and IM/Web delivery.
 */
export function registerBusEventHandlers(deps: TicketNotifierDeps): void {
  const {
    bus,
    actorLock,
    repo,
    getConfig,
    getPersonaRuntime,
    getTurnOrchestrator,
    getWebConsoleServer,
    confirmationService,
    outboundRouter,
    narrationSentFilesByTarget,
  } = deps;

  bus.on("user_batch", ({ batch }) => getTurnOrchestrator().enqueueUserBatch(batch));

  bus.on("ticket_result", async ({ canonicalUserId, originChannel, briefTitle, result }) => {
    const outbound =
      originChannel === "web" ? null : outboundRouter.resolveOutboundTarget(originChannel);
    const deliveryChannel: ChannelName = outbound ? outbound.channel : "web";
    const personaRuntime = getPersonaRuntime();
    const hatoConfig = getConfig();
    const webConsoleServer = getWebConsoleServer();

    await actorLock.run(canonicalUserId, async () => {
      const normalizedHint = result.narration_hint.trim();
      const uniqueCaveats = result.caveats
        .map((c) => c.trim())
        .filter((c) => c.length > 0 && !normalizedHint.includes(c));
      const caveatText =
        uniqueCaveats.length > 0 ? `\n需要注意：${uniqueCaveats.join("；")}` : "";
      const secretsNote =
        result.required_secrets.length > 0
          ? `\n所需环境变量密钥（勿发聊天窗口，请在 .env 配置）：${result.required_secrets.join(", ")}`
          : "";
      const ticketRow = repo.getTicket(result.ticket_id);
      const ticketMandate = parseWorkerMandate(ticketRow?.mandateJson ?? null);
      const deliverFiles = Boolean(ticketMandate?.deliver_files);
      const ticketWorkspaceDir = ticketMandate?.workspace_dir;
      const dedupByRealPath = new Map<
        string,
        { artifact: (typeof result.artifacts)[number]; isSensitive: boolean }
      >();
      for (const artifact of result.artifacts) {
        const sensitiveByInput =
          Boolean(artifact.sensitive) ||
          isSensitiveEnvFilePath(artifact.path) ||
          isSensitiveEnvFilePath(artifact.filename);
        let verifiedPath = artifact.path;
        if (ticketWorkspaceDir) {
          const safePath = resolveAuthorizedWorkspacePath(artifact.path, ticketWorkspaceDir);
          if (!safePath) {
            logWarn(
              "DISPATCH",
              `blocked out-of-workspace artifact for ticket=${result.ticket_id}: ${artifact.path}`,
            );
            continue;
          }
          verifiedPath = safePath;
        }
        const isSensitive = sensitiveByInput || isSensitiveEnvFilePath(verifiedPath);
        const existing = dedupByRealPath.get(verifiedPath);
        if (existing) {
          existing.isSensitive = existing.isSensitive || isSensitive;
          if (isSensitive && !isSensitiveEnvFilePath(existing.artifact.filename)) {
            existing.artifact = {
              ...existing.artifact,
              filename: isSensitiveEnvFilePath(artifact.filename)
                ? artifact.filename
                : basename(artifact.path),
              sensitive: true,
            };
          }
        } else {
          dedupByRealPath.set(verifiedPath, {
            artifact: {
              ...artifact,
              path: verifiedPath,
              ...(isSensitive ? { sensitive: true } : {}),
            },
            isSensitive,
          });
        }
      }
      const verifiedArtifacts = [...dedupByRealPath.values()];
      const safeArtifacts = verifiedArtifacts
        .filter((item) => !item.isSensitive)
        .map((item) => item.artifact);
      const sensitiveArtifacts = verifiedArtifacts
        .filter((item) => item.isSensitive)
        .map((item) => item.artifact);
      const artifactPartition = partitionTicketArtifacts({
        artifacts: safeArtifacts,
        canAutoSend: Boolean(
          outbound?.adapter.capabilities.supportsDirectFileUpload && outbound?.adapter.sendFile,
        ),
        deliverFiles,
      });
      const artifactImages = await loadArtifactImagesForModel(safeArtifacts);
      const artifactNames = formatTicketArtifactPromptHint(artifactPartition, {
        hasAttachedImages: artifactImages.length > 0,
      });
      const summary = `[工单 ${result.ticket_id} · ${briefTitle}] (${result.status}): ${result.narration_hint}${caveatText}${secretsNote}`;

      const narrationKey = outbound ? `${outbound.channel}:${outbound.targetId}` : null;
      const sentDuringNarration = new Set<string>();
      if (narrationKey) {
        narrationSentFilesByTarget.set(narrationKey, sentDuringNarration);
      }
      const cleanFallbackMessage = formatUserFacingTicketFallback({
        status: result.status,
        briefTitle,
        narrationHint: result.narration_hint,
        caveats: uniqueCaveats,
        secretsNote,
      });
      let bubbles: string[];
      try {
        bubbles = await personaRuntime.narrateBackgroundEvent({
          canonicalUserId,
          channel: deliveryChannel,
          eventSummary: summary,
          fallbackMessage: cleanFallbackMessage,
          promptInstruction: `[系统事件：后台任务 "${briefTitle}" (${result.ticket_id}) 已结束，状态=${result.status}。请用自然日常口吻直接告诉用户结果要点（除非出错或用户要求，不要主动报工单号，也不要倾倒冗长执行日志）：${result.narration_hint}${artifactNames}${caveatText}${secretsNote}]`,
          images: artifactImages,
          ...(outbound?.adapter.sendPhoto
            ? {
                sendPhotoToUser: (photo, caption) =>
                  outbound.adapter.sendPhoto!(outbound.targetId, photo, caption),
              }
            : {}),
        });
      } finally {
        if (narrationKey) {
          narrationSentFilesByTarget.delete(narrationKey);
        }
      }
      const outboundBubbles = bubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
      if (outbound && outboundBubbles.length > 0) {
        const sentIds = await outbound.adapter
          .sendBubbles(outbound.targetId, outboundBubbles, hatoConfig.gateway.bubbles.delay_ms_range)
          .catch((err) => {
            logWarn(
              outbound.channel.toUpperCase(),
              `failed to send ticket_result narration bubbles: ${summarizeError(err)}`,
            );
            return undefined;
          });
        if (Array.isArray(sentIds) && sentIds.length > 0) {
          repo.updateLatestAssistantPlatformMsgId(canonicalUserId, outbound.channel, sentIds);
        }
      }

      // Wall 3: only send explicit code/diff blocks unprompted;
      // failure diagnostics and prose reports stay in DB / trace for on-demand inspection via inspect_tickets.
      const webVerbatimParts: string[] = [];
      for (const block of result.verbatim_blocks) {
        const shouldAutoEmit = block.format === "code" || block.title.includes("git diff");
        if (!shouldAutoEmit) continue;
        const text =
          block.format === "code"
            ? `**${block.title}**\n\`\`\`\n${block.content}\n\`\`\``
            : `**${block.title}**\n${block.content}`;
        webVerbatimParts.push(text);
        if (outbound) {
          await outbound.adapter.sendText(outbound.targetId, text).catch((err) => {
            logWarn(
              outbound.channel.toUpperCase(),
              `failed to send verbatim block ${block.title}: ${summarizeError(err)}`,
            );
          });
        }
      }
      const pendingArtifacts = filterPendingAutoArtifacts({
        autoDelivered: artifactPartition.autoDelivered,
        sentPaths: sentDuringNarration,
      });
      if (outbound && deliverFiles) {
        await deliverTicketFiles({
          ticketId: result.ticket_id,
          canonicalUserId,
          outbound,
          artifacts: [...pendingArtifacts, ...sensitiveArtifacts],
          confirmationService,
        });
      }

      if (!outbound && webVerbatimParts.length > 0) {
        repo.appendRawMessage({
          canonicalUserId,
          channel: deliveryChannel,
          role: "assistant",
          content: webVerbatimParts.join("\n\n"),
          createdAt: Date.now(),
        });
        personaRuntime.refreshTranscriptFromDb();
      }
      if (!outbound) {
        webConsoleServer?.notifyChatHistoryUpdated("ticket_result", result.ticket_id);
      }
    });
  });

  bus.on("ticket_needs_input", async ({ canonicalUserId, originChannel, ticketId, briefTitle, question }) => {
    const outbound =
      originChannel === "web" ? null : outboundRouter.resolveOutboundTarget(originChannel);
    const deliveryChannel: ChannelName = outbound ? outbound.channel : "web";
    const personaRuntime = getPersonaRuntime();
    const hatoConfig = getConfig();
    const webConsoleServer = getWebConsoleServer();

    await actorLock.run(canonicalUserId, async () => {
      const bubbles = await personaRuntime.narrateBackgroundEvent({
        canonicalUserId,
        channel: deliveryChannel,
        eventSummary: `工单 ${ticketId} (${briefTitle}) 需要补充信息: ${question}`,
        fallbackMessage: question,
        promptInstruction: `[系统事件：后台工单 "${briefTitle}" (${ticketId}) 需要用户补充以下信息后继续：${question}。请自然转达给用户。]`,
        ...(outbound?.adapter.sendPhoto
          ? {
              sendPhotoToUser: (photo, caption) =>
                outbound.adapter.sendPhoto!(outbound.targetId, photo, caption),
            }
          : {}),
      });
      const outboundBubbles = bubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
      if (outbound && outboundBubbles.length > 0) {
        const sentIds = await outbound.adapter.sendBubbles(
          outbound.targetId,
          outboundBubbles,
          hatoConfig.gateway.bubbles.delay_ms_range,
        );
        if (Array.isArray(sentIds) && sentIds.length > 0) {
          repo.updateLatestAssistantPlatformMsgId(canonicalUserId, outbound.channel, sentIds);
        }
      } else if (!outbound) {
        webConsoleServer?.notifyChatHistoryUpdated("ticket_needs_input", ticketId);
      }
    });
  });

  bus.on("ticket_confirm_required", async ({ canonicalUserId, originChannel, ticketId, briefTitle, promptText }) => {
    const outbound =
      originChannel === "web" ? null : outboundRouter.resolveOutboundTarget(originChannel);
    const confirmMeta = parseConfirmMetaFromResultJson(repo.getTicket(ticketId)?.resultJson);
    const personaRuntime = getPersonaRuntime();
    const webConsoleServer = getWebConsoleServer();

    if (outbound?.adapter.capabilities.supportsInlineConfirm && outbound.adapter.sendConfirm) {
      await outbound.adapter.sendConfirm(outbound.targetId, {
        ticketId,
        promptText: `工单 ${ticketId} (${briefTitle}) 请求确认高危操作：\n${promptText}`,
        ...(confirmMeta.confirmToken ? { confirmToken: confirmMeta.confirmToken } : {}),
      });
      return;
    }
    if (outbound) {
      const replyGuide =
        confirmMeta.requireTextToken && confirmMeta.confirmToken
          ? `请回复「确认 ${ticketId} ${confirmMeta.confirmToken}」继续执行（5 分钟内有效），或回复「取消 ${ticketId}」中止。`
          : `请回复「确认 ${ticketId}」继续执行，或回复「取消 ${ticketId}」中止。`;
      await outbound.adapter
        .sendText(
          outbound.targetId,
          `工单 ${ticketId} (${briefTitle}) 请求确认高危操作：\n${promptText}\n\n${replyGuide}`,
        )
        .catch((err) => {
          logWarn(
            outbound.channel.toUpperCase(),
            `failed to send confirmation prompt for ${ticketId}: ${summarizeError(err)}`,
          );
        });
    }
    await actorLock.run(canonicalUserId, async () => {
      repo.appendRawMessage({
        canonicalUserId,
        channel: originChannel === "web" || !outbound ? "web" : outbound.channel,
        role: "executed_event",
        content: `[工单 ${ticketId} · ${briefTitle}] 等待确认执行：${promptText}`,
        createdAt: Date.now(),
      });
      personaRuntime.refreshTranscriptFromDb();
    });
    if (!outbound || originChannel === "web") {
      webConsoleServer?.notifyChatHistoryUpdated("ticket_confirm_required", ticketId);
    }
  });

  bus.on("executed_event", async ({ canonicalUserId, channel, summary, occurredAtMs, silent }) => {
    const personaRuntime = getPersonaRuntime();
    await actorLock.run(canonicalUserId, async () => {
      repo.appendRawMessage({
        canonicalUserId,
        channel,
        role: "executed_event",
        content: summary,
        createdAt: occurredAtMs,
      });
      personaRuntime.refreshTranscriptFromDb();
    });
    const outbound = channel === "web" ? null : outboundRouter.resolveOutboundTarget(channel);
    if (!silent && outbound) {
      await outbound.adapter.sendText(outbound.targetId, summary).catch((err) => {
        logWarn(
          outbound.channel.toUpperCase(),
          `failed to send executed_event summary: ${summarizeError(err)}`,
        );
      });
    }
  });
}
