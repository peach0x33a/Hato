import { basename, resolve } from "node:path";
import { resolveMemoryRecallConfig, type HatoConfig } from "../config/app.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import type { InboundBatch } from "../gateway/types.js";
import { shouldAutoRecall, type MemoryRecallItem, type MemoryStore } from "../memory/store.js";
import { logWarn } from "../utils/logger.js";
import {
  buildInterruptedAssistantText,
  parsePureErrorInterruptionNotice,
  summarizeErrorForContext,
} from "./interruption.js";

/**
 * Persists an inbound user batch into `raw_messages` (including quoted-message fallback)
 * and resolves any fired open loops for the user.
 */
export function persistUserInboundBatch(
  repo: HatoRepository,
  batch: InboundBatch,
): { savedUserMsg: RawMessageRecord; wmState: ReturnType<HatoRepository["getWorkingMemory"]> } {
  const wmState = repo.getWorkingMemory(batch.canonicalUserId);
  const userCreatedAt = Math.max(
    batch.lastTimestampMs,
    Date.now(),
    wmState.compactedUntilTs + 1,
  );

  let persistedContent = batch.combinedText;
  if (batch.replyToText?.trim()) {
    const hasDbMatch = batch.replyToPlatformMsgId
      ? Boolean(repo.findMessageByPlatformId(batch.originChannel, batch.replyToPlatformMsgId))
      : false;
    if (!hasDbMatch) {
      const quotedPreview = batch.replyToText.replace(/\s+/g, " ").trim().slice(0, 140);
      if (quotedPreview) {
        persistedContent = `[Reply to quoted message: "${quotedPreview}"]\n${persistedContent}`;
      }
    }
  }

  const savedUserMsg = repo.appendRawMessage({
    canonicalUserId: batch.canonicalUserId,
    channel: batch.originChannel,
    platformMsgId: batch.latestPlatformMsgId,
    replyToId: batch.replyToPlatformMsgId ?? null,
    role: "user",
    content: persistedContent,
    attachments: batch.attachments,
    createdAt: userCreatedAt,
  });
  repo.resolveFiredOpenLoopsOnUserReply(batch.canonicalUserId);
  return { savedUserMsg, wmState };
}

/**
 * Runs abort-safe automatic memory recall for a user turn when enabled by config.
 */
export async function recallAutoMemoriesForTurn(
  deps: {
    hatoConfig: HatoConfig;
    memoryStore: MemoryStore | null;
  },
  params: {
    canonicalUserId: string;
    queryText: string;
    signal?: AbortSignal;
    seenMemoryKeys?: Set<string>;
  },
): Promise<MemoryRecallItem[]> {
  const recallCfg = resolveMemoryRecallConfig(deps.hatoConfig);
  if (
    params.signal?.aborted ||
    (recallCfg.mode !== "auto" && recallCfg.mode !== "hybrid") ||
    !deps.memoryStore?.isConfigured() ||
    !shouldAutoRecall(params.queryText, recallCfg.minQueryChars)
  ) {
    return [];
  }

  try {
    const recallSignal = params.signal;
    const recallPromise = deps.memoryStore.recall(params.canonicalUserId, {
      bank: "persona",
      query: params.queryText,
      limit: recallCfg.maxResults,
      ...(recallSignal ? { signal: recallSignal } : {}),
    });
    let recallRes: Awaited<typeof recallPromise> | null = null;
    if (recallSignal) {
      recallPromise.catch(() => undefined);
      let onAbort: (() => void) | undefined;
      recallRes = await Promise.race([
        recallPromise,
        new Promise<null>((resolvePromise) => {
          if (recallSignal.aborted) {
            resolvePromise(null);
            return;
          }
          onAbort = () => resolvePromise(null);
          recallSignal.addEventListener("abort", onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) {
          recallSignal.removeEventListener("abort", onAbort);
        }
      });
    } else {
      recallRes = await recallPromise;
    }

    if (recallSignal?.aborted || !recallRes) {
      return [];
    }
    if (!recallRes.ok && recallRes.errorCode) {
      logWarn("MEMORY", `auto recall denied (${recallRes.errorCode}): ${recallRes.errorMessage ?? ""}`);
      return [];
    }
    if (recallRes.items.length === 0) {
      return [];
    }

    const freshItems: MemoryRecallItem[] = [];
    for (const item of recallRes.items) {
      const key = `${item.bank}:${item.id}`;
      if (params.seenMemoryKeys) {
        if (params.seenMemoryKeys.has(key)) continue;
        params.seenMemoryKeys.add(key);
      }
      freshItems.push(item);
    }
    return freshItems;
  } catch (err) {
    if (!params.signal?.aborted) {
      logWarn("MEMORY", `auto recall skipped due to error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return [];
  }
}

export interface PersistInterruptedTurnParams {
  canonicalUserId: string;
  channel: InboundBatch["originChannel"];
  minCreatedAt: number;
  compactedUntilTs: number;
  compactedUntilMsgId: string | null;
  sentParts: string[];
  err: unknown;
}

/**
 * Persists an interrupted or failed assistant turn into `raw_messages`,
 * coalescing consecutive pure-error notices when appropriate.
 */
export function persistInterruptedTurn(
  deps: { repo: HatoRepository; hatoConfig: HatoConfig },
  params: PersistInterruptedTurnParams,
): string {
  const errorSummary = summarizeErrorForContext(params.err);
  const createdAt = Math.max(Date.now(), params.minCreatedAt);
  const sentParts = params.sentParts.map((p) => p.trim()).filter(Boolean);
  const delimiter = deps.hatoConfig.gateway.bubbles.enabled
    ? deps.hatoConfig.gateway.bubbles.delimiter
    : "\n";

  if (sentParts.length === 0) {
    const resetAt = deps.repo.getSessionResetAt(params.canonicalUserId);
    const isResetBoundary =
      params.compactedUntilMsgId === null ||
      (resetAt !== null && params.compactedUntilTs <= resetAt);
    const recent = deps.repo.listRecentMessages(params.canonicalUserId, 8);
    for (let i = recent.length - 1; i >= 0; i--) {
      const msg = recent[i]!;
      if (msg.role === "user") {
        continue;
      }
      const isAfterCursor =
        msg.createdAt > params.compactedUntilTs ||
        (!isResetBoundary &&
          msg.createdAt === params.compactedUntilTs &&
          msg.id > params.compactedUntilMsgId!);
      if (msg.role === "assistant" && isAfterCursor) {
        const parsed = parsePureErrorInterruptionNotice(msg.content);
        if (parsed) {
          deps.repo.updateRawMessage(msg.id, {
            content: buildInterruptedAssistantText({
              sentParts: [],
              errorSummary,
              consecutiveCount: parsed.count + 1,
              delimiter,
            }),
            createdAt,
          });
          return msg.id;
        }
      }
      break;
    }
  }

  const saved = deps.repo.appendRawMessage({
    canonicalUserId: params.canonicalUserId,
    channel: params.channel,
    role: "assistant",
    content: buildInterruptedAssistantText({
      sentParts,
      errorSummary,
      consecutiveCount: 1,
      delimiter,
    }),
    createdAt,
  });
  return saved.id;
}

/**
 * Records an `executed_event` row when Persona sends a file via `send_file` or `send_message`.
 */
export function recordSentFileExecutedEvent(
  repo: HatoRepository,
  params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "send_file" | "send_message";
    filePath: string;
    caption?: string;
  },
): RawMessageRecord {
  const resolvedPath = resolve(params.filePath.trim());
  const name = basename(resolvedPath);
  const captionNote = params.caption?.trim()
    ? `（附言：${params.caption.trim().slice(0, 60)}）`
    : "";
  return repo.appendRawMessage({
    canonicalUserId: params.canonicalUserId,
    channel: params.channel,
    role: "executed_event",
    content: `已通过 ${params.toolName} 发送文件到 ${params.channel.toUpperCase()}: ${name} (${resolvedPath})${captionNote}`,
    createdAt: Date.now(),
  });
}

/**
 * Records an `executed_event` row when Persona dispatches a background `delegate` or `image_gen` task.
 */
export function recordDispatchedTaskExecutedEvent(
  repo: HatoRepository,
  params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "delegate" | "image_gen";
    ticketId: string;
    status: string;
    summary: string;
  },
): RawMessageRecord {
  const clippedSummary = params.summary.replace(/\s+/g, " ").trim().slice(0, 80);
  const actionLabel =
    params.toolName === "delegate"
      ? `已通过 delegate 转交后台处理 (${params.ticketId}, status=${params.status})`
      : `已通过 image_gen 启动后台生图 (${params.ticketId}, status=${params.status})`;
  return repo.appendRawMessage({
    canonicalUserId: params.canonicalUserId,
    channel: params.channel,
    role: "executed_event",
    content: clippedSummary ? `${actionLabel}: ${clippedSummary}` : actionLabel,
    createdAt: Date.now(),
  });
}
