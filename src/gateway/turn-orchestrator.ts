import type { ActorLock } from "../bus/actor-bus.js";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketCoordinator } from "../dispatch/coordinator.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import { isNoReplyOutput } from "../persona/agent.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { StickerService } from "../stickers/service.js";
import {
  formatUserFacingTurnError,
  logError,
  logInfo,
  logWarn,
  summarizeError,
} from "../utils/logger.js";
import type { ConfirmationService } from "./confirmation.js";
import { mergeInboundBatches, type MessageDebouncer } from "./debouncer.js";
import type { ChannelAdapter, InboundBatch, InboundMessage } from "./types.js";

export interface TurnOrchestratorDeps {
  getConfig: () => HatoConfig;
  getPersonaRuntime: () => IPersonaRuntime;
  getAdapter: (channel: "tg" | "qq") => ChannelAdapter | null;
  repo: Pick<HatoRepository, "updateLatestAssistantPlatformMsgId">;
  actorLock: Pick<ActorLock, "run" | "runDetached">;
  debouncer: Pick<MessageDebouncer, "enqueue" | "hasPending" | "discardUser">;
  confirmationService: Pick<ConfirmationService, "tryHandleConfirmText">;
  compactionManager: Pick<
    CompactionManager,
    "markTurnStarted" | "beginTurn" | "checkHighWatermark"
  >;
  ticketCoordinator: Pick<TicketCoordinator, "tryRouteInboundToTicket">;
  stickerService: Pick<StickerService, "isCollectMode" | "saveFromLocalFile">;
  memoryCurator: Pick<MemoryCurator, "recordInteraction">;
}

export interface InboundMessageDispatchParams {
  msg: InboundMessage;
  channel: "tg" | "qq";
  sendText: (text: string, replyToMsgId?: string) => Promise<void>;
}

/**
 * Coordinates inbound message routing, debounced batch coalescing, active-turn interruption,
 * ticket/collect interception, Persona execution, and outbound bubble delivery.
 */
export class TurnOrchestrator {
  private readonly queuedBatchesByUser = new Map<string, InboundBatch[]>();

  constructor(private readonly deps: TurnOrchestratorDeps) {}

  hasPendingInput(canonicalUserId: string): boolean {
    return (
      this.deps.debouncer.hasPending(canonicalUserId) ||
      (this.queuedBatchesByUser.get(canonicalUserId)?.length ?? 0) > 0
    );
  }

  discardPendingUser(canonicalUserId: string): void {
    this.deps.debouncer.discardUser(canonicalUserId);
    this.queuedBatchesByUser.delete(canonicalUserId);
  }

  async handleInboundMessage(params: InboundMessageDispatchParams): Promise<void> {
    const { msg, channel, sendText } = params;
    const confirmTextRes = await this.deps.confirmationService.tryHandleConfirmText(
      msg.canonicalUserId,
      msg.text,
    );
    if (confirmTextRes.handled) {
      if (confirmTextRes.reply) {
        await sendText(confirmTextRes.reply, msg.platformMsgId);
      }
      return;
    }

    const interrupt = this.deps.getPersonaRuntime().handleIncomingDuringActiveTurn(msg);
    if (interrupt.action === "steered") {
      if (interrupt.shouldSendAck) {
        const replyTo = channel === "qq" ? msg.platformMsgId : undefined;
        void sendText("知道了", replyTo).catch((err) => {
          logWarn(channel.toUpperCase(), `failed to send steer ack: ${summarizeError(err)}`);
        });
      }
      return;
    }

    this.deps.compactionManager.markTurnStarted(msg.canonicalUserId);
    this.deps.debouncer.enqueue(msg);
  }

  async enqueueUserBatch(batch: InboundBatch): Promise<void> {
    const uid = batch.canonicalUserId;
    this.deps.compactionManager.markTurnStarted(uid);
    const queue = this.queuedBatchesByUser.get(uid) ?? [];
    queue.push(batch);
    this.queuedBatchesByUser.set(uid, queue);
    if (queue.length > 1) {
      // Another batch is already scheduled/waiting for actorLock; it will drain and merge this batch.
      return;
    }

    const endTurn = this.deps.compactionManager.beginTurn(uid);
    try {
      await this.deps.actorLock.run(uid, async () => {
        try {
          const drained = this.queuedBatchesByUser.get(uid) ?? [];
          this.queuedBatchesByUser.delete(uid);
          if (drained.length === 0) return;

          const mergedBatch = mergeInboundBatches(drained);
          if (mergedBatch.originChannel === "web") return;
          const adapter = this.deps.getAdapter(mergedBatch.originChannel);
          if (!adapter) return;
          const targetId = mergedBatch.originPlatformUserId;

          const routedToTicket = await this.deps.ticketCoordinator
            .tryRouteInboundToTicket(mergedBatch)
            .catch((err) => {
              logWarn("TICKET", `failed to route inbound to ticket: ${summarizeError(err)}`);
              return { handledByTicket: false as const };
            });
          if (routedToTicket.handledByTicket) {
            this.deps.getPersonaRuntime().refreshTranscriptFromDb();
            return;
          }

          if (this.deps.stickerService.isCollectMode(uid)) {
            await this.processStickerCollectMode(uid, mergedBatch);
          }

          await adapter.sendTyping?.(targetId).catch(() => undefined);

          const hasNewerQueuedInput = () => this.hasPendingInput(uid);
          const bubbleDelayRange = this.deps.getConfig().gateway.bubbles.delay_ms_range;

          let bubblesToSend: string[];
          let superseded = false;
          let abortedByStop = false;
          const earlySentIds: string[] = [];
          try {
            const output = await this.deps
              .getPersonaRuntime()
              .handleUserBatch(mergedBatch, mergedBatch.images ?? [], {
                sendPhotoToUser: adapter.sendPhoto
                  ? (photo, caption) => adapter.sendPhoto!(targetId, photo, caption)
                  : undefined,
                shouldSuppressSend: hasNewerQueuedInput,
                sendBubblesToUser: async (earlyBubbles) => {
                  const safeEarly = earlyBubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
                  if (safeEarly.length === 0 || hasNewerQueuedInput()) return;
                  const ids = await adapter.sendBubbles(targetId, safeEarly, bubbleDelayRange);
                  if (Array.isArray(ids)) {
                    earlySentIds.push(...ids);
                  }
                  await adapter.sendTyping?.(targetId).catch(() => undefined);
                },
                onRetryNotice: async (noticeText) => {
                  if (hasNewerQueuedInput()) return;
                  await adapter.sendText(targetId, noticeText).catch(() => undefined);
                  await adapter.sendTyping?.(targetId).catch(() => undefined);
                },
              });
            bubblesToSend = output.bubbles;
            superseded = output.superseded;
            abortedByStop = Boolean(output.abortedByStop);
          } catch (err) {
            logError("PERSONA", "turn failed", err);
            await adapter
              .sendText(targetId, formatUserFacingTurnError(err))
              .catch(() => undefined);
            return;
          }

          if (superseded) {
            logInfo("PERSONA", `superseded stale reply for ${uid}; re-thinking with newer message`);
            return;
          }

          if (abortedByStop) {
            if (earlySentIds.length > 0) {
              this.deps.repo.updateLatestAssistantPlatformMsgId(
                uid,
                mergedBatch.originChannel,
                earlySentIds,
              );
            }
            logInfo("PERSONA", `aborted active turn by /stop for ${uid}`);
            return;
          }

          try {
            const outboundBubbles = bubblesToSend.filter((b) => b.trim() && !isNoReplyOutput(b));
            let trailingSentIds: string[] = [];
            if (outboundBubbles.length > 0) {
              const sentIds = await adapter.sendBubbles(targetId, outboundBubbles, bubbleDelayRange);
              if (Array.isArray(sentIds)) {
                trailingSentIds = sentIds;
              }
            }
            const allSentIds = [...earlySentIds, ...trailingSentIds];
            if (allSentIds.length > 0) {
              this.deps.repo.updateLatestAssistantPlatformMsgId(
                uid,
                mergedBatch.originChannel,
                allSentIds,
              );
            }
            this.deps.memoryCurator.recordInteraction(uid);
            void this.deps.actorLock.runDetached(() =>
              this.deps.compactionManager.checkHighWatermark(uid).catch((err) => {
                logError("COMPACTION", "high-watermark check failed", err);
              }),
            );
          } catch (err) {
            logError(
              mergedBatch.originChannel.toUpperCase(),
              "outbound send failed after retries",
              err,
            );
          }
        } finally {
          endTurn({ completed: true });
        }
      });
    } finally {
      endTurn({ completed: true });
    }
  }

  private async processStickerCollectMode(uid: string, mergedBatch: InboundBatch): Promise<void> {
    const mediaItems = mergedBatch.attachments.filter(
      (a) => (a.kind === "image" || a.kind === "sticker") && Boolean(a.localPath),
    );
    if (mediaItems.length === 0) return;

    let queuedCount = 0;
    let dupCount = 0;
    for (const item of mediaItems) {
      try {
        const saved = await this.deps.stickerService.saveFromLocalFile({
          canonicalUserId: uid,
          localPath: item.localPath!,
          source: "user_send",
          setName: item.setName,
          emoji: item.emoji,
          tgFileId: item.tgFileId,
          tgFileUniqueId: item.tgFileUniqueId,
          isAnimated: item.isAnimated,
          note: mergedBatch.combinedText || undefined,
          awaitTag: false,
        });
        if (saved.deduplicated) dupCount++;
        else queuedCount++;
      } catch (err) {
        logWarn("STICKER", `collect mode failed: ${summarizeError(err)}`);
      }
    }
    const note = `[系统：批量收图模式已处理本条消息中的 ${mediaItems.length} 张表情包（新增排队打标 ${queuedCount} 张，跳过重复 ${dupCount} 张）]`;
    mergedBatch.combinedText = mergedBatch.combinedText
      ? `${mergedBatch.combinedText}\n${note}`
      : note;
  }
}
