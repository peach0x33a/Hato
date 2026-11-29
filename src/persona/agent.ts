import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  Agent,
  DEFAULT_AGENT_IDENTITY,
  type AgentMessage,
  type AgentTool,
} from "@earendil-works/pi-agent-core";
import {
  createInitialSystemMessage,
  normalizeContext,
  toToolDeclaration,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type ModelThinkingLevel,
  type Usage,
} from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../browser/runtime.js";
import {
  resolveContextCompactionMode,
  resolveLlmRetryConfig,
  resolveMemoryRecallConfig,
  resolvePromptDisabled,
  resolvePromptOrder,
  resolveSkillsDir,
  resolveWebToolLimitsConfig,
  type HatoConfig,
} from "../config/app.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import { GoogleExplicitCacheManager } from "../config/google-explicit-cache.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import type { InboundBatch, InboundMessage } from "../gateway/types.js";
import type { McpClientPool } from "../mcp/pool.js";
import { shouldAutoRecall, type MemoryRecallItem, type MemoryStore } from "../memory/store.js";
import {
  formatSkillsIndexBlock,
  loadZoneSkills,
  type SkillEntry,
} from "../skills/loader.js";
import {
  aggregateAssistantTraceMetrics,
  buildFailedTraceSteps,
  computeTurnMetrics,
  extractTraceSteps,
  formatLlmTelemetryLog,
} from "../stats/metrics.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import {
  formatLlmRetryNotice,
  streamSimpleWithRetry,
  type LlmRetryNotice,
} from "../utils/llm-retry.js";
import { formatLocalDateTime } from "../time/clock.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import {
  joinPersistedBubbles,
  splitIntoBubbles,
  type BubbleSplitOptions,
} from "./bubbles.js";
import {
  NARRATION_STYLE_ANCHOR,
  buildEphemeralContextBlock,
  buildStaticSystemPrompt,
  convertHatoMessagesToLlm,
  hydrateTranscriptFromDb,
  rawRecordToAgentMessage,
} from "./context.js";
import {
  buildInterruptedAssistantText,
  parsePureErrorInterruptionNotice,
  stripErrorInterruptionNotices,
  summarizeErrorForContext,
} from "./interruption.js";
import { loadLayeredPrompts, type LoadedLayeredPrompts } from "./prompts.js";
import { createPersonaReadOnlyTools } from "./tools.js";
import type { SelfConfigInput } from "./self-config.js";
import { sortToolsCanonically } from "./tool-disclosure.js";

export const NO_REPLY_SENTINEL = "[NO_REPLY]";
const MAX_INSPECT_TICKETS_PER_TURN = 3;

export type ActiveTurnInterruptOutcome =
  | { action: "none" }
  | { action: "aborted" }
  | { action: "steered"; shouldSendAck: boolean };

interface ActivePersonaTurnState {
  canonicalUserId: string;
  hasToolActivity: boolean;
  abortedForSupersede: boolean;
  abortedByStop: boolean;
  sentAnyBubble: boolean;
  sentSteerAck: boolean;
  promptSettled: boolean;
  unsentStopMsgExists: boolean;
  lastUserCreatedAt: number;
}

export interface PersonaTurnOutput {
  rawText: string;
  bubbles: string[];
  earlyBubbles: string[];
  silent: boolean;
  superseded: boolean;
  abortedByStop?: boolean;
  usage: Usage;
  toolCalls: string[];
  latencyMs: number;
  ttftMs: number;
  cacheHitRate: number;
  tps: number | null;
}

const COMPACTION_SYSTEM_PROMPT = [
  "You are an objective context compaction assistant responsible for compressing conversation history into a concise rolling transition summary.",
  "- Write in the same language as the conversation, using neutral third-person phrasing (e.g., user / assistant) to record: main topics discussed, explicit user facts/preferences and timestamps, and unresolved items.",
  "- Do NOT adopt any persona tone, do NOT fabricate unstated events, and keep the summary concise (under 350 Chinese characters or equivalent).",
  "- Output ONLY the summary body with no greetings or meta-commentary.",
].join("\n");

/**
 * Manages the stateful Persona pi-agent-core runtime, prefix-layered context,
 * multi-protocol scoped streaming, and rolling context compaction summarization.
 */
export class PersonaRuntime {
  private readonly agent: Agent;
  private basePersonaPrompt = "";
  private layeredPrompts: LoadedLayeredPrompts | null = null;
  private personalSkills: SkillEntry[] = [];
  private personalSkillsIndexText = "";
  private allTools: AgentTool<any>[] = [];
  private toolIndexText = "";
  private readonly googleExplicitCache: GoogleExplicitCacheManager;
  private lastTimeCardSnapshot = "";
  private activeCallStartPerf: number | null = null;
  private activeCallFirstDeltaPerf: number | null = null;
  private activeBeforeToolHook: ((toolName: string, input: unknown) => Promise<void>) | null = null;
  private activeRetryNoticeHook: ((notice: LlmRetryNotice) => Promise<void>) | null = null;
  private activeTurnRecalledMemories: MemoryRecallItem[] = [];
  private activeTurnRecalledIds = new Set<string>();
  private readonly sessionInjectedMemoryIds = new Set<string>();
  private activeTurnTailPinnedOnMessage = false;
  private activeTurn: ActivePersonaTurnState | null = null;
  private activeTurnEphemeralTail: {
    tailText: string;
    timeCardText: string;
    timestamp: number;
    anchorMessageId?: string;
    anchorAgentIndex?: number;
  } | null = null;
  private lastCompletedEphemeralTail: {
    tailText: string;
    timeCardText: string;
    timestamp: number;
    anchorMessageId?: string;
    anchorAgentIndex?: number;
  } | null = null;
  private liveTraceTracker: LiveTraceTracker | null = null;
  private readonly pendingSupersededImages = new Map<string, ImageContent[]>();
  private reloadHandler: (() => Promise<void>) | null = null;
  private syncedCompactedUntilTs = 0;
  private syncedCompactedUntilMsgId: string | null = null;
  private pendingTranscriptRefresh = false;
  private pendingToolSync = false;
  private turnPendingExecutedEvents: RawMessageRecord[] = [];
  private stopTicketsHandler:
    | ((
        canonicalUserId: string,
        ticketId?: string,
      ) => Promise<{ stopped: Array<{ id: string; briefTitle: string }>; message: string }>)
    | null = null;
  private readonly turnDispatchedTicketIds = new Set<string>();
  private turnInspectTicketsCount = 0;
  private turnWebToolCallCount = 0;
  private turnConsecutiveWebFailures = 0;

  private resetTurnCounters(): void {
    this.turnInspectTicketsCount = 0;
    this.turnWebToolCallCount = 0;
    this.turnConsecutiveWebFailures = 0;
  }
  private delegateHandler:
    | ((input: {
        canonicalUserId: string;
        originChannel: InboundBatch["originChannel"];
        hint: string;
        urgency?: "normal" | "high";
        deliverFiles?: boolean;
      }) => { ticketId: string; status: string })
    | null = null;
  private imageGenHandler:
    | ((input: {
        canonicalUserId: string;
        originChannel: InboundBatch["originChannel"];
        prompt: string;
        model?: string;
        size?: string;
        quality?: string;
        n?: number;
        filename?: string;
        referenceImagePaths?: string[];
        deliverFiles?: boolean;
      }) => { ticketId: string; status: string })
    | null = null;
  private sendFileHandler:
    | ((input: {
        channel: InboundBatch["originChannel"];
        strictChannel?: boolean;
        path: string;
        caption?: string;
      }) => Promise<{ ok: boolean; message: string }>)
    | null = null;
  private sendMessageHandler:
    | ((input: {
        canonicalUserId: string;
        channel: InboundBatch["originChannel"];
        text?: string;
        filePath?: string;
        caption?: string;
      }) => Promise<{ ok: boolean; message: string }>)
    | null = null;
  private sensitiveFileConfirmHandler:
    | ((input: {
        canonicalUserId: string;
        channel: InboundBatch["originChannel"];
        strictChannel?: boolean;
        path: string;
        caption?: string;
        text?: string;
      }) => Promise<{ ok: boolean; ticketId?: string; message: string }>)
    | null = null;
  private selfConfigConfirmHandler:
    | ((input: {
        canonicalUserId: string;
        channel: InboundBatch["originChannel"];
        action: SelfConfigInput;
        summaryTitle: string;
        promptText: string;
      }) => Promise<{ ok: boolean; ticketId: string; message: string }>)
    | null = null;
  private activePhotoSender: SendPhotoToUserFn | null = null;
  private renderMarkdownImageHandler:
    | ((markdown: string, options?: { theme?: "light" | "dark" }) => Promise<Buffer>)
    | null = null;
  private botProfileHandler:
    | ((input: {
        platform: "tg" | "qq";
        action: "inspect" | "update" | "remove_avatar";
        name?: string;
        description?: string;
        shortDescription?: string;
        avatarPath?: string;
      }) => Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }>)
    | null = null;
  private stickerHandlers: {
    onSearch: (input: { canonicalUserId: string; query: string; emotion?: string; limit?: number }) => Promise<string>;
    onSend: (input: { canonicalUserId: string; stickerId: string; channel: InboundBatch["originChannel"]; strictChannel: boolean }) => Promise<{ ok: boolean; message: string }>;
    onSave: (input: { canonicalUserId: string; path?: string; packUrl?: string; note?: string; source?: "user_send" | "auto_save" }) => Promise<{ ok: boolean; message: string }>;
    onCollect: (input: { canonicalUserId: string; action: "start" | "stop" | "status" }) => Promise<{ ok: boolean; message: string }>;
  } | null = null;
  private notebookHandlers: {
    onSave: (input: {
      canonicalUserId: string;
      summary: string;
      reason: string;
      title?: string;
      content?: string;
      imagePath?: string;
      tags?: string[];
    }) => Promise<{ ok: boolean; message: string; entryId?: string }>;
    onSearch: (input: {
      canonicalUserId: string;
      query?: string;
      kind?: "all" | "text" | "image" | "mixed";
      limit?: number;
    }) => Promise<string>;
    onRead: (input: {
      canonicalUserId: string;
      entryId: string;
    }) => Promise<{ ok: boolean; text: string; imagePath?: string | null }>;
    onManage: (input: {
      canonicalUserId: string;
      action: "update" | "delete";
      entryId: string;
      title?: string;
      summary?: string;
      reason?: string;
      content?: string;
      tags?: string[];
      imagePath?: string;
      removeImage?: boolean;
    }) => Promise<{ ok: boolean; message: string }>;
  } | null = null;
  private activeTurnOriginChannel: InboundBatch["originChannel"] = "tg";

  constructor(
    private hatoConfig: HatoConfig,
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    private readonly browserRuntime?: BrowserRuntime,
    private memoryStore: MemoryStore | null = null,
    private readonly hatoConfigPath = "config/hato.toml",
    private readonly mcpPool: McpClientPool | null = null,
  ) {
    this.googleExplicitCache = new GoogleExplicitCacheManager({
      proxyRouter: this.proxyRouter,
    });
    this.reloadPrompt();
    const resolved = this.modelRegistry.resolveSlot("persona");
    const canonicalUserId = this.hatoConfig.owner.canonical_user_id;
    this.allTools = sortToolsCanonically(this.buildPersonaTools());
    this.toolIndexText = "";
    const tools = this.allTools;

    const initialHistory = hydrateTranscriptFromDb(this.repo, canonicalUserId);
    const initialWm = this.repo.getWorkingMemory(canonicalUserId);
    this.syncedCompactedUntilTs = initialWm.compactedUntilTs;
    this.syncedCompactedUntilMsgId = initialWm.compactedUntilMsgId;

    this.agent = new Agent({
      initialState: {
        systemPrompt: buildStaticSystemPrompt(
          this.basePersonaPrompt,
          this.repo,
          this.personalSkillsIndexText,
          this.toolIndexText,
          this.getBubbleOptions(),
        ),
        model: resolved.model,
        thinkingLevel: this.modelRegistry.resolveSlotThinkingLevel("persona"),
        tools,
        messages: initialHistory,
      },
      steeringMode: "all",
      sessionId: canonicalUserId,
      getApiKey: (provider) => this.modelRegistry.resolveApiKeyForProvider(provider),
      streamFn: (model, context, options) => {
        const scopedFetch = this.proxyRouter.createScopedFetch(`llm-calling.${model.provider}`);
        const baseOnPayload = options?.onPayload;
        return streamSimpleWithRetry(
          () => {
            this.activeCallStartPerf = performance.now();
            this.activeCallFirstDeltaPerf = null;
            return this.proxyRouter.runWithScope(`llm-calling.${model.provider}`, () =>
              Promise.resolve(
                this.modelRegistry.models.streamSimple(model, context, {
                  ...options,
                  ...(supportsCustomFetchOption(model.api) ? { fetch: scopedFetch } : {}),
                  onPayload: async (payload, targetModel) => {
                    const userModified = baseOnPayload
                      ? await baseOnPayload(payload, targetModel)
                      : undefined;
                    const effectivePayload = userModified !== undefined ? userModified : payload;
                    if (targetModel.api !== "google-generative-ai") {
                      return userModified;
                    }
                    const resolvedPersona = this.modelRegistry.resolveSlot("persona");
                    if (!resolvedPersona.explicitCache) {
                      return userModified;
                    }
                    const apiKey =
                      options?.apiKey ??
                      this.modelRegistry.resolveApiKeyForProvider(targetModel.provider);
                    const ttlMinutes = resolvedPersona.cacheTtlMinutes;
                    const cachedPayload = await this.googleExplicitCache.preparePayload({
                      model: targetModel,
                      apiKey,
                      payload: effectivePayload,
                      ttlMinutes,
                    });
                    return cachedPayload !== undefined ? cachedPayload : userModified;
                  },
                }),
              ),
            );
          },
          {
            policy: resolveLlmRetryConfig(this.hatoConfig),
            signal: options?.signal,
            model,
            slot: "PERSONA",
            onFirstDelta: () => {
              if (this.activeCallFirstDeltaPerf === null) {
                this.activeCallFirstDeltaPerf = performance.now();
              }
            },
            onRetryNotice: async (notice) => {
              if (/cachedContent/i.test(notice.errorSummary ?? "")) {
                this.googleExplicitCache.invalidateForModel(model.provider, model.id);
              }
              await this.activeRetryNoticeHook?.(notice);
            },
          },
        );
      },
      transformContext: async (messages) => {
        if (this.activeTurnTailPinnedOnMessage) {
          return messages;
        }
        const frozen = this.activeTurnEphemeralTail;
        if (frozen) {
          return [
            ...messages,
            {
              role: "hato_ephemeral_tail",
              text: frozen.tailText,
              timestamp: frozen.timestamp,
              anchorMessageId: frozen.anchorMessageId,
              anchorAgentIndex: frozen.anchorAgentIndex,
            },
          ];
        }
        const nowMs = Date.now();
        const { tailText } = buildEphemeralContextBlock({
          nowMs,
          repo: this.repo,
          canonicalUserId,
          baseTimezone: this.hatoConfig.owner.timezone,
          quietHours: this.hatoConfig.owner.quiet_hours,
          recalledMemories: this.activeTurnRecalledMemories,
        });
        this.lastTimeCardSnapshot = tailText;
        return [
          ...messages,
          {
            role: "hato_ephemeral_tail",
            text: tailText,
            timestamp: nowMs,
          },
        ];
      },
      prepareNextTurnWithContext: (lastTurn) => ({
        context: {
          ...lastTurn.context,
          tools: this.agent.state.tools.slice(),
        },
        thinkingLevel: this.agent.state.thinkingLevel,
      }),
      convertToLlm: (messages) => {
        return convertHatoMessagesToLlm(messages, {
          getTimezone: () => this.getEffectiveTimezone(canonicalUserId),
          gapMarkerThresholdMinutes: this.hatoConfig.context.gap_marker_threshold_minutes,
          modelApi: this.agent.state.model?.api,
        });
      },
    });
  }

  updateConfig(nextConfig: HatoConfig, nextMemoryStore?: MemoryStore | null): void {
    this.hatoConfig = nextConfig;
    if (nextMemoryStore !== undefined) {
      this.memoryStore = nextMemoryStore;
    }
    this.browserRuntime?.updateConfig(nextConfig);
    this.reloadPrompt();
    // Avoid clobbering in-flight agent.state.messages if triggered by self_config mid-turn.
    if (!this.activeTurn) {
      this.syncTools();
      this.refreshTranscriptFromDb();
    } else {
      this.pendingToolSync = true;
      this.pendingTranscriptRefresh = true;
    }
  }

  setReloadHandler(handler: (() => Promise<void>) | null): void {
    this.reloadHandler = handler;
  }

  getActiveTurnOriginChannel(): InboundBatch["originChannel"] {
    return this.activeTurnOriginChannel;
  }

  async sendPhotoInActiveTurn(photo: Buffer, caption?: string): Promise<boolean> {
    if (!this.activePhotoSender) return false;
    await this.activePhotoSender(photo, caption);
    return true;
  }

  setDelegateHandler(
    handler:
      | ((input: {
          canonicalUserId: string;
          originChannel: InboundBatch["originChannel"];
          hint: string;
          urgency?: "normal" | "high";
          deliverFiles?: boolean;
        }) => { ticketId: string; status: string })
      | null,
  ): void {
    this.delegateHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
      this.refreshTranscriptFromDb();
    }
  }

  setImageGenHandler(
    handler:
      | ((input: {
          canonicalUserId: string;
          originChannel: InboundBatch["originChannel"];
          prompt: string;
          model?: string;
          size?: string;
          quality?: string;
          n?: number;
          filename?: string;
          referenceImagePaths?: string[];
          deliverFiles?: boolean;
        }) => { ticketId: string; status: string })
      | null,
  ): void {
    this.imageGenHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
      this.refreshTranscriptFromDb();
    }
  }

  setSendFileHandler(
    handler:
      | ((input: {
          channel: InboundBatch["originChannel"];
          strictChannel?: boolean;
          path: string;
          caption?: string;
        }) => Promise<{ ok: boolean; message: string }>)
      | null,
  ): void {
    this.sendFileHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setRenderMarkdownImageHandler(
    handler:
      | ((markdown: string, options?: { theme?: "light" | "dark" }) => Promise<Buffer>)
      | null,
  ): void {
    this.renderMarkdownImageHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setSendMessageHandler(
    handler:
      | ((input: {
          canonicalUserId: string;
          channel: InboundBatch["originChannel"];
          text?: string;
          filePath?: string;
          caption?: string;
        }) => Promise<{ ok: boolean; message: string }>)
      | null,
  ): void {
    this.sendMessageHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setSensitiveFileConfirmHandler(
    handler:
      | ((input: {
          canonicalUserId: string;
          channel: InboundBatch["originChannel"];
          strictChannel?: boolean;
          path: string;
          caption?: string;
          text?: string;
        }) => Promise<{ ok: boolean; ticketId?: string; message: string }>)
      | null,
  ): void {
    this.sensitiveFileConfirmHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setSelfConfigConfirmHandler(
    handler:
      | ((input: {
          canonicalUserId: string;
          channel: InboundBatch["originChannel"];
          action: SelfConfigInput;
          summaryTitle: string;
          promptText: string;
        }) => Promise<{ ok: boolean; ticketId: string; message: string }>)
      | null,
  ): void {
    this.selfConfigConfirmHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setStopTicketsHandler(
    handler:
      | ((
          canonicalUserId: string,
          ticketId?: string,
        ) => Promise<{ stopped: Array<{ id: string; briefTitle: string }>; message: string }>)
      | null,
  ): void {
    this.stopTicketsHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setStickerHandlers(
    handlers: {
      onSearch: (input: { canonicalUserId: string; query: string; emotion?: string; limit?: number }) => Promise<string>;
      onSend: (input: { canonicalUserId: string; stickerId: string; channel: InboundBatch["originChannel"]; strictChannel: boolean }) => Promise<{ ok: boolean; message: string }>;
      onSave: (input: { canonicalUserId: string; path?: string; packUrl?: string; note?: string; source?: "user_send" | "auto_save" }) => Promise<{ ok: boolean; message: string }>;
      onCollect: (input: { canonicalUserId: string; action: "start" | "stop" | "status" }) => Promise<{ ok: boolean; message: string }>;
    } | null,
  ): void {
    this.stickerHandlers = handlers;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setNotebookHandlers(
    handlers: {
      onSave: (input: {
        canonicalUserId: string;
        summary: string;
        reason: string;
        title?: string;
        content?: string;
        imagePath?: string;
        tags?: string[];
      }) => Promise<{ ok: boolean; message: string; entryId?: string }>;
      onSearch: (input: {
        canonicalUserId: string;
        query?: string;
        kind?: "all" | "text" | "image" | "mixed";
        limit?: number;
      }) => Promise<string>;
      onRead: (input: {
        canonicalUserId: string;
        entryId: string;
      }) => Promise<{ ok: boolean; text: string; imagePath?: string | null }>;
      onManage: (input: {
        canonicalUserId: string;
        action: "update" | "delete";
        entryId: string;
        title?: string;
        summary?: string;
        reason?: string;
        content?: string;
        tags?: string[];
        imagePath?: string;
        removeImage?: boolean;
      }) => Promise<{ ok: boolean; message: string }>;
    } | null,
  ): void {
    this.notebookHandlers = handlers;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setBotProfileHandler(
    handler:
      | ((input: {
          platform: "tg" | "qq";
          action: "inspect" | "update" | "remove_avatar";
          name?: string;
          description?: string;
          shortDescription?: string;
          avatarPath?: string;
        }) => Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }>)
      | null,
  ): void {
    this.botProfileHandler = handler;
    if (!this.activeTurn) {
      this.syncTools();
    }
  }

  setMemoryStore(nextMemoryStore: MemoryStore | null): void {
    this.memoryStore = nextMemoryStore;
  }

  setLiveTraceTracker(tracker: LiveTraceTracker | null): void {
    this.liveTraceTracker = tracker;
  }

  syncThinkingLevelFromRegistry(): void {
    this.agent.state.thinkingLevel = this.modelRegistry.resolveSlotThinkingLevel("persona");
  }

  reloadPrompt(): void {
    this.layeredPrompts = loadLayeredPrompts(
      this.hatoConfig.paths.prompts_dir,
      resolvePromptOrder(this.hatoConfig),
      resolvePromptDisabled(this.hatoConfig),
    );
    this.basePersonaPrompt = this.layeredPrompts.combinedText;
    this.personalSkills = loadZoneSkills(resolveSkillsDir(this.hatoConfig), "personal");
    this.personalSkillsIndexText = formatSkillsIndexBlock(this.personalSkills);
  }

  syncTools(): void {
    this.allTools = sortToolsCanonically(this.buildPersonaTools());
    this.toolIndexText = "";
    this.agent.state.tools = this.allTools;
  }

  getToolIndexText(): string {
    return this.toolIndexText;
  }

  getPersonalSkills(): readonly SkillEntry[] {
    return this.personalSkills;
  }

  getLayeredPrompts(): LoadedLayeredPrompts | null {
    return this.layeredPrompts;
  }

  getBasePersonaPrompt(): string {
    return this.basePersonaPrompt;
  }

  private getBubbleOptions(): BubbleSplitOptions {
    return {
      enabled: this.hatoConfig.gateway.bubbles.enabled,
      maxPerTurn: this.hatoConfig.gateway.bubbles.max_per_turn,
      delimiter: this.hatoConfig.gateway.bubbles.delimiter,
    };
  }

  refreshTranscriptFromDb(options?: { force?: boolean }): void {
    if (this.activeTurn && !options?.force) {
      this.pendingTranscriptRefresh = true;
      return;
    }
    const canonicalUserId = this.hatoConfig.owner.canonical_user_id;
    const systemPromptText = buildStaticSystemPrompt(
      this.basePersonaPrompt,
      this.repo,
      this.personalSkillsIndexText,
      this.toolIndexText,
      this.getBubbleOptions(),
    );
    const leadingSystem = createInitialSystemMessage(
      systemPromptText,
      this.agent.state.tools.map(toToolDeclaration),
    );
    const history = hydrateTranscriptFromDb(this.repo, canonicalUserId);
    this.agent.state.messages = leadingSystem ? [leadingSystem, ...history] : history;
    const wm = this.repo.getWorkingMemory(canonicalUserId);
    this.syncedCompactedUntilTs = wm.compactedUntilTs;
    this.syncedCompactedUntilMsgId = wm.compactedUntilMsgId;
    this.pendingTranscriptRefresh = false;
    this.lastCompletedEphemeralTail = null;
    this.sessionInjectedMemoryIds.clear();
  }

  private syncTranscriptIfDrifted(canonicalUserId: string): void {
    const wm = this.repo.getWorkingMemory(canonicalUserId);
    if (
      wm.compactedUntilTs !== this.syncedCompactedUntilTs ||
      wm.compactedUntilMsgId !== this.syncedCompactedUntilMsgId
    ) {
      this.refreshTranscriptFromDb();
    }
  }

  private pruneTurnPayloadBloat(): void {
    const messages = this.agent.state.messages;
    if (messages.length === 0) return;

    let changed = false;
    const pruned = messages.map((msg): AgentMessage => {
      if (msg.role === "hato_user_batch") {
        if (msg.images.length > 0) {
          changed = true;
          return { ...msg, images: [] };
        }
        return msg;
      }

      if (msg.role === "user" && Array.isArray(msg.content)) {
        const hasImage = msg.content.some((part) => part.type === "image");
        if (!hasImage) return msg;
        changed = true;
        const filtered = msg.content.filter((part) => part.type !== "image");
        return {
          ...msg,
          content:
            filtered.length > 0
              ? filtered
              : [{ type: "text", text: "[历史图片内容已省略]" }],
        };
      }

      if (msg.role === "toolResult" && Array.isArray(msg.content)) {
        const hasImage = msg.content.some((part) => part.type === "image");
        if (!hasImage) return msg;
        changed = true;
        const filtered = msg.content.filter((part) => part.type !== "image");
        return {
          ...msg,
          content:
            filtered.length > 0
              ? filtered
              : [{ type: "text", text: "[工具返回的历史图片已省略]" }],
        };
      }

      return msg;
    });

    if (changed) {
      this.agent.state.messages = pruned;
      this.lastCompletedEphemeralTail = null;
    }
  }

  private buildPersonaTools(): AgentTool<any>[] {
    const canonicalUserId = this.hatoConfig.owner.canonical_user_id;
    return createPersonaReadOnlyTools({
      repo: this.repo,
      canonicalUserId,
      getTimezone: () => this.getEffectiveTimezone(canonicalUserId),
      getHatoConfig: () => this.hatoConfig,
      proxyRouter: this.proxyRouter,
      browserRuntime: this.browserRuntime,
      getMemoryStore: () => this.memoryStore,
      enableReadSkillTool: this.personalSkills.length > 0,
      extraTools: [...(this.mcpPool?.getToolsForZone("personal") ?? [])],
      onBeforeWebTool: (toolName) => {
        const limits = resolveWebToolLimitsConfig(this.hatoConfig);
        if (this.turnConsecutiveWebFailures >= limits.maxConsecutiveFailures) {
          return `Web tool (${toolName}) has failed ${this.turnConsecutiveWebFailures} consecutive times this turn (circuit breaker triggered). Stop searching/fetching and answer directly from existing context or inform the user that external lookup is temporarily unavailable.`;
        }
        if (this.turnWebToolCallCount >= limits.maxToolCallsPerTurn) {
          return `Per-turn web search/fetch limit reached (${limits.maxToolCallsPerTurn} calls). Stop calling ${toolName} and answer now based on already gathered information.`;
        }
        this.turnWebToolCallCount += 1;
        return null;
      },
      onAfterWebTool: (_toolName, ok) => {
        if (ok) {
          this.turnConsecutiveWebFailures = 0;
        } else {
          this.turnConsecutiveWebFailures += 1;
        }
      },
      onBeforeInspectTickets: (input) => {
        const targetId = input.ticketId?.trim();
        if (
          this.turnDispatchedTicketIds.size > 0 &&
          (!targetId || this.turnDispatchedTicketIds.has(targetId))
        ) {
          return `Task (${[...this.turnDispatchedTicketIds].join(", ")}) was just dispatched asynchronously in this turn; the system will notify you automatically upon completion. Do NOT poll with inspect_tickets. Reply briefly to the user and end this turn.`;
        }
        this.turnInspectTicketsCount += 1;
        if (this.turnInspectTicketsCount > MAX_INSPECT_TICKETS_PER_TURN) {
          return `Per-turn inspect_tickets limit reached (${MAX_INSPECT_TICKETS_PER_TURN} calls). Background tasks are still running asynchronously and will notify you upon completion. Stop polling and reply to the user directly.`;
        }
        return null;
      },
      ...(this.stopTicketsHandler
        ? {
            onCancelTicket: async (input: { ticketId?: string }) =>
              this.stopTicketsHandler!(canonicalUserId, input.ticketId),
          }
        : {}),
      ...(this.delegateHandler
        ? {
            onDelegate: (input: { hint: string; urgency?: "normal" | "high"; deliverFiles?: boolean }) => {
              const targetChannel = this.activeTurnOriginChannel;
              const res = this.delegateHandler!({
                canonicalUserId,
                originChannel: targetChannel,
                hint: input.hint,
                urgency: input.urgency,
                deliverFiles: input.deliverFiles,
              });
              if (res.ticketId) {
                this.turnDispatchedTicketIds.add(res.ticketId);
                this.recordDispatchedTaskEvent({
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
      ...(this.imageGenHandler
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
              const targetChannel = this.activeTurnOriginChannel;
              const res = this.imageGenHandler!({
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
                this.turnDispatchedTicketIds.add(res.ticketId);
                this.recordDispatchedTaskEvent({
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
      ...(this.sendFileHandler
        ? {
            onSendFile: async (input: {
              path: string;
              caption?: string;
              channel?: "current" | "tg" | "qq";
            }) => {
              const explicit = input.channel && input.channel !== "current" ? input.channel : undefined;
              const targetChannel = explicit ?? this.activeTurnOriginChannel;
              const res = await this.sendFileHandler!({
                channel: targetChannel,
                strictChannel: Boolean(explicit),
                path: input.path,
                caption: input.caption,
              });
              if (res.ok) {
                this.recordSentFileEvent({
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
      ...(this.sendMessageHandler
        ? {
            onSendMessage: async (input: {
              channel: InboundBatch["originChannel"];
              text?: string;
              filePath?: string;
              caption?: string;
            }) => {
              const res = await this.sendMessageHandler!({
                canonicalUserId,
                channel: input.channel,
                text: input.text,
                filePath: input.filePath,
                caption: input.caption,
              });
              if (res.ok && input.filePath && input.channel !== "web") {
                this.recordSentFileEvent({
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
      ...(this.sensitiveFileConfirmHandler
        ? {
            onRequestSensitiveFileConfirm: (input: {
              channel: "current" | "tg" | "qq" | "web";
              path: string;
              caption?: string;
              text?: string;
            }) => {
              const explicit = input.channel !== "current" ? input.channel : undefined;
              return this.sensitiveFileConfirmHandler!({
                canonicalUserId,
                channel: explicit ?? this.activeTurnOriginChannel,
                strictChannel: Boolean(explicit),
                path: input.path,
                caption: input.caption,
                text: input.text,
              });
            },
          }
        : {}),
      ...(this.selfConfigConfirmHandler
        ? {
            onRequestSelfConfigConfirm: (input: {
              action: SelfConfigInput;
              summaryTitle: string;
              promptText: string;
            }) =>
              this.selfConfigConfirmHandler!({
                canonicalUserId,
                channel: this.activeTurnOriginChannel,
                action: input.action,
                summaryTitle: input.summaryTitle,
                promptText: input.promptText,
              }),
          }
        : {}),
      ...(this.botProfileHandler ? { onBotProfile: this.botProfileHandler } : {}),
      ...(this.renderMarkdownImageHandler
        ? {
            onRenderMarkdownImage: async (input: {
              markdown: string;
              theme?: "light" | "dark";
              caption?: string;
            }) => {
              if (!this.activePhotoSender) {
                return { ok: false, message: "当前对话渠道暂不支持直接发送图片。" };
              }
              try {
                const buffer = await this.renderMarkdownImageHandler!(input.markdown, {
                  theme: input.theme ?? "light",
                });
                await this.activePhotoSender(buffer, input.caption);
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
      ...(this.stickerHandlers
        ? {
            onStickerSearch: (input: { query: string; emotion?: string; limit?: number }) =>
              this.stickerHandlers!.onSearch({
                canonicalUserId,
                query: input.query,
                emotion: input.emotion,
                limit: input.limit,
              }),
            onSendSticker: (input: { stickerId: string; channel?: "current" | "tg" | "qq" }) => {
              const explicit = input.channel && input.channel !== "current" ? input.channel : undefined;
              return this.stickerHandlers!.onSend({
                canonicalUserId,
                stickerId: input.stickerId,
                channel: explicit ?? this.activeTurnOriginChannel,
                strictChannel: Boolean(explicit),
              });
            },
            onStickerSave: (input: {
              path?: string;
              packUrl?: string;
              note?: string;
              source?: "user_send" | "auto_save";
            }) =>
              this.stickerHandlers!.onSave({
                canonicalUserId,
                path: input.path,
                packUrl: input.packUrl,
                note: input.note,
                source: input.source,
              }),
            onStickerCollect: (input: { action: "start" | "stop" | "status" }) =>
              this.stickerHandlers!.onCollect({
                canonicalUserId,
                action: input.action,
              }),
          }
        : {}),
      ...(this.notebookHandlers
        ? {
            onNotebookSave: (input: {
              summary: string;
              reason: string;
              title?: string;
              content?: string;
              imagePath?: string;
              tags?: string[];
            }) =>
              this.notebookHandlers!.onSave({
                canonicalUserId,
                ...input,
              }),
            onNotebookSearch: (input: {
              query?: string;
              kind?: "all" | "text" | "image" | "mixed";
              limit?: number;
            }) =>
              this.notebookHandlers!.onSearch({
                canonicalUserId,
                ...input,
              }),
            onNotebookRead: (input: { entryId: string }) =>
              this.notebookHandlers!.onRead({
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
              this.notebookHandlers!.onManage({
                canonicalUserId,
                ...input,
              }),
          }
        : {}),
      selfConfigDeps: {
        hatoConfigPath: this.hatoConfigPath,
        getHatoConfig: () => this.hatoConfig,
        getModelRegistry: () => this.modelRegistry,
        repo: this.repo,
        onThinkingUpdated: (slot, effectiveLevel) => {
          if (slot === "persona") {
            this.agent.state.thinkingLevel = effectiveLevel as ModelThinkingLevel;
          }
        },
        onReloadRuntime: async () => {
          if (this.activeTurn) {
            this.pendingTranscriptRefresh = true;
          }
          if (this.reloadHandler) {
            await this.reloadHandler();
          } else {
            this.reloadPrompt();
            if (!this.activeTurn) {
              this.syncTools();
              this.refreshTranscriptFromDb();
            }
          }
        },
      },
      onSetThinkingLevel: (input) => {
        const targetSlot = input.slot ?? "persona";
        const requestedScope = input.scope ?? "turn";
        const scope: "persist" | "turn" =
          requestedScope === "turn" && targetSlot === "persona" ? "turn" : "persist";
        if (scope === "turn") {
          const resolved = this.modelRegistry.resolveSlot("persona");
          const effective = this.modelRegistry.resolveSlotThinkingLevel(
            "persona",
            input.level === "auto" ? undefined : (input.level as ModelThinkingLevel),
          );
          this.agent.state.thinkingLevel = effective;
          return {
            ok: true,
            slot: "persona",
            requested: input.level,
            effective,
            scope: "turn",
            reasoningSupported: Boolean(resolved.model.reasoning),
          };
        }
        const updated = this.modelRegistry.setSlotThinkingOverride(
          targetSlot,
          input.level === "auto" ? null : input.level,
        );
        if (updated.slot === "persona") {
          this.agent.state.thinkingLevel = updated.effective;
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
      onMemoryRecalled: (ids) => {
        for (const id of ids) this.activeTurnRecalledIds.add(id);
      },
      onBeforeToolExecute: async (toolName, input) => {
        if (this.activeBeforeToolHook) {
          await this.activeBeforeToolHook(toolName, input);
        }
      },
    });
  }

  /**
   * Reset in-memory session transcript and cached turn snapshot after /new.
   */
  resetSession(): void {
    this.lastTimeCardSnapshot = "";
    this.lastCompletedEphemeralTail = null;
    this.sessionInjectedMemoryIds.clear();
    this.pendingSupersededImages.clear();
    this.agent.clearAllQueues();
    this.agent.state.tools = this.allTools;
    this.refreshTranscriptFromDb();
  }

  /**
   * Handle a new user message arriving while a Persona turn is active:
   * - Before any tool call or sent bubble: abort stale generation so messages merge & re-think.
   * - During an active tool / long-task turn: preserve progress and steer the new message into
   *   the live agent loop (sending "知道了" at most once per turn).
   */
  handleIncomingDuringActiveTurn(msg: InboundMessage): ActiveTurnInterruptOutcome {
    const turn = this.activeTurn;
    if (!turn || turn.canonicalUserId !== msg.canonicalUserId || turn.promptSettled) {
      return { action: "none" };
    }

    if (!turn.hasToolActivity && !turn.sentAnyBubble) {
      turn.abortedForSupersede = true;
      this.agent.abort();
      return { action: "aborted" };
    }

    const createdAt = Math.max(msg.timestampMs, Date.now(), turn.lastUserCreatedAt + 1);
    turn.lastUserCreatedAt = createdAt;

    const savedSteerMsg = this.repo.appendRawMessage({
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      platformMsgId: msg.platformMsgId,
      replyToId: msg.replyToPlatformMsgId ?? null,
      role: "user",
      content: msg.text,
      attachments: msg.attachments,
      createdAt,
    });

    const steerAgentMsg = rawRecordToAgentMessage(savedSteerMsg, this.repo);
    if (steerAgentMsg.role === "hato_user_batch") {
      if (msg.images && msg.images.length > 0) {
        steerAgentMsg.images = msg.images.slice(0, 4);
      }
      if (turn.unsentStopMsgExists) {
        steerAgentMsg.text = `[补充消息（上一条草稿尚未发给用户，请结合已完成的结果与本次补充合并后一次性回复）]\n${steerAgentMsg.text}`;
      }
    }

    this.agent.steer(steerAgentMsg);
    const shouldSendAck = !turn.sentSteerAck;
    turn.sentSteerAck = true;
    return { action: "steered", shouldSendAck };
  }

  /**
   * Abort the currently running Persona turn if no tool or reply bubble has started yet.
   */
  abortIfUnsent(canonicalUserId?: string): boolean {
    if (!this.activeTurn) return false;
    if (canonicalUserId && this.activeTurn.canonicalUserId !== canonicalUserId) return false;
    if (this.activeTurn.hasToolActivity || this.activeTurn.sentAnyBubble) return false;
    this.activeTurn.abortedForSupersede = true;
    this.agent.abort();
    return true;
  }

  /**
   * Forcefully abort any currently running Persona turn (used by /stop).
   */
  abortActiveTurn(canonicalUserId?: string): boolean {
    if (!this.activeTurn) return false;
    if (canonicalUserId && this.activeTurn.canonicalUserId !== canonicalUserId) return false;
    this.activeTurn.abortedByStop = true;
    this.agent.abort();
    return true;
  }

  getEffectiveTimezone(canonicalUserId: string): string {
    const override = this.repo.getActiveScheduleOverride(canonicalUserId, Date.now());
    return override?.tempTimezone || this.hatoConfig.owner.timezone;
  }

  async handleUserBatch(
    batch: InboundBatch,
    loadedImages: ImageContent[] = [],
    options?: {
      sendPhotoToUser?: SendPhotoToUserFn;
      sendBubblesToUser?: (bubbles: string[]) => Promise<void>;
      onRetryNotice?: (message: string, notice: LlmRetryNotice) => Promise<void>;
      shouldSuppressSend?: () => boolean;
      signal?: AbortSignal;
    },
  ): Promise<PersonaTurnOutput> {
    const canonicalUserId = batch.canonicalUserId;
    this.activeTurnOriginChannel = batch.originChannel;
    const resolved = this.modelRegistry.resolveSlot("persona");
    this.agent.state.model = resolved.model;
    this.agent.state.thinkingLevel = this.modelRegistry.resolveSlotThinkingLevel("persona");
    this.syncTranscriptIfDrifted(canonicalUserId);
    this.turnPendingExecutedEvents = [];
    this.turnDispatchedTicketIds.clear();
    this.resetTurnCounters();

    const wmState = this.repo.getWorkingMemory(canonicalUserId);
    const userCreatedAt = Math.max(
      batch.lastTimestampMs,
      Date.now(),
      wmState.compactedUntilTs + 1,
    );

    let persistedContent = batch.combinedText;
    if (batch.replyToText?.trim()) {
      const hasDbMatch = batch.replyToPlatformMsgId
        ? Boolean(this.repo.findMessageByPlatformId(batch.originChannel, batch.replyToPlatformMsgId))
        : false;
      if (!hasDbMatch) {
        const quotedPreview = batch.replyToText.replace(/\s+/g, " ").trim().slice(0, 140);
        if (quotedPreview) {
          persistedContent = `[Reply to quoted message: "${quotedPreview}"]\n${persistedContent}`;
        }
      }
    }

    const savedUserMsg = this.repo.appendRawMessage({
      canonicalUserId,
      channel: batch.originChannel,
      platformMsgId: batch.latestPlatformMsgId,
      replyToId: batch.replyToPlatformMsgId ?? null,
      role: "user",
      content: persistedContent,
      attachments: batch.attachments,
      createdAt: userCreatedAt,
    });
    this.repo.resolveFiredOpenLoopsOnUserReply(canonicalUserId);

    const priorImages = this.pendingSupersededImages.get(canonicalUserId) ?? [];
    const effectiveImages = [...priorImages, ...loadedImages].slice(0, 4);

    const userAgentMsg = rawRecordToAgentMessage(savedUserMsg, this.repo);
    if (userAgentMsg.role === "hato_user_batch" && effectiveImages.length > 0) {
      userAgentMsg.images = effectiveImages;
    }

    const turnState: ActivePersonaTurnState = {
      canonicalUserId,
      hasToolActivity: false,
      abortedForSupersede: false,
      abortedByStop: false,
      sentAnyBubble: false,
      sentSteerAck: false,
      promptSettled: false,
      unsentStopMsgExists: false,
      lastUserCreatedAt: savedUserMsg.createdAt,
    };
    this.activeTurn = turnState;
    const onTurnAbort = () => {
      if (this.activeTurn === turnState) {
        turnState.abortedByStop = true;
        this.agent.abort();
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        turnState.abortedByStop = true;
      } else {
        options.signal.addEventListener("abort", onTurnAbort, { once: true });
      }
    }
    this.agent.clearAllQueues();

    const startIndex = this.agent.state.messages.length;
    const turnStartPerf = performance.now();
    const userPreview = batch.combinedText.replace(/\s+/g, " ").trim().slice(0, 60) || null;
    const liveTraceId = `live_persona_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const preReplyState: {
      latestToolUseMsg: AssistantMessage | null;
      flushedInTurn: boolean;
      sentMessageRefs: Set<AssistantMessage>;
      sentBubbles: string[];
    } = {
      latestToolUseMsg: null,
      flushedInTurn: false,
      sentMessageRefs: new Set(),
      sentBubbles: [],
    };
    const sentMediaNotes: string[] = [];

    const trackedSendPhoto: SendPhotoToUserFn | undefined = options?.sendPhotoToUser
      ? async (photo, caption) => {
          await options.sendPhotoToUser!(photo, caption);
          const cap = caption?.trim();
          sentMediaNotes.push(cap ? `[已发送图片：${cap.slice(0, 40)}]` : "[已发送图片]");
        }
      : undefined;

    this.liveTraceTracker?.start({
      id: liveTraceId,
      canonicalUserId,
      slot: "persona",
      provider: resolved.providerSlug,
      modelId: resolved.model.id,
      api: String(resolved.model.api),
      userPreview,
      startedAt: Date.now(),
      progressNote: "思考与生成回复中",
    });

    const telemetry = this.subscribeTurnTelemetry({
      startIndex,
      turnStartPerf,
      liveTraceId,
      onToolStart: () => {
        turnState.hasToolActivity = true;
      },
      onToolEnd: (toolName, isError, result) => {
        if (toolName === "send_sticker" && !isError) {
          const resObj =
            result && typeof result === "object"
              ? (result as {
                  details?: { ok?: boolean; stickerId?: string };
                  content?: Array<{ type?: string; text?: string }>;
                })
              : undefined;
          if (resObj?.details?.ok) {
            const textBlock = Array.isArray(resObj.content)
              ? (resObj.content.find((c) => c.type === "text")?.text ?? "")
              : "";
            const note = textBlock.trim() || `已发送表情包 ${resObj.details.stickerId ?? ""}`.trim();
            sentMediaNotes.push(`[${note}]`);
          }
        }
      },
      onAssistantMessageEnd: (msg) => {
        if (msg.stopReason === "toolUse") {
          turnState.hasToolActivity = true;
          preReplyState.latestToolUseMsg = msg;
        } else {
          preReplyState.latestToolUseMsg = null;
          if (msg.stopReason === "stop" && extractAssistantText(msg).trim().length > 0) {
            turnState.unsentStopMsgExists = true;
          }
        }
      },
    });

    const sendBubblesToUser = options?.sendBubblesToUser;
    this.activeBeforeToolHook = sendBubblesToUser
      ? async () => {
          if (preReplyState.flushedInTurn) return;
          if (turnState.abortedForSupersede || (!turnState.hasToolActivity && options?.shouldSuppressSend?.())) {
            turnState.abortedForSupersede = true;
            this.agent.abort();
            return;
          }

          const latestMsg = preReplyState.latestToolUseMsg;
          const rawModelPreText = latestMsg ? extractAssistantText(latestMsg).trim() : "";
          const modelPreText = isNoReplyOutput(rawModelPreText) ? "" : rawModelPreText;
          if (!modelPreText) return;

          const preBubbles = splitIntoBubbles(modelPreText, {
            enabled: this.hatoConfig.gateway.bubbles.enabled,
            maxPerTurn: this.hatoConfig.gateway.bubbles.max_per_turn,
            delimiter: this.hatoConfig.gateway.bubbles.delimiter,
          });
          if (preBubbles.length === 0) return;

          preReplyState.flushedInTurn = true;
          turnState.sentAnyBubble = true;
          if (latestMsg && modelPreText) {
            preReplyState.sentMessageRefs.add(latestMsg);
          }
          preReplyState.sentBubbles.push(...preBubbles);
          await sendBubblesToUser(preBubbles);
        }
      : null;

    this.activeTurnRecalledMemories = [];
    this.activeTurnRecalledIds.clear();

    let retryNoticeSent = false;
    this.activeRetryNoticeHook = options?.onRetryNotice
      ? async (notice) => {
          if (retryNoticeSent || turnState.abortedForSupersede || options?.shouldSuppressSend?.()) {
            return;
          }
          retryNoticeSent = true;
          await options.onRetryNotice!(formatLlmRetryNotice(notice), notice);
        }
      : null;

    const recallCfg = resolveMemoryRecallConfig(this.hatoConfig);
    if (
      !turnState.abortedForSupersede &&
      !options?.signal?.aborted &&
      !options?.shouldSuppressSend?.() &&
      (recallCfg.mode === "auto" || recallCfg.mode === "hybrid") &&
      this.memoryStore?.isConfigured() &&
      shouldAutoRecall(batch.combinedText, recallCfg.minQueryChars)
    ) {
      try {
        const recallSignal = options?.signal;
        const recallPromise = this.memoryStore.recall(canonicalUserId, {
          bank: "persona",
          query: batch.combinedText,
          limit: recallCfg.maxResults,
          ...(recallSignal ? { signal: recallSignal } : {}),
        });
        let recallRes: Awaited<typeof recallPromise> | null = null;
        if (recallSignal) {
          recallPromise.catch(() => undefined);
          let onAbort: (() => void) | undefined;
          recallRes = await Promise.race([
            recallPromise,
            new Promise<null>((resolve) => {
              if (recallSignal.aborted) {
                resolve(null);
                return;
              }
              onAbort = () => resolve(null);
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
          // Aborted during recall; do not mutate turn recall state.
        } else if (!recallRes.ok && recallRes.errorCode) {
          logWarn("MEMORY", `auto recall denied (${recallRes.errorCode}): ${recallRes.errorMessage ?? ""}`);
        } else if (recallRes.items.length > 0) {
          const freshItems: MemoryRecallItem[] = [];
          for (const item of recallRes.items) {
            const key = `${item.bank}:${item.id}`;
            this.activeTurnRecalledIds.add(key);
            if (!this.sessionInjectedMemoryIds.has(key)) {
              this.sessionInjectedMemoryIds.add(key);
              freshItems.push(item);
            }
          }
          this.activeTurnRecalledMemories = freshItems;
        }
      } catch (err) {
        if (!options?.signal?.aborted) {
          logWarn(
            "MEMORY",
            `auto recall exception: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    this.activePhotoSender = trackedSendPhoto ?? null;
    this.browserRuntime?.setPhotoSender(trackedSendPhoto ?? null);
    this.agent.state.tools = this.allTools;
    if (
      this.agent.state.messages.length === 1 &&
      this.agent.state.messages[0]?.role === "system"
    ) {
      const systemPromptText = buildStaticSystemPrompt(
        this.basePersonaPrompt,
        this.repo,
        this.personalSkillsIndexText,
        this.toolIndexText,
        this.getBubbleOptions(),
      );
      const refreshedLeading = createInitialSystemMessage(
        systemPromptText,
        this.allTools.map(toToolDeclaration),
      );
      if (refreshedLeading) {
        this.agent.state.messages = [refreshedLeading];
      }
    }
    const frozenNowMs = Date.now();
    const frozenEphemeral = buildEphemeralContextBlock({
      nowMs: frozenNowMs,
      repo: this.repo,
      canonicalUserId,
      baseTimezone: this.hatoConfig.owner.timezone,
      quietHours: this.hatoConfig.owner.quiet_hours,
      recalledMemories: this.activeTurnRecalledMemories,
    });
    this.lastTimeCardSnapshot = frozenEphemeral.tailText;
    if (userAgentMsg.role === "hato_user_batch") {
      userAgentMsg.ephemeralTail = frozenEphemeral.tailText;
      this.activeTurnTailPinnedOnMessage = true;
      this.activeTurnEphemeralTail = null;
    } else {
      this.activeTurnTailPinnedOnMessage = false;
      this.activeTurnEphemeralTail = {
        tailText: frozenEphemeral.tailText,
        timeCardText: frozenEphemeral.tailText,
        timestamp: frozenNowMs,
      };
    }

    let promptErr: unknown = null;
    try {
      if (!turnState.abortedForSupersede && !turnState.abortedByStop && !options?.shouldSuppressSend?.()) {
        await this.agent.prompt(userAgentMsg);
        while (!turnState.abortedForSupersede && !turnState.abortedByStop && this.agent.hasQueuedMessages()) {
          await this.agent.continue();
        }
      } else if (!turnState.abortedByStop) {
        turnState.abortedForSupersede = true;
      }
    } catch (err) {
      promptErr = err;
    } finally {
      turnState.promptSettled = true;
      this.activeTurnTailPinnedOnMessage = false;
      this.activeBeforeToolHook = null;
      this.activeRetryNoticeHook = null;
      this.activePhotoSender = null;
      this.browserRuntime?.setPhotoSender(null);
      telemetry.unsubscribe();
      this.activeCallStartPerf = null;
      this.activeCallFirstDeltaPerf = null;
      this.activeTurnRecalledMemories = [];
      this.turnDispatchedTicketIds.clear();
      this.resetTurnCounters();
      if (!promptErr && !turnState.abortedForSupersede && !turnState.abortedByStop && this.activeTurnEphemeralTail) {
        this.lastCompletedEphemeralTail = this.activeTurnEphemeralTail;
      }
      this.activeTurnEphemeralTail = null;
      this.liveTraceTracker?.finish(liveTraceId);
      options?.signal?.removeEventListener("abort", onTurnAbort);
      if (this.activeTurn === turnState) {
        this.activeTurn = null;
      }
    }

    const { turnFirstDeltaPerf, totalDecodeMs } = telemetry.getTiming();
    const latencyMs = Math.max(1, Math.round(performance.now() - turnStartPerf));
    const ttftMs =
      turnFirstDeltaPerf !== null ? Math.max(0, Math.round(turnFirstDeltaPerf - turnStartPerf)) : latencyMs;

    if (turnState.abortedByStop) {
      this.pendingSupersededImages.delete(canonicalUserId);
      const sentParts = [...preReplyState.sentBubbles, ...sentMediaNotes]
        .map((p) => p.trim())
        .filter(Boolean);
      if (sentParts.length > 0) {
        const delimiter = this.hatoConfig.gateway.bubbles.enabled
          ? this.hatoConfig.gateway.bubbles.delimiter
          : "\n";
        this.repo.appendRawMessage({
          canonicalUserId,
          channel: batch.originChannel,
          role: "assistant",
          content: sentParts.join(delimiter),
          createdAt: Math.max(Date.now(), savedUserMsg.createdAt + 1),
        });
      }
      this.activeTurnRecalledIds.clear();
      this.turnPendingExecutedEvents = [];
      this.refreshTranscriptFromDb();
      return {
        rawText: "",
        bubbles: [],
        earlyBubbles: preReplyState.sentBubbles,
        silent: true,
        superseded: false,
        abortedByStop: true,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        toolCalls: [],
        latencyMs,
        ttftMs,
        cacheHitRate: 0,
        tps: null,
      };
    }

    const superseded =
      !turnState.hasToolActivity &&
      !turnState.sentAnyBubble &&
      (turnState.abortedForSupersede || Boolean(options?.shouldSuppressSend?.()));

    if (superseded) {
      if (effectiveImages.length > 0) {
        this.pendingSupersededImages.set(canonicalUserId, effectiveImages);
      }
      this.activeTurnRecalledIds.clear();
      this.turnPendingExecutedEvents = [];
      if (this.pendingTranscriptRefresh) {
        if (this.pendingToolSync) {
          this.pendingToolSync = false;
          this.syncTools();
        }
        this.refreshTranscriptFromDb();
      } else {
        const retainedUserMsg =
          userAgentMsg.role === "hato_user_batch" && userAgentMsg.images.length > 0
            ? { ...userAgentMsg, images: [] }
            : userAgentMsg;
        this.agent.state.messages = [
          ...this.agent.state.messages.slice(0, startIndex),
          retainedUserMsg,
        ];
      }
      return {
        rawText: "",
        bubbles: [],
        earlyBubbles: [],
        silent: true,
        superseded: true,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        toolCalls: [],
        latencyMs,
        ttftMs,
        cacheHitRate: 0,
        tps: null,
      };
    }

    this.pendingSupersededImages.delete(canonicalUserId);

    const turnFailure =
      promptErr ?? (this.agent.state.errorMessage ? new Error(this.agent.state.errorMessage) : null);
    if (turnFailure) {
      const failedMessages = this.agent.state.messages.slice(startIndex);
      const { totalUsage, toolCalls } = extractTurnMetrics(
        failedMessages,
        preReplyState.sentMessageRefs,
      );
      const failedMetrics = computeTurnMetrics({
        inputTokens: totalUsage.input,
        outputTokens: totalUsage.output,
        cacheReadTokens: totalUsage.cacheRead,
        cacheWriteTokens: totalUsage.cacheWrite,
        latencyMs,
        ttftMs,
        decodeMs: totalDecodeMs > 0 ? totalDecodeMs : undefined,
      });
      try {
        this.repo.insertTurnTrace({
          canonicalUserId,
          slot: "persona",
          provider: resolved.providerSlug,
          modelId: resolved.model.id,
          api: String(resolved.model.api),
          inputTokens: totalUsage.input,
          outputTokens: totalUsage.output,
          cacheReadTokens: totalUsage.cacheRead,
          cacheWriteTokens: totalUsage.cacheWrite,
          cacheHitRate: failedMetrics.cacheHitRate,
          ttftMs,
          tps: failedMetrics.decodeTps,
          userPreview,
          recalledIds: [...this.activeTurnRecalledIds],
          timeCardText: `${this.lastTimeCardSnapshot}\n[error] ${summarizeError(turnFailure)}`.trim(),
          toolCalls,
          steps: buildFailedTraceSteps(failedMessages, turnFailure),
          latencyMs,
        });
      } catch {
        // Never let trace recording mask the original turn failure.
      }
      this.persistInterruptedTurn({
        canonicalUserId,
        channel: batch.originChannel,
        minCreatedAt: savedUserMsg.createdAt + 1,
        compactedUntilTs: wmState.compactedUntilTs,
        compactedUntilMsgId: wmState.compactedUntilMsgId,
        sentParts: [...preReplyState.sentBubbles, ...sentMediaNotes],
        err: turnFailure,
      });
      this.activeTurnRecalledIds.clear();
      this.turnPendingExecutedEvents = [];
      this.refreshTranscriptFromDb();
      throw turnFailure;
    }

    const newMessages = this.agent.state.messages.slice(startIndex);
    const { finalText, totalUsage, toolCalls } = extractTurnMetrics(
      newMessages,
      preReplyState.sentMessageRefs,
    );
    const turnMetrics = computeTurnMetrics({
      inputTokens: totalUsage.input,
      outputTokens: totalUsage.output,
      cacheReadTokens: totalUsage.cacheRead,
      cacheWriteTokens: totalUsage.cacheWrite,
      latencyMs,
      ttftMs,
      decodeMs: totalDecodeMs > 0 ? totalDecodeMs : undefined,
    });

    const trimmedFinal = finalText.trim();
    const isNoReplyFinal = isNoReplyOutput(trimmedFinal);
    const allowSilent = isNoReplyFinal && shouldAllowSilentNoReply(batch.combinedText);
    const isSilentNoReply = isNoReplyFinal && preReplyState.sentBubbles.length === 0 && allowSilent;
    const trailingReply = isNoReplyFinal
      ? allowSilent
        ? ""
        : preReplyState.sentBubbles.length > 0
          ? ""
          : "嗯……我在，刚刚差点走神了，你刚才说的再跟我说说？"
      : trimmedFinal ||
        (preReplyState.sentBubbles.length > 0 ? "" : "嗯……刚刚走神了一下，你再说一遍？");

    const bubbles = trailingReply
      ? splitIntoBubbles(trailingReply, {
          enabled: this.hatoConfig.gateway.bubbles.enabled,
          maxPerTurn: this.hatoConfig.gateway.bubbles.max_per_turn,
          delimiter: this.hatoConfig.gateway.bubbles.delimiter,
        })
      : [];
    const allBubbles = [...preReplyState.sentBubbles, ...bubbles];
    const persistedText = joinPersistedBubbles(allBubbles, {
      enabled: this.hatoConfig.gateway.bubbles.enabled,
      delimiter: this.hatoConfig.gateway.bubbles.delimiter,
    });

    if (!isSilentNoReply && persistedText.length > 0) {
      this.repo.appendRawMessage({
        canonicalUserId,
        channel: batch.originChannel,
        role: "assistant",
        content: persistedText,
        createdAt: Math.max(Date.now(), savedUserMsg.createdAt + 1),
      });
    }

    if (this.pendingTranscriptRefresh) {
      if (this.pendingToolSync) {
        this.pendingToolSync = false;
        this.syncTools();
      }
      this.turnPendingExecutedEvents = [];
      this.refreshTranscriptFromDb();
    } else {
      this.pruneTurnPayloadBloat();
      this.flushTurnPendingExecutedEvents();
    }

    const recalledIds = [...this.activeTurnRecalledIds];
    this.activeTurnRecalledIds.clear();

    this.repo.insertTurnTrace({
      canonicalUserId,
      slot: "persona",
      provider: resolved.providerSlug,
      modelId: resolved.model.id,
      api: String(resolved.model.api),
      inputTokens: totalUsage.input,
      outputTokens: totalUsage.output,
      cacheReadTokens: totalUsage.cacheRead,
      cacheWriteTokens: totalUsage.cacheWrite,
      cacheHitRate: turnMetrics.cacheHitRate,
      ttftMs,
      tps: turnMetrics.decodeTps,
      userPreview,
      recalledIds,
      timeCardText: isSilentNoReply
        ? `${this.lastTimeCardSnapshot}\n[silent: NO_REPLY]`
        : this.lastTimeCardSnapshot,
      toolCalls,
      steps: extractTraceSteps(newMessages),
      latencyMs,
    });

    return {
      rawText: persistedText,
      bubbles,
      earlyBubbles: preReplyState.sentBubbles,
      silent: isSilentNoReply,
      superseded: false,
      usage: totalUsage,
      toolCalls,
      latencyMs,
      ttftMs,
      cacheHitRate: turnMetrics.cacheHitRate,
      tps: turnMetrics.decodeTps,
    };
  }

  /**
   * Narrate a background ticket result, question, or schedule event in Persona's voice
   * without touching verbatim blocks or artifacts.
   */
  private persistInterruptedTurn(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    minCreatedAt: number;
    compactedUntilTs: number;
    compactedUntilMsgId: string | null;
    sentParts: string[];
    err: unknown;
  }): void {
    const errorSummary = summarizeErrorForContext(params.err);
    const createdAt = Math.max(Date.now(), params.minCreatedAt);
    const sentParts = params.sentParts.map((p) => p.trim()).filter(Boolean);
    const delimiter = this.hatoConfig.gateway.bubbles.enabled
      ? this.hatoConfig.gateway.bubbles.delimiter
      : "\n";

    if (sentParts.length === 0) {
      const resetAt = this.repo.getSessionResetAt(params.canonicalUserId);
      const isResetBoundary =
        params.compactedUntilMsgId === null ||
        (resetAt !== null && params.compactedUntilTs <= resetAt);
      const recent = this.repo.listRecentMessages(params.canonicalUserId, 8);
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
            this.repo.updateRawMessage(msg.id, {
              content: buildInterruptedAssistantText({
                sentParts: [],
                errorSummary,
                consecutiveCount: parsed.count + 1,
                delimiter,
              }),
              createdAt,
            });
            return;
          }
        }
        break;
      }
    }

    this.repo.appendRawMessage({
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
  }

  async narrateBackgroundEvent(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    eventSummary: string;
    promptInstruction: string;
    images?: ImageContent[];
    fallbackToSummary?: boolean;
    fallbackMessage?: string;
    persistEvent?: boolean;
    sendPhotoToUser?: SendPhotoToUserFn;
    onAssistantMessagePersisted?: (messageId: string) => void;
  }): Promise<string[]> {
    this.activeTurnOriginChannel = params.channel;
    const resolved = this.modelRegistry.resolveSlot("persona");
    this.agent.state.model = resolved.model;
    this.agent.state.thinkingLevel = this.modelRegistry.resolveSlotThinkingLevel("persona");
    this.syncTranscriptIfDrifted(params.canonicalUserId);
    this.turnPendingExecutedEvents = [];
    this.turnDispatchedTicketIds.clear();
    this.resetTurnCounters();
    this.agent.state.tools = this.allTools;

    if (params.persistEvent !== false) {
      const savedEvent = this.repo.appendRawMessage({
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        role: "executed_event",
        content: params.eventSummary,
        createdAt: Date.now(),
      });
      this.agent.state.messages = [
        ...this.agent.state.messages,
        rawRecordToAgentMessage(savedEvent, this.repo),
      ];
    }

    const startIndex = this.agent.state.messages.length;
    const startPerf = performance.now();
    const userPreview = params.eventSummary.replace(/\s+/g, " ").trim().slice(0, 100);
    const liveTraceId = `live_persona_bg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    this.liveTraceTracker?.start({
      id: liveTraceId,
      canonicalUserId: params.canonicalUserId,
      slot: "persona",
      provider: resolved.providerSlug,
      modelId: resolved.model.id,
      api: String(resolved.model.api),
      userPreview,
      startedAt: Date.now(),
      progressNote: "处理后台事件回复",
    });

    const telemetry = this.subscribeTurnTelemetry({
      startIndex,
      turnStartPerf: startPerf,
      liveTraceId,
    });

    const frozenNowMs = Date.now();
    const frozenEphemeral = buildEphemeralContextBlock({
      nowMs: frozenNowMs,
      repo: this.repo,
      canonicalUserId: params.canonicalUserId,
      baseTimezone: this.hatoConfig.owner.timezone,
      quietHours: this.hatoConfig.owner.quiet_hours,
    });
    this.lastTimeCardSnapshot = frozenEphemeral.tailText;
    this.activeTurnTailPinnedOnMessage = true;
    this.activeTurnEphemeralTail = null;
    this.activePhotoSender = params.sendPhotoToUser ?? null;
    this.browserRuntime?.setPhotoSender(
      params.sendPhotoToUser
        ? (photo, caption) => params.sendPhotoToUser!(photo, caption)
        : null,
    );

    let promptErr: unknown = null;
    try {
      const attachedImages = params.images?.slice(0, 4) ?? [];
      const narrationPromptText =
        params.persistEvent !== false
          ? `${params.promptInstruction}\n${NARRATION_STYLE_ANCHOR}`
          : params.promptInstruction;
      await this.agent.prompt({
        role: "user",
        content: [
          { type: "text", text: narrationPromptText },
          ...attachedImages,
          { type: "text", text: frozenEphemeral.tailText },
        ],
        timestamp: frozenNowMs,
      });
    } catch (err) {
      promptErr = err;
    } finally {
      telemetry.unsubscribe();
      this.activePhotoSender = null;
      this.browserRuntime?.setPhotoSender(null);
      this.activeTurnTailPinnedOnMessage = false;
      this.activeCallStartPerf = null;
      this.activeCallFirstDeltaPerf = null;
      if (!promptErr && !this.agent.state.errorMessage && this.activeTurnEphemeralTail) {
        this.lastCompletedEphemeralTail = this.activeTurnEphemeralTail;
      }
      this.activeTurnEphemeralTail = null;
      this.turnDispatchedTicketIds.clear();
      this.resetTurnCounters();
      this.liveTraceTracker?.finish(liveTraceId);
    }

    const turnFailure =
      promptErr ?? (this.agent.state.errorMessage ? new Error(this.agent.state.errorMessage) : null);
    if (turnFailure) {
      logWarn("PERSONA", `narrateBackgroundEvent failed: ${summarizeError(turnFailure)}`);
      const { turnFirstDeltaPerf, totalDecodeMs } = telemetry.getTiming();
      const latencyMs = Math.max(1, Math.round(performance.now() - startPerf));
      const ttftMs =
        turnFirstDeltaPerf !== null ? Math.max(0, Math.round(turnFirstDeltaPerf - startPerf)) : latencyMs;
      const failedMessages = this.agent.state.messages.slice(startIndex);
      const { totalUsage, toolCalls } = extractTurnMetrics(failedMessages);
      const failedMetrics = computeTurnMetrics({
        inputTokens: totalUsage.input,
        outputTokens: totalUsage.output,
        cacheReadTokens: totalUsage.cacheRead,
        cacheWriteTokens: totalUsage.cacheWrite,
        latencyMs,
        ttftMs,
        decodeMs: totalDecodeMs > 0 ? totalDecodeMs : undefined,
      });
      try {
        this.repo.insertTurnTrace({
          canonicalUserId: params.canonicalUserId,
          slot: "persona",
          provider: resolved.providerSlug,
          modelId: resolved.model.id,
          api: String(resolved.model.api),
          inputTokens: totalUsage.input,
          outputTokens: totalUsage.output,
          cacheReadTokens: totalUsage.cacheRead,
          cacheWriteTokens: totalUsage.cacheWrite,
          cacheHitRate: failedMetrics.cacheHitRate,
          ttftMs,
          tps: failedMetrics.decodeTps,
          userPreview,
          recalledIds: [],
          timeCardText: `${params.promptInstruction}\n[error] ${summarizeError(turnFailure)}`.trim(),
          toolCalls,
          steps: buildFailedTraceSteps(failedMessages, turnFailure),
          latencyMs,
        });
      } catch {
        // Ignore trace persistence failures on background narration errors.
      }
      this.turnPendingExecutedEvents = [];
      if (params.fallbackToSummary === false) {
        this.refreshTranscriptFromDb();
        return [];
      }
      const fallbackText = (params.fallbackMessage ?? params.eventSummary).trim();
      if (fallbackText) {
        const saved = this.repo.appendRawMessage({
          canonicalUserId: params.canonicalUserId,
          channel: params.channel,
          role: "assistant",
          content: fallbackText,
          createdAt: Date.now(),
        });
        params.onAssistantMessagePersisted?.(saved.id);
      }
      this.refreshTranscriptFromDb();
      return fallbackText ? [fallbackText] : [];
    }

    const { turnFirstDeltaPerf, totalDecodeMs } = telemetry.getTiming();
    const latencyMs = Math.max(1, Math.round(performance.now() - startPerf));
    const ttftMs =
      turnFirstDeltaPerf !== null ? Math.max(0, Math.round(turnFirstDeltaPerf - startPerf)) : latencyMs;

    const newMessages = this.agent.state.messages.slice(startIndex);
    const { finalText, totalUsage, toolCalls } = extractTurnMetrics(newMessages);
    const trimmed = finalText.trim();
    if (!trimmed && params.fallbackToSummary === false) {
      this.turnPendingExecutedEvents = [];
      this.refreshTranscriptFromDb();
      return [];
    }
    if (isNoReplyOutput(trimmed)) {
      if (params.fallbackToSummary === false) {
        this.turnPendingExecutedEvents = [];
        this.refreshTranscriptFromDb();
        return [NO_REPLY_SENTINEL];
      }
    }
    const reply = (isNoReplyOutput(trimmed) ? "" : trimmed) || params.fallbackMessage || params.eventSummary;
    const bubbles = splitIntoBubbles(reply, {
      enabled: this.hatoConfig.gateway.bubbles.enabled,
      maxPerTurn: this.hatoConfig.gateway.bubbles.max_per_turn,
      delimiter: this.hatoConfig.gateway.bubbles.delimiter,
    });

    const persisted = joinPersistedBubbles(bubbles, {
      enabled: this.hatoConfig.gateway.bubbles.enabled,
      delimiter: this.hatoConfig.gateway.bubbles.delimiter,
    });
    if (persisted) {
      const saved = this.repo.appendRawMessage({
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        role: "assistant",
        content: persisted,
        createdAt: Date.now(),
      });
      params.onAssistantMessagePersisted?.(saved.id);
    }

    const metrics = computeTurnMetrics({
      inputTokens: totalUsage.input,
      outputTokens: totalUsage.output,
      cacheReadTokens: totalUsage.cacheRead,
      cacheWriteTokens: totalUsage.cacheWrite,
      latencyMs,
      ttftMs,
      decodeMs: totalDecodeMs > 0 ? totalDecodeMs : undefined,
    });
    this.repo.insertTurnTrace({
      canonicalUserId: params.canonicalUserId,
      slot: "persona",
      provider: resolved.providerSlug,
      modelId: resolved.model.id,
      api: String(resolved.model.api),
      inputTokens: totalUsage.input,
      outputTokens: totalUsage.output,
      cacheReadTokens: totalUsage.cacheRead,
      cacheWriteTokens: totalUsage.cacheWrite,
      cacheHitRate: metrics.cacheHitRate,
      ttftMs,
      tps: metrics.decodeTps,
      userPreview,
      recalledIds: [],
      timeCardText: params.promptInstruction,
      toolCalls,
      steps: extractTraceSteps(newMessages),
      latencyMs,
    });

    if (this.pendingTranscriptRefresh) {
      if (this.pendingToolSync) {
        this.pendingToolSync = false;
        this.syncTools();
      }
      this.turnPendingExecutedEvents = [];
      this.refreshTranscriptFromDb();
    } else {
      this.pruneTurnPayloadBloat();
      this.flushTurnPendingExecutedEvents();
    }
    return bubbles.length > 0 ? bubbles : [reply];
  }

  private recordSentFileEvent(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "send_file" | "send_message";
    filePath: string;
    caption?: string;
  }): void {
    const resolvedPath = resolve(params.filePath.trim());
    const name = basename(resolvedPath);
    const captionNote = params.caption?.trim()
      ? `（附言：${params.caption.trim().slice(0, 60)}）`
      : "";
    const rec = this.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "executed_event",
      content: `已通过 ${params.toolName} 发送文件到 ${params.channel.toUpperCase()}: ${name} (${resolvedPath})${captionNote}`,
      createdAt: Date.now(),
    });
    this.turnPendingExecutedEvents.push(rec);
  }

  private recordDispatchedTaskEvent(params: {
    canonicalUserId: string;
    channel: InboundBatch["originChannel"];
    toolName: "delegate" | "image_gen";
    ticketId: string;
    status: string;
    summary: string;
  }): void {
    const clippedSummary = params.summary.replace(/\s+/g, " ").trim().slice(0, 80);
    const actionLabel =
      params.toolName === "delegate"
        ? `已通过 delegate 转交后台处理 (${params.ticketId}, status=${params.status})`
        : `已通过 image_gen 启动后台生图 (${params.ticketId}, status=${params.status})`;
    const rec = this.repo.appendRawMessage({
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      role: "executed_event",
      content: clippedSummary ? `${actionLabel}: ${clippedSummary}` : actionLabel,
      createdAt: Date.now(),
    });
    this.turnPendingExecutedEvents.push(rec);
  }

  private flushTurnPendingExecutedEvents(): void {
    if (this.turnPendingExecutedEvents.length === 0) return;
    const pending = this.turnPendingExecutedEvents;
    this.turnPendingExecutedEvents = [];
    this.agent.state.messages = [
      ...this.agent.state.messages,
      ...pending.map((rec) => rawRecordToAgentMessage(rec, this.repo)),
    ];
  }

  private subscribeTurnTelemetry(params: {
    startIndex: number;
    turnStartPerf: number;
    liveTraceId?: string;
    onToolStart?: (toolName: string) => void;
    onToolEnd?: (toolName: string, isError: boolean, result: unknown) => void;
    onAssistantMessageEnd?: (msg: AssistantMessage) => void;
  }): {
    unsubscribe: () => void;
    getTiming: () => { turnFirstDeltaPerf: number | null; totalDecodeMs: number };
  } {
    let turnFirstDeltaPerf: number | null = null;
    let msgStartPerf = params.turnStartPerf;
    let msgFirstDeltaPerf: number | null = null;
    let totalDecodeMs = 0;

    const syncLiveTrace = (progressNote?: string) => {
      if (!this.liveTraceTracker || !params.liveTraceId) return;
      const agg = aggregateAssistantTraceMetrics(this.agent.state.messages.slice(params.startIndex));
      this.liveTraceTracker.update(params.liveTraceId, {
        ...(progressNote !== undefined ? { progressNote } : {}),
        steps: agg.steps,
        toolCalls: agg.toolCalls,
      });
    };

    const unsubscribe = this.agent.subscribe((ev) => {
      if (ev.type === "message_start" && ev.message.role === "assistant") {
        msgStartPerf = this.activeCallStartPerf ?? performance.now();
        msgFirstDeltaPerf = null;
        return;
      }

      if (ev.type === "message_update") {
        const sub = ev.assistantMessageEvent;
        const hasDelta =
          (sub.type === "text_delta" || sub.type === "thinking_delta" || sub.type === "toolcall_delta") &&
          sub.delta.length > 0;
        if (hasDelta) {
          const nowPerf = performance.now();
          if (turnFirstDeltaPerf === null) turnFirstDeltaPerf = nowPerf;
          if (msgFirstDeltaPerf === null) msgFirstDeltaPerf = nowPerf;
        }
        return;
      }

      if (ev.type === "tool_execution_start") {
        params.onToolStart?.(ev.toolName);
        syncLiveTrace(`正在调用: ${ev.toolName}`);
        return;
      }

      if (ev.type === "tool_execution_end") {
        params.onToolEnd?.(ev.toolName, ev.isError, ev.result);
        syncLiveTrace();
        return;
      }

      if (ev.type === "message_end" && ev.message.role === "assistant") {
        const msg = ev.message;
        params.onAssistantMessageEnd?.(msg);

        const nowPerf = performance.now();
        const callStart = this.activeCallStartPerf ?? msgStartPerf;
        const callTotalMs = Math.max(1, Math.round(nowPerf - callStart));
        const effectiveFirstDelta = this.activeCallFirstDeltaPerf ?? msgFirstDeltaPerf;
        if (turnFirstDeltaPerf === null) turnFirstDeltaPerf = effectiveFirstDelta ?? nowPerf;
        const callTtftMs =
          effectiveFirstDelta !== null ? Math.max(0, Math.round(effectiveFirstDelta - callStart)) : callTotalMs;
        const callDecodeMs =
          effectiveFirstDelta !== null ? Math.max(1, nowPerf - effectiveFirstDelta) : undefined;
        if (callDecodeMs !== undefined) {
          totalDecodeMs += callDecodeMs;
        }
        this.activeCallStartPerf = null;
        this.activeCallFirstDeltaPerf = null;
        msgFirstDeltaPerf = null;

        const msgTools = msg.content
          .filter((b): b is Extract<AssistantMessage["content"][number], { type: "toolCall" }> => b.type === "toolCall")
          .map((b) => b.name);

        console.log(
          formatLlmTelemetryLog({
            slot: "persona",
            provider: msg.provider,
            modelId: msg.model,
            responseModel: msg.responseModel,
            responseId: msg.responseId,
            api: String(msg.api),
            stopReason: msg.stopReason,
            rawStopReason: msg.rawStopReason,
            errorMessage: msg.errorMessage,
            thinkingLevel: msg.providerThinkingLevel ?? msg.thinkingLevel,
            inputTokens: msg.usage.input,
            outputTokens: msg.usage.output,
            reasoningTokens: msg.usage.reasoning,
            cacheReadTokens: msg.usage.cacheRead,
            cacheWriteTokens: msg.usage.cacheWrite,
            cacheWrite1hTokens: msg.usage.cacheWrite1h,
            costTotal: msg.usage.cost.total,
            ttftMs: callTtftMs,
            decodeMs: callDecodeMs,
            latencyMs: callTotalMs,
            toolCalls: msgTools,
            timeZone: this.hatoConfig.owner.timezone,
          }),
        );
        syncLiveTrace();
      }
    });

    return {
      unsubscribe,
      getTiming: () => ({ turnFirstDeltaPerf, totalDecodeMs }),
    };
  }

  /**
   * Summarize a block of hot messages into a rolling transition summary according to
   * `context.compaction_mode` ("curator" vs "reuse_conversation").
   */
  async summarizeCompactionBlock(params: {
    canonicalUserId: string;
    previousSummary: string;
    messagesToSummarize: RawMessageRecord[];
  }): Promise<string> {
    if (resolveContextCompactionMode(this.hatoConfig) === "reuse_conversation") {
      return this.summarizeCompactionByForkingConversation(params);
    }
    return this.summarizeCompactionWithCurator(params);
  }

  private async summarizeCompactionWithCurator(params: {
    canonicalUserId: string;
    previousSummary: string;
    messagesToSummarize: RawMessageRecord[];
  }): Promise<string> {
    const resolved = this.modelRegistry.resolveSlot("curator");
    const systemPrompt = COMPACTION_SYSTEM_PROMPT;
    const tz = this.getEffectiveTimezone(params.canonicalUserId);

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
        agentMessages.push(rawRecordToAgentMessage({ ...row, content: cleaned }, this.repo));
      } else {
        agentMessages.push(rawRecordToAgentMessage(row, this.repo));
      }
    }

    const llmMessages: Message[] = convertHatoMessagesToLlm(agentMessages, {
      getTimezone: () => tz,
      gapMarkerThresholdMinutes: this.hatoConfig.context.gap_marker_threshold_minutes,
      modelApi: resolved.model.api,
    });

    llmMessages.push({
      role: "user",
      content:
        "请基于以上历史对话（含已有前情摘要，如有）生成更新后的滚动过渡摘要，严格控制在 350 字以内。",
      timestamp: Date.now(),
    });

    const apiKey = this.modelRegistry.resolveApiKeyForProvider(resolved.providerSlug);
    const scopedFetch = this.proxyRouter.createScopedFetch(`llm-calling.${resolved.providerSlug}`);

    const compactionThinking = this.modelRegistry.resolveSlotThinkingLevel("curator");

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
      result = await this.proxyRouter.runWithScope(`llm-calling.${resolved.providerSlug}`, async () => {
        const stream = streamSimpleWithRetry(
          () =>
            this.modelRegistry.models.streamSimple(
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
            policy: resolveLlmRetryConfig(this.hatoConfig),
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
        this.googleExplicitCache.invalidateForModel(resolved.providerSlug, resolved.model.id);
      }
      const latencyMs = Math.max(1, Math.round(performance.now() - callStartPerf));
      try {
        this.repo.insertTurnTrace({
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
        timeZone: this.hatoConfig.owner.timezone,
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
          this.repo.insertTurnTrace({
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

    this.repo.insertTurnTrace({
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

    return extractAssistantText(result).trim();
  }

  /**
   * Cache-safe read-only forked compaction (CodingAgent pattern):
   * clones the live Persona wire prefix (system prompt, tool declarations, conversation history,
   * and last completed ephemeral tail) without mutating `this.agent.state.messages`, appends a
   * single no-tool compaction prompt, and falls back to `curator` if tools/empty output occur.
   */
  private async summarizeCompactionByForkingConversation(params: {
    canonicalUserId: string;
    previousSummary: string;
    messagesToSummarize: RawMessageRecord[];
  }): Promise<string> {
    const resolved = this.modelRegistry.resolveSlot("persona");
    const tz = this.getEffectiveTimezone(params.canonicalUserId);

    const isOwner = params.canonicalUserId === this.hatoConfig.owner.canonical_user_id;
    const liveMessages = isOwner ? this.agent.state.messages : [];
    const hasLivePrefix = liveMessages.some((m) => m.role === "system");

    const forkedAgentMessages: AgentMessage[] = [];
    if (hasLivePrefix) {
      forkedAgentMessages.push(...liveMessages);
      const tail = this.lastCompletedEphemeralTail;
      if (tail) {
        const anchorMatches =
          (tail.anchorMessageId !== undefined &&
            forkedAgentMessages.some(
              (m) => "id" in m && typeof m.id === "string" && m.id === tail.anchorMessageId,
            )) ||
          (tail.anchorAgentIndex !== undefined &&
            tail.anchorAgentIndex >= 0 &&
            tail.anchorAgentIndex < forkedAgentMessages.length);
        if (anchorMatches) {
          forkedAgentMessages.push({
            role: "hato_ephemeral_tail",
            text: tail.tailText,
            timestamp: tail.timestamp,
            anchorMessageId: tail.anchorMessageId,
            anchorAgentIndex: tail.anchorAgentIndex,
          });
        }
      }
    } else {
      const leadingSystem = createInitialSystemMessage(
        buildStaticSystemPrompt(
          this.basePersonaPrompt,
          this.repo,
          this.personalSkillsIndexText,
          this.toolIndexText,
          this.getBubbleOptions(),
        ),
        this.agent.state.tools.map(toToolDeclaration),
      );
      if (leadingSystem) {
        forkedAgentMessages.push(leadingSystem);
      }
      if (params.previousSummary.trim()) {
        forkedAgentMessages.push({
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
          forkedAgentMessages.push(rawRecordToAgentMessage({ ...row, content: cleaned }, this.repo));
        } else {
          forkedAgentMessages.push(rawRecordToAgentMessage(row, this.repo));
        }
      }
    }

    const llmMessages: Message[] = convertHatoMessagesToLlm(forkedAgentMessages, {
      getTimezone: () => tz,
      gapMarkerThresholdMinutes: this.hatoConfig.context.gap_marker_threshold_minutes,
      modelApi: resolved.model.api,
    });

    const lastCompact = params.messagesToSummarize[params.messagesToSummarize.length - 1];
    const cutoffStamp = lastCompact ? formatLocalDateTime(lastCompact.createdAt, tz).compactStamp : "";
    const cutoffSnippet = lastCompact?.content.replace(/\s+/g, " ").trim().slice(0, 60) ?? "";
    const scopeLine =
      hasLivePrefix && lastCompact
        ? `- Compaction scope: merge the existing rolling summary (if any) with the ${params.messagesToSummarize.length} earlier messages up through [${cutoffStamp}]${cutoffSnippet ? ` ("${cutoffSnippet}")` : ""}; do NOT include newer messages still kept in the hot zone after that timestamp.`
        : `- Compaction scope: summarize the ${params.messagesToSummarize.length} historical messages above (including any existing rolling summary).`;

    llmMessages.push({
      role: "user",
      content: [
        "[SYSTEM INTERNAL DIRECTIVE: Context Compaction (NO tools allowed; output plain-text summary ONLY)]",
        "- This is a read-only branch to generate a rolling transition summary for upcoming turns. NEVER call any tools and NEVER greet or reply to the user.",
        scopeLine,
        "- Write in the same language as the conversation, using neutral third-person phrasing (e.g., user / assistant) to record: core topics and progress, explicit user facts/preferences/commitments with timestamps, and unresolved items.",
        "- Do NOT adopt any persona tone, do NOT fabricate unstated events, keep it under 350 Chinese characters (or equivalent), and output ONLY the summary body.",
      ].join("\n"),
      timestamp: Date.now(),
    });

    const llmContext = normalizeContext({ messages: llmMessages });
    const apiKey = this.modelRegistry.resolveApiKeyForProvider(resolved.providerSlug);
    const scopedFetch = this.proxyRouter.createScopedFetch(`llm-calling.${resolved.providerSlug}`);

    const compactionThinking = this.modelRegistry.resolveSlotThinkingLevel("persona");

    const callStartPerf = performance.now();
    let firstDeltaPerf: number | null = null;
    const prevSummaryChars = params.previousSummary.trim().length;
    const baseForkSnapshot = [
      "task: context_compaction",
      "compaction_mode: reuse_conversation",
      `forked_live_prefix: ${hasLivePrefix}`,
      `compacted_messages: ${params.messagesToSummarize.length}`,
      `timezone: ${tz}`,
      prevSummaryChars > 0 ? `previous_summary_chars: ${prevSummaryChars}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    let result;
    try {
      result = await this.proxyRouter.runWithScope(`llm-calling.${resolved.providerSlug}`, async () => {
        const stream = streamSimpleWithRetry(
          () =>
            this.modelRegistry.models.streamSimple(resolved.model, llmContext, {
              apiKey,
              sessionId: params.canonicalUserId,
              disableContinuation: true,
              identity: DEFAULT_AGENT_IDENTITY,
              ...(supportsCustomFetchOption(resolved.model.api) ? { fetch: scopedFetch } : {}),
              reasoning: compactionThinking === "off" ? undefined : compactionThinking,
              onPayload: async (payload, targetModel) => {
                if (targetModel.api !== "google-generative-ai" || !resolved.explicitCache) {
                  return undefined;
                }
                return this.googleExplicitCache.preparePayload({
                  model: targetModel,
                  apiKey,
                  payload,
                  ttlMinutes: resolved.cacheTtlMinutes,
                });
              },
            }),
          {
            policy: resolveLlmRetryConfig(this.hatoConfig),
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
        this.googleExplicitCache.invalidateForModel(resolved.providerSlug, resolved.model.id);
      }
      const latencyMs = Math.max(1, Math.round(performance.now() - callStartPerf));
      try {
        this.repo.insertTurnTrace({
          canonicalUserId: params.canonicalUserId,
          slot: "persona",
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
          userPreview: `[上下文压缩·复用对话] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
          recalledIds: [],
          timeCardText: `${baseForkSnapshot}\n[error] ${summarizeError(err)}`,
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
        slot: "persona-compact",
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
        timeZone: this.hatoConfig.owner.timezone,
      }),
    );

    const metrics = computeTurnMetrics({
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
        const errMsg = result.errorMessage || "Forked compaction summary generation failed";
        try {
          this.repo.insertTurnTrace({
            canonicalUserId: params.canonicalUserId,
            slot: "persona",
            provider: resolved.providerSlug,
            modelId: result.model || resolved.model.id,
            api: String(result.api),
            inputTokens: result.usage.input,
            outputTokens: result.usage.output,
            cacheReadTokens: result.usage.cacheRead,
            cacheWriteTokens: result.usage.cacheWrite,
            cacheHitRate: metrics.cacheHitRate,
            ttftMs,
            tps: metrics.decodeTps,
            userPreview: `[上下文压缩·复用对话] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
            recalledIds: [],
            timeCardText: `${baseForkSnapshot}\n[error] ${summarizeError(errMsg)}`,
            toolCalls: [],
            steps: buildFailedTraceSteps([result], errMsg),
            latencyMs,
          });
        } catch {
          // Ignore trace DB error
        }
      }
      throw new Error(result.errorMessage || "Forked compaction summary generation failed");
    }

    this.repo.insertTurnTrace({
      canonicalUserId: params.canonicalUserId,
      slot: "persona",
      provider: resolved.providerSlug,
      modelId: result.model || resolved.model.id,
      api: String(result.api),
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      cacheReadTokens: result.usage.cacheRead,
      cacheWriteTokens: result.usage.cacheWrite,
      cacheHitRate: metrics.cacheHitRate,
      ttftMs,
      tps: metrics.decodeTps,
      userPreview: `[上下文压缩·复用对话] 压缩 ${params.messagesToSummarize.length} 条历史对话`,
      recalledIds: [],
      timeCardText: baseForkSnapshot,
      toolCalls: [],
      steps: extractTraceSteps([result]),
      latencyMs,
    });

    const summaryText = extractAssistantText(result).trim();
    if (!summaryText) {
      logWarn(
        "COMPACTION",
        `reuse_conversation compaction returned empty text (stopReason=${result.stopReason}); falling back to curator slot`,
      );
      return this.summarizeCompactionWithCurator(params);
    }
    return summaryText;
  }
}

function extractTurnMetrics(
  messages: AgentMessage[],
  skipTextMessages: ReadonlySet<AssistantMessage> = new Set(),
): {
  finalText: string;
  totalUsage: Usage;
  toolCalls: string[];
} {
  const totalUsage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const toolCalls: string[] = [];
  let finalText = "";

  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    totalUsage.input += msg.usage.input;
    totalUsage.output += msg.usage.output;
    totalUsage.cacheRead += msg.usage.cacheRead;
    totalUsage.cacheWrite += msg.usage.cacheWrite;
    totalUsage.totalTokens += msg.usage.totalTokens;
    totalUsage.cost.input += msg.usage.cost.input;
    totalUsage.cost.output += msg.usage.cost.output;
    totalUsage.cost.cacheRead += msg.usage.cost.cacheRead;
    totalUsage.cost.cacheWrite += msg.usage.cost.cacheWrite;
    totalUsage.cost.total += msg.usage.cost.total;

    for (const block of msg.content) {
      if (block.type === "toolCall") {
        toolCalls.push(block.name);
      }
    }
    if (!skipTextMessages.has(msg)) {
      const text = extractAssistantText(msg);
      if (text) finalText = text;
    }
  }

  return { finalText, totalUsage, toolCalls };
}

function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter((block): block is Extract<AssistantMessage["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function isNoReplyOutput(text: string): boolean {
  if (!text) return false;
  const normalized = text.replace(/[`\s]/g, "").toUpperCase();
  return normalized === "[NO_REPLY]" || normalized === "NO_REPLY";
}

export function shouldAllowSilentNoReply(userText: string): boolean {
  const trimmed = userText.trim();
  if (!trimmed) return true;
  if (/[?？]/.test(trimmed)) return false;
  if (/进度|怎么|为什么|啥|什么|吗|呢|行不行|能不能|可以吗|好了没|弄好了/.test(trimmed)) {
    return false;
  }
  if (trimmed.length > 16) return false;
  return true;
}
