import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { resolveLlmRetryConfig, type HatoConfig } from "../config/app.js";
import type { GoogleExplicitCacheManager } from "../config/google-explicit-cache.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import {
  buildFailedTraceSteps,
  computeTurnMetrics,
  extractTraceSteps,
  formatLlmTelemetryLog,
} from "../stats/metrics.js";
import { streamSimpleWithRetry } from "../utils/llm-retry.js";
import { summarizeError } from "../utils/logger.js";
import { convertHatoMessagesToLlm, rawRecordToAgentMessage } from "./context.js";
import { stripErrorInterruptionNotices } from "./interruption.js";

export const COMPACTION_SYSTEM_PROMPT = [
  "You are an objective context compaction assistant responsible for compressing conversation history into a concise rolling transition summary.",
  "- Write in the same language as the conversation, using neutral third-person phrasing (e.g., user / assistant) to record: main topics discussed, explicit user facts/preferences and timestamps, and unresolved items.",
  "- Do NOT adopt any persona tone, do NOT fabricate unstated events, and keep the summary concise (under 350 Chinese characters or equivalent).",
  "- Output ONLY the summary body with no greetings or meta-commentary.",
].join("\n");

export interface CompactionSummarizerDeps {
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  hatoConfig: HatoConfig;
  repo: HatoRepository;
  googleExplicitCache?: GoogleExplicitCacheManager;
  getEffectiveTimezone: (canonicalUserId: string) => string;
}

export interface CompactionBlockInput {
  canonicalUserId: string;
  previousSummary: string;
  messagesToSummarize: RawMessageRecord[];
}

function extractText(msg: AssistantMessage): string {
  return msg.content
    .filter((block): block is Extract<AssistantMessage["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/**
 * Generates a rolling compaction transition summary using the `curator` model slot.
 * Shared by Persona runtimes without coupling to any active conversation loop.
 */
export async function summarizeCompactionWithCurator(
  deps: CompactionSummarizerDeps,
  params: CompactionBlockInput,
): Promise<string> {
  const resolved = deps.modelRegistry.resolveSlot("curator");
  const systemPrompt = COMPACTION_SYSTEM_PROMPT;
  const tz = deps.getEffectiveTimezone(params.canonicalUserId);

  const agentMessages: AgentMessage[] = [];
  if (params.previousSummary.trim()) {
    agentMessages.push({
      role: "hato_compaction_summary",
      text: params.previousSummary,
      compactedUntilTs: params.messagesToSummarize[0]?.createdAt ?? Date.now(),
      timestamp: params.messagesToSummarize[0]?.createdAt ?? Date.now(),
    });
  }
  for (const row of params.messagesToSummarize) {
    if (row.role === "assistant") {
      const cleaned = stripErrorInterruptionNotices(row.content);
      if (!cleaned && row.attachments.length === 0) {
        continue;
      }
      agentMessages.push(rawRecordToAgentMessage({ ...row, content: cleaned }, deps.repo));
    } else {
      agentMessages.push(rawRecordToAgentMessage(row, deps.repo));
    }
  }

  const llmMessages: Message[] = convertHatoMessagesToLlm(agentMessages, {
    getTimezone: () => tz,
    gapMarkerThresholdMinutes: deps.hatoConfig.context.gap_marker_threshold_minutes,
    modelApi: resolved.model.api,
  });

  llmMessages.push({
    role: "user",
    content:
      "请基于以上历史对话（含已有前情摘要，如有）生成更新后的滚动过渡摘要，严格控制在 350 字以内。",
    timestamp: Date.now(),
  });

  const apiKey = deps.modelRegistry.resolveApiKeyForProvider(resolved.providerSlug);
  const scopedFetch = deps.proxyRouter.createScopedFetch(`llm-calling.${resolved.providerSlug}`);

  const compactionThinking = deps.modelRegistry.resolveSlotThinkingLevel("curator");

  const callStartPerf = performance.now();
  let firstDeltaPerf: number | null = null;
  const prevSummaryChars = params.previousSummary.trim().length;
  const baseCompactSnapshot = [
    "task: context_compaction",
    "compaction_mode: curator",
    `compacted_messages: ${params.messagesToSummarize.length}`,
    `timezone: ${tz}`,
    prevSummaryChars > 0 ? `previous_summary_chars: ${prevSummaryChars}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  let result;
  try {
    result = await deps.proxyRouter.runWithScope(`llm-calling.${resolved.providerSlug}`, async () => {
      const stream = streamSimpleWithRetry(
        () =>
          deps.modelRegistry.models.streamSimple(
            resolved.model,
            { systemPrompt, messages: llmMessages },
            {
              apiKey,
              sessionId: `${params.canonicalUserId}:compaction`,
              disableContinuation: true,
              ...(supportsCustomFetchOption(resolved.model.api) ? { fetch: scopedFetch } : {}),
              reasoning: compactionThinking === "off" ? undefined : compactionThinking,
            },
          ),
        {
          policy: resolveLlmRetryConfig(deps.hatoConfig),
          model: resolved.model,
          slot: "COMPACTION",
        },
      );
      for await (const ev of stream) {
        if (
          firstDeltaPerf === null &&
          (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "toolcall_delta") &&
          ev.delta.length > 0
        ) {
          firstDeltaPerf = performance.now();
        }
      }
      return stream.result();
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.toLowerCase().includes("cachedcontent")) {
      deps.googleExplicitCache?.invalidateForModel(resolved.providerSlug, resolved.model.id);
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - callStartPerf));
    try {
      deps.repo.insertTurnTrace({
        canonicalUserId: params.canonicalUserId,
        slot: "curator",
        provider: resolved.providerSlug,
        modelId: resolved.model.id,
        api: String(resolved.model.api),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheHitRate: 0,
        ttftMs: latencyMs,
        tps: null,
        userPreview: `[上下文压缩] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
        recalledIds: [],
        timeCardText: `${baseCompactSnapshot}\n[error] ${summarizeError(err)}`,
        toolCalls: [],
        steps: buildFailedTraceSteps([], err),
        latencyMs,
      });
    } catch {
      // Ignore trace DB error
    }
    throw err;
  }

  const nowPerf = performance.now();
  const latencyMs = Math.max(1, Math.round(nowPerf - callStartPerf));
  const ttftMs =
    firstDeltaPerf !== null ? Math.max(0, Math.round(firstDeltaPerf - callStartPerf)) : latencyMs;
  const decodeMs =
    firstDeltaPerf !== null ? Math.max(1, nowPerf - firstDeltaPerf) : undefined;

  console.log(
    formatLlmTelemetryLog({
      slot: "curator-compact",
      provider: result.provider,
      modelId: result.model,
      responseModel: result.responseModel,
      responseId: result.responseId,
      api: String(result.api),
      stopReason: result.stopReason,
      rawStopReason: result.rawStopReason,
      errorMessage: result.errorMessage,
      thinkingLevel: result.providerThinkingLevel ?? result.thinkingLevel,
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      reasoningTokens: result.usage.reasoning,
      cacheReadTokens: result.usage.cacheRead,
      cacheWriteTokens: result.usage.cacheWrite,
      cacheWrite1hTokens: result.usage.cacheWrite1h,
      costTotal: result.usage.cost.total,
      ttftMs,
      decodeMs,
      latencyMs,
      timeZone: deps.hatoConfig.owner.timezone,
    }),
  );

  const curatorMetrics = computeTurnMetrics({
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cacheReadTokens: result.usage.cacheRead,
    cacheWriteTokens: result.usage.cacheWrite,
    latencyMs,
    ttftMs,
    decodeMs,
  });

  if (result.stopReason === "error" || result.stopReason === "aborted") {
    if (result.stopReason === "error") {
      const errMsg = result.errorMessage || "Compaction summary generation failed";
      try {
        deps.repo.insertTurnTrace({
          canonicalUserId: params.canonicalUserId,
          slot: "curator",
          provider: resolved.providerSlug,
          modelId: result.model || resolved.model.id,
          api: String(result.api),
          inputTokens: result.usage.input,
          outputTokens: result.usage.output,
          cacheReadTokens: result.usage.cacheRead,
          cacheWriteTokens: result.usage.cacheWrite,
          cacheHitRate: curatorMetrics.cacheHitRate,
          ttftMs,
          tps: curatorMetrics.decodeTps,
          userPreview: `[上下文压缩] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
          recalledIds: [],
          timeCardText: `${baseCompactSnapshot}\n[error] ${summarizeError(errMsg)}`,
          toolCalls: [],
          steps: buildFailedTraceSteps([result], errMsg),
          latencyMs,
        });
      } catch {
        // Ignore trace DB error
      }
    }
    throw new Error(result.errorMessage || "Compaction summary generation failed");
  }

  deps.repo.insertTurnTrace({
    canonicalUserId: params.canonicalUserId,
    slot: "curator",
    provider: resolved.providerSlug,
    modelId: result.model || resolved.model.id,
    api: String(result.api),
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cacheReadTokens: result.usage.cacheRead,
    cacheWriteTokens: result.usage.cacheWrite,
    cacheHitRate: curatorMetrics.cacheHitRate,
    ttftMs,
    tps: curatorMetrics.decodeTps,
    userPreview: `[上下文压缩] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
    recalledIds: [],
    timeCardText: baseCompactSnapshot,
    toolCalls: [],
    steps: extractTraceSteps([result]),
    latencyMs,
  });

  return extractText(result).trim();
}
