import type { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../../browser/runtime.js";
import {
  HATO_CONFIG_DEFAULTS,
  resolvePersonaLoopConfig,
  toConfigGetter,
  type HatoConfig,
} from "../../config/app.js";
import type { ModelRegistry } from "../../config/models.js";
import type { ScopedProxyRouter } from "../../config/proxy.js";
import type { HatoRepository } from "../../db/repo.js";
import type { InboundBatch, InboundMessage } from "../../gateway/types.js";
import type { McpClientPool } from "../../mcp/pool.js";
import type { MemoryRecallItem, MemoryStore } from "../../memory/store.js";
import type { LiveTraceTracker } from "../../stats/live-trace.js";
import { logInfo, logWarn, summarizeError } from "../../utils/logger.js";
import {
  isNoReplyOutput,
  shouldAllowSilentNoReply,
  type ActiveTurnInterruptOutcome,
  type PersonaTurnOutput,
} from "../agent.js";
import {
  joinPersistedBubbles,
  splitIntoBubbles,
  stripPersistedBubbleDelimiter,
} from "../bubbles.js";
import { summarizeCompactionWithCurator } from "../compaction-summarizer.js";
import {
  buildEphemeralContextBlock,
  NARRATION_STYLE_ANCHOR,
  rawRecordToAgentMessage,
} from "../context.js";
import { loadPersonaPromptBundle } from "../prompt-loader.js";
import {
  createEmptyPersonaToolHost,
  type IPersonaRuntime,
  type PersonaCompactionBlockParams,
  type PersonaHandleUserBatchOptions,
  type PersonaNarrateBackgroundEventParams,
  type PersonaToolHost,
} from "../runtime-interface.js";
import { buildPersonaToolSet } from "../tool-registry.js";
import {
  persistInterruptedTurn,
  persistUserInboundBatch,
  recallAutoMemoriesForTurn,
  recordDispatchedTaskExecutedEvent,
  recordSentFileExecutedEvent,
} from "../turn-persistence.js";
import { PersonaAcpSession, type AcpPromptBlock, type AcpPromptOutcome } from "./acp-session.js";
import { renderAgyPersonaAgentsMd, syncAgyPersonaWorkspace } from "./agent-profile.js";
import { HatoToolsHttpMcpServer } from "./mcp-server.js";

const RUNTIME_SETTING_AGY_SESSION_ID = "persona_agy_session_id";
const EXPLICIT_STOP_RE = /^(停|停下|别说了|闭嘴|stop|cancel)[!！。.\s]*$/i;

interface ActiveAgyTurn {
  canonicalUserId: string;
  abortedByStop: boolean;
  sentBubbles: string[];
  noReplyCalled: boolean;
  toolCalls: string[];
  initialization: AbortController;
  promptStarted: boolean;
  receivedPlatformMessages: Set<string>;
  steerDebounceTimer: ReturnType<typeof setTimeout> | null;
  pendingSteerMessages: InboundMessage[];
  inFlightSteerPromises: Promise<AcpPromptOutcome>[];
  lastUserCreatedAt: number;
}

function emptyPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function formatRecalledMemoryTail(items: readonly MemoryRecallItem[]): string {
  if (items.length === 0) return "";
  const lines = items.map((m) => `- (${m.bank}) ${m.content}`);
  return `<recalled_memory>\n${lines.join("\n")}\n</recalled_memory>`;
}

function trackBoundedId(set: Set<string>, id: string | null | undefined, limit = 500): void {
  if (!id) return;
  set.add(id);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export interface AgyPersonaRuntimeOptions {
  workspaceDir?: string;
  spawnProcess?: typeof spawn;
  extraAcpArgs?: string[];
  mcpCoreToolsOnly?: boolean;
  toolHost?: Partial<PersonaToolHost>;
}

/**
 * Persona runtime backed by an unmodified official `agy acp` resident subprocess.
 * Reuses Hato's prompt bundle, tool registry, persistence, and curator compaction,
 * while delegating the agent loop to `agy`.
 */
export class AgyPersonaRuntime implements IPersonaRuntime {
  private basePersonaPrompt = "";
  private personalSkillsIndexText = "";
  private personalSkills: ReturnType<typeof loadPersonaPromptBundle>["personalSkills"] = [];
  private allTools: AgentTool<any>[] = [];
  private readonly toolHost: PersonaToolHost;

  private readonly workspaceDir: string;
  private readonly mcpServer: HatoToolsHttpMcpServer;
  private readonly acpSession: PersonaAcpSession;

  private activeTurn: ActiveAgyTurn | null = null;
  private activeTurnOriginChannel: InboundBatch["originChannel"] = "tg";
  private activePhotoSender: SendPhotoToUserFn | null = null;
  private liveTraceTracker: LiveTraceTracker | null = null;
  private sessionInjectedMemoryIds = new Set<string>();
  private pendingCancelBackfillBubbles: string[] = [];

  // Per-turn tool guards
  private turnWebToolCallCount = 0;
  private turnConsecutiveWebFailures = 0;
  private turnDispatchedTicketIds = new Set<string>();
  private turnInspectTicketsCount = 0;
  private activeTurnRecalledIds = new Set<string>();
  private ownPersistedMsgIds = new Set<string>();
  private injectedExternalMsgIds = new Set<string>();
  private syncFloorMs = Date.now();
  private externalDbDirty = false;
  private activeNarrationToolCalls: string[] | null = null;
  private readonly mcpCoreToolsOnlyOverride?: boolean;
  private readonly getHatoConfig: () => HatoConfig;
  private readonly getMemoryStore: () => MemoryStore | null;

  constructor(
    hatoConfigOrGetter: HatoConfig | (() => HatoConfig),
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    private readonly browserRuntime: BrowserRuntime,
    memoryStoreOrGetter: MemoryStore | null | (() => MemoryStore | null),
    private readonly hatoConfigPath: string,
    private readonly mcpPool: McpClientPool | null = null,
    options?: AgyPersonaRuntimeOptions,
  ) {
    this.getHatoConfig = toConfigGetter(hatoConfigOrGetter);
    this.getMemoryStore = toConfigGetter(memoryStoreOrGetter);
    this.toolHost = createEmptyPersonaToolHost(options?.toolHost);
    const initialConfig = this.hatoConfig;
    const loopCfg = resolvePersonaLoopConfig(initialConfig);
    this.workspaceDir =
      options?.workspaceDir ?? join(dirname(initialConfig.paths.sqlite), "agy-persona-workspace");

    this.reloadPromptAndWorkspace();
    this.allTools = this.buildTools();

    this.mcpCoreToolsOnlyOverride = options?.mcpCoreToolsOnly;
    this.mcpServer = new HatoToolsHttpMcpServer({
      getTools: () => this.allTools,
      coreToolsOnly: options?.mcpCoreToolsOnly ?? loopCfg.agy.coreToolsOnly,
    });

    const savedSession = this.repo.getRuntimeSetting<{ sessionId?: string }>(
      RUNTIME_SETTING_AGY_SESSION_ID,
    );

    this.acpSession = new PersonaAcpSession({
      command: loopCfg.agy.command,
      appDataDir: loopCfg.agy.appDataDir,
      acpArgs: loopCfg.agy.acpArgs,
      workspaceDir: this.workspaceDir,
      model: loopCfg.agy.model,
      effort: loopCfg.agy.effort,
      allowBuiltinTools: loopCfg.agy.allowBuiltinTools,
      allowedReadonlyPaths: this.resolveAllowedReadonlyPaths(initialConfig),
      initialSessionId: savedSession?.sessionId ?? null,
      onSessionId: (sid) => {
        this.repo.setRuntimeSetting(RUNTIME_SETTING_AGY_SESSION_ID, { sessionId: sid });
      },
      spawnProcess: options?.spawnProcess,
      extraArgs: options?.extraAcpArgs,
      getProxyEnv: () => this.proxyRouter.getWorkerProxyEnv("llm-calling"),
      customEnv: loopCfg.agy.env,
    });
  }

  private resolveAllowedReadonlyPaths(config: HatoConfig): string[] {
    const loopCfg = resolvePersonaLoopConfig(config);
    if (loopCfg.agy.builtinReadonlyPaths !== undefined) {
      return loopCfg.agy.builtinReadonlyPaths;
    }
    return [
      this.workspaceDir,
      config.paths.workspaces_dir,
      join(dirname(config.paths.sqlite), "media"),
    ];
  }

  private reloadPromptAndWorkspace(): void {
    const bundle = loadPersonaPromptBundle(this.hatoConfig);
    this.basePersonaPrompt = bundle.basePersonaPrompt;
    this.personalSkills = bundle.personalSkills;
    this.personalSkillsIndexText = bundle.personalSkillsIndexText;
    const bubblesCfg = this.hatoConfig.gateway.bubbles;
    syncAgyPersonaWorkspace({
      workspaceDir: this.workspaceDir,
      agentsMdContent: renderAgyPersonaAgentsMd({
        basePersonaPrompt: this.basePersonaPrompt,
        personalSkillsIndexText: this.personalSkillsIndexText,
        bubbles: {
          enabled: bubblesCfg.enabled,
          maxPerTurn: bubblesCfg.max_per_turn,
          delimiter: bubblesCfg.delimiter,
        },
      }),
    });
  }

  private buildTools(): AgentTool<any>[] {
    return buildPersonaToolSet({
      repo: this.repo,
      modelRegistry: this.modelRegistry,
      proxyRouter: this.proxyRouter,
      browserRuntime: this.browserRuntime,
      mcpPool: this.mcpPool,
      hatoConfigPath: this.hatoConfigPath,
      getHatoConfig: () => this.hatoConfig,
      getMemoryStore: () => this.memoryStore,
      getPersonalSkills: () => this.personalSkills,
      getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
      getActiveTurnOriginChannel: () => this.activeTurnOriginChannel,
      getActivePhotoSender: () => this.activePhotoSender,
      getToolHost: () => this.toolHost,
      turnGuards: {
        getWebToolCallCount: () => this.turnWebToolCallCount,
        incrementWebToolCallCount: () => {
          this.turnWebToolCallCount += 1;
        },
        getConsecutiveWebFailures: () => this.turnConsecutiveWebFailures,
        resetConsecutiveWebFailures: () => {
          this.turnConsecutiveWebFailures = 0;
        },
        incrementConsecutiveWebFailures: () => {
          this.turnConsecutiveWebFailures += 1;
        },
        getDispatchedTicketIds: () => this.turnDispatchedTicketIds,
        getInspectTicketsCount: () => this.turnInspectTicketsCount,
        incrementInspectTicketsCount: () => ++this.turnInspectTicketsCount,
      },
      onDispatchedTask: (params) => {
        trackBoundedId(
          this.ownPersistedMsgIds,
          recordDispatchedTaskExecutedEvent(this.repo, params).id,
        );
      },
      onSentFile: (params) => {
        trackBoundedId(
          this.ownPersistedMsgIds,
          recordSentFileExecutedEvent(this.repo, params).id,
        );
      },
      onPersonaThinkingLevelChanged: () => {
        // Managed by agy session config
      },
      onReloadRuntimeFallback: () => {
        this.reloadPromptAndWorkspace();
        this.allTools = this.buildTools();
      },
      isTurnActive: () => Boolean(this.activeTurn),
      markPendingTranscriptRefresh: () => {
        this.refreshTranscriptFromDb();
      },
      onMemoryRecalled: (ids) => {
        for (const id of ids) this.activeTurnRecalledIds.add(id);
      },
      onBeforeToolExecute: async (toolName) => {
        this.activeTurn?.toolCalls.push(toolName);
        this.activeNarrationToolCalls?.push(toolName);
      },
    });
  }

  private splitAgyReplyText(text: string, alreadySentCount: number): string[] {
    const bubblesCfg = this.hatoConfig.gateway.bubbles;
    const maxPerTurn =
      bubblesCfg.max_per_turn > 0 ? Math.max(1, bubblesCfg.max_per_turn - alreadySentCount) : 0;
    return splitIntoBubbles(text, {
      enabled: bubblesCfg.enabled,
      maxPerTurn,
      delimiter: bubblesCfg.delimiter,
    }).filter((part) => part.trim().length > 0 && !isNoReplyOutput(part));
  }

  private resetTurnCounters(): void {
    this.turnWebToolCallCount = 0;
    this.turnConsecutiveWebFailures = 0;
    this.turnDispatchedTicketIds.clear();
    this.turnInspectTicketsCount = 0;
    this.activeTurnRecalledIds.clear();
  }

  getEffectiveTimezone(canonicalUserId: string): string {
    const override = this.repo.getActiveScheduleOverride(canonicalUserId, Date.now());
    return override?.tempTimezone || this.hatoConfig.owner.timezone;
  }

  private get hatoConfig(): HatoConfig {
    return this.getHatoConfig();
  }

  private get memoryStore(): MemoryStore | null {
    return this.getMemoryStore();
  }

  onConfigReloaded(): void {
    const nextConfig = this.hatoConfig;
    const loopCfg = resolvePersonaLoopConfig(nextConfig);
    this.mcpServer.setCoreToolsOnly(this.mcpCoreToolsOnlyOverride ?? loopCfg.agy.coreToolsOnly);
    this.acpSession.updateRuntimeOptions({
      model: loopCfg.agy.model,
      effort: loopCfg.agy.effort,
      allowBuiltinTools: loopCfg.agy.allowBuiltinTools,
      allowedReadonlyPaths: this.resolveAllowedReadonlyPaths(nextConfig),
      customEnv: loopCfg.agy.env,
    });
    this.reloadPromptAndWorkspace();
    if (!this.activeTurn) {
      this.allTools = this.buildTools();
    }
    void this.acpSession.syncActiveSessionPreferences().catch((err) => {
      logWarn("PERSONA", `ACP sync preferences failed: ${summarizeError(err)}`);
    });
  }

  setLiveTraceTracker(tracker: LiveTraceTracker | null): void {
    this.liveTraceTracker = tracker;
  }

  getBasePersonaPrompt(): string {
    return this.basePersonaPrompt;
  }

  getActiveTurnOriginChannel(): InboundBatch["originChannel"] {
    return this.activeTurnOriginChannel;
  }

  async sendPhotoInActiveTurn(photo: Buffer, caption?: string): Promise<boolean> {
    if (!this.activePhotoSender) return false;
    await this.activePhotoSender(photo, caption);
    return true;
  }

  refreshTranscriptFromDb(): void {
    this.externalDbDirty = true;
  }

  resetSession(): void {
    this.acpSession.resetSession();
    this.repo.setRuntimeSetting(RUNTIME_SETTING_AGY_SESSION_ID, { sessionId: null });
    this.sessionInjectedMemoryIds.clear();
    this.pendingCancelBackfillBubbles = [];
    this.ownPersistedMsgIds.clear();
    this.injectedExternalMsgIds.clear();
    this.syncFloorMs = Date.now();
    this.externalDbDirty = false;
  }

  private collectExternalContextBlock(
    canonicalUserId: string,
    wmState: ReturnType<HatoRepository["getWorkingMemory"]>,
    excludeIds?: Set<string>,
  ): string | null {
    const hotRows = this.repo.getHotMessages(
      canonicalUserId,
      wmState.compactedUntilTs,
      wmState.compactedUntilMsgId,
    );
    const forceInclude = this.externalDbDirty;
    this.externalDbDirty = false;
    const unseen = hotRows.filter(
      (row) =>
        !this.ownPersistedMsgIds.has(row.id) &&
        !this.injectedExternalMsgIds.has(row.id) &&
        !excludeIds?.has(row.id) &&
        (forceInclude || row.createdAt >= this.syncFloorMs),
    );
    if (unseen.length === 0) return null;

    for (const row of unseen) {
      trackBoundedId(this.injectedExternalMsgIds, row.id);
    }
    const lines: string[] = [];
    for (const row of unseen.slice(-20)) {
      const formatted = rawRecordToAgentMessage(row, this.repo);
      let label = "对话记录";
      let body = "";
      if (formatted.role === "hato_user_batch") {
        label = `用户 (${formatted.channel.toUpperCase()})`;
        body = formatted.text;
      } else if (formatted.role === "hato_persona_turn") {
        label = `你的回复 (${formatted.channel.toUpperCase()})`;
        body = stripPersistedBubbleDelimiter(
          formatted.text,
          this.hatoConfig.gateway.bubbles.delimiter,
        );
      } else if (formatted.role === "hato_executed_event") {
        label = "系统事件";
        body = formatted.text;
      } else {
        body = row.content;
      }
      const clean = body.replace(/\s+/g, " ").trim().slice(0, 600);
      if (clean) {
        lines.push(`- [${label}] ${clean}`);
      }
    }
    if (lines.length === 0) return null;
    return `<external_context_updates>\n以下为你活跃轮次之外发生或路由到工单的近期上下文记录（系统已同步到当前视野）：\n${lines.join("\n")}\n</external_context_updates>`;
  }

  private computeOutcomeTiming(
    outcome: AcpPromptOutcome | undefined,
    turnStartPerf: number,
  ): { latencyMs: number; ttftMs: number; tps: number | null; cacheHitRate: number } {
    const latencyMs = Math.max(1, Math.round(performance.now() - turnStartPerf));
    const ttftMs =
      typeof outcome?.ttftMs === "number"
        ? Math.min(latencyMs, Math.max(0, outcome.ttftMs))
        : latencyMs;
    const genDurationMs = Math.max(1, latencyMs - ttftMs);
    const usage = outcome?.usage;
    const outputTokens = usage?.outputTokens ?? 0;
    const tps =
      outputTokens > 0
        ? Math.round((outputTokens / (genDurationMs / 1000)) * 10) / 10
        : null;
    const inputTokens = usage?.inputTokens ?? 0;
    const cachedReadTokens = usage?.cachedReadTokens ?? 0;
    const cachedWriteTokens = usage?.cachedWriteTokens ?? 0;
    const totalIn = inputTokens + cachedReadTokens + cachedWriteTokens;
    const cacheHitRate = totalIn > 0 ? cachedReadTokens / totalIn : 0;
    return { latencyMs, ttftMs, tps, cacheHitRate };
  }

  private recordTurnTraceMetrics(params: {
    canonicalUserId: string;
    modelId: string;
    outcome: AcpPromptOutcome | undefined;
    turnStartPerf: number;
    userPreview: string;
    recalledIds: string[];
    timeCardText: string;
    toolCalls: string[];
  }): { latencyMs: number; ttftMs: number; cacheHitRate: number; tps: number | null } {
    const { latencyMs, ttftMs, tps, cacheHitRate } = this.computeOutcomeTiming(
      params.outcome,
      params.turnStartPerf,
    );
    const usage = params.outcome?.usage;
    try {
      this.repo.insertTurnTrace({
        canonicalUserId: params.canonicalUserId,
        slot: "persona",
        provider: "agy-acp",
        modelId: params.modelId,
        api: "acp",
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cacheReadTokens: usage?.cachedReadTokens ?? 0,
        cacheWriteTokens: usage?.cachedWriteTokens ?? 0,
        cacheHitRate,
        ttftMs,
        tps,
        userPreview: params.userPreview,
        recalledIds: params.recalledIds,
        timeCardText: params.timeCardText,
        toolCalls: params.toolCalls,
        steps: [],
        latencyMs,
      });
    } catch {
      // ignore trace DB error
    }
    return { latencyMs, ttftMs, cacheHitRate, tps };
  }

  handleIncomingDuringActiveTurn(msg: InboundMessage): ActiveTurnInterruptOutcome {
    const turn = this.activeTurn;
    if (!turn || turn.canonicalUserId !== msg.canonicalUserId) {
      return { action: "none" };
    }

    const messageKey = `${msg.channel}:${msg.platformMsgId}`;
    if (turn.receivedPlatformMessages.has(messageKey)) {
      return { action: "steered", shouldSendAck: false };
    }

    if (EXPLICIT_STOP_RE.test(msg.text.trim())) {
      this.abortActiveTurn(msg.canonicalUserId);
      return { action: "aborted" };
    }

    if (turn.abortedByStop || !msg.text.trim() || msg.attachments.length || msg.images?.length) {
      // Let the gateway queue a full turn for media, or when this turn is closing.
      return { action: "none" };
    }

    turn.lastUserCreatedAt = Math.max(msg.timestampMs, Date.now(), turn.lastUserCreatedAt + 1);
    const savedSteer = this.repo.appendRawMessage({
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      platformMsgId: msg.platformMsgId,
      replyToId: msg.replyToPlatformMsgId ?? null,
      role: "user",
      content: msg.text,
      attachments: msg.attachments,
      createdAt: turn.lastUserCreatedAt,
    });
    trackBoundedId(this.ownPersistedMsgIds, savedSteer.id);
    turn.receivedPlatformMessages.add(messageKey);
    turn.pendingSteerMessages.push(msg);
    if (turn.steerDebounceTimer) clearTimeout(turn.steerDebounceTimer);
    const debounceMs = resolvePersonaLoopConfig(this.hatoConfig).agy.steerDebounceMs;
    if (debounceMs <= 0) {
      this.flushSteer(turn);
    } else {
      turn.steerDebounceTimer = setTimeout(() => this.flushSteer(turn), debounceMs);
      turn.steerDebounceTimer.unref();
    }
    return { action: "steered", shouldSendAck: false };
  }

  private flushSteer(turn: ActiveAgyTurn): void {
    if (turn.steerDebounceTimer) clearTimeout(turn.steerDebounceTimer);
    turn.steerDebounceTimer = null;
    if (!turn.promptStarted || turn.abortedByStop || !turn.pendingSteerMessages.length) return;
    const text = turn.pendingSteerMessages.splice(0).map((msg) => msg.text).join("\n");
    const { silentTimeoutMs } = resolvePersonaLoopConfig(this.hatoConfig).agy;
    turn.inFlightSteerPromises.push(this.acpSession.sendPrompt([{ type: "text", text }], { silentTimeoutMs }));
  }

  abortActiveTurn(canonicalUserId?: string): boolean {
    const turn = this.activeTurn;
    if (!turn) return false;
    if (canonicalUserId && turn.canonicalUserId !== canonicalUserId) {
      return false;
    }
    turn.abortedByStop = true;
    turn.initialization.abort();
    if (turn.steerDebounceTimer) {
      clearTimeout(turn.steerDebounceTimer);
      turn.steerDebounceTimer = null;
    }
    turn.pendingSteerMessages.length = 0;
    if (turn.sentBubbles.length > 0) {
      this.pendingCancelBackfillBubbles.push(...turn.sentBubbles);
    }
    void this.acpSession.cancelActiveTurn();
    return true;
  }

  async handleUserBatch(
    batch: InboundBatch,
    loadedImages: ImageContent[] = [],
    options?: PersonaHandleUserBatchOptions,
  ): Promise<PersonaTurnOutput> {
    const canonicalUserId = batch.canonicalUserId;
    this.activeTurnOriginChannel = batch.originChannel;
    this.resetTurnCounters();

    const { savedUserMsg, wmState } = persistUserInboundBatch(this.repo, batch);
    trackBoundedId(this.ownPersistedMsgIds, savedUserMsg.id);
    const turnStartPerf = performance.now();
    const isFreshSession = !this.acpSession.sessionId;

    const recalledItems = options?.signal?.aborted
      ? []
      : await recallAutoMemoriesForTurn(
          { hatoConfig: this.hatoConfig, memoryStore: this.memoryStore },
          {
            canonicalUserId,
            queryText: batch.combinedText,
            signal: options?.signal,
            seenMemoryKeys: this.sessionInjectedMemoryIds,
          },
        );
    for (const item of recalledItems) {
      this.activeTurnRecalledIds.add(`${item.bank}:${item.id}`);
    }

    const ephemeral = buildEphemeralContextBlock({
      nowMs: Date.now(),
      repo: this.repo,
      canonicalUserId,
      baseTimezone: this.hatoConfig.owner.timezone,
      quietHours: this.hatoConfig.owner.quiet_hours,
    });

    const tailParts: string[] = [];
    if (isFreshSession && wmState.summaryText.trim()) {
      tailParts.push(`<compaction_summary>\n${wmState.summaryText.trim()}\n</compaction_summary>`);
    }
    const recallTail = formatRecalledMemoryTail(recalledItems);
    if (recallTail) tailParts.push(recallTail);
    if (this.pendingCancelBackfillBubbles.length > 0) {
      const backfill = this.pendingCancelBackfillBubbles.splice(0).join("\n");
      tailParts.push(
        `[system_notice: previous_turn_cancelled; already_sent_bubbles="${backfill.replace(/"/g, "'")}"]`,
      );
    }
    const externalBlock = this.collectExternalContextBlock(
      canonicalUserId,
      wmState,
      new Set([savedUserMsg.id]),
    );
    if (externalBlock) tailParts.push(externalBlock);
    tailParts.push(ephemeral.tailText);

    const formattedUserMsg = rawRecordToAgentMessage(savedUserMsg, this.repo);
    const userPromptText =
      formattedUserMsg.role === "hato_user_batch"
        ? formattedUserMsg.text
        : batch.combinedText.trim();
    const promptText = [userPromptText.trim(), ...tailParts].filter(Boolean).join("\n\n");
    const blocks: AcpPromptBlock[] = [];
    for (const img of loadedImages.slice(0, 4)) {
      blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    blocks.push({ type: "text", text: promptText });

    const turnState: ActiveAgyTurn = {
      canonicalUserId,
      abortedByStop: false,
      sentBubbles: [],
      noReplyCalled: false,
      toolCalls: [],
      initialization: new AbortController(),
      promptStarted: false,
      receivedPlatformMessages: new Set([`${batch.originChannel}:${batch.latestPlatformMsgId}`]),
      steerDebounceTimer: null,
      pendingSteerMessages: [],
      inFlightSteerPromises: [],
      lastUserCreatedAt: savedUserMsg.createdAt,
    };
    this.activeTurn = turnState;
    this.activePhotoSender = options?.sendPhotoToUser ?? null;
    this.browserRuntime?.setPhotoSender(options?.sendPhotoToUser ?? null);

    const onAbort = () => {
      if (this.activeTurn === turnState) {
        this.abortActiveTurn(canonicalUserId);
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        this.abortActiveTurn(canonicalUserId);
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const liveTraceId = `live_agy_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const loopCfg = resolvePersonaLoopConfig(this.hatoConfig);
    this.liveTraceTracker?.start({
      id: liveTraceId,
      canonicalUserId,
      slot: "persona",
      provider: "agy-acp",
      modelId: loopCfg.agy.model,
      api: "acp",
      userPreview: batch.combinedText.replace(/\s+/g, " ").trim().slice(0, 60) || null,
      startedAt: Date.now(),
      progressNote: "agy acp 处理中",
    });

    const allowSilent = shouldAllowSilentNoReply(batch.combinedText);

    this.mcpServer.setTurnSink({
      onReply: async (text) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        if (turnState.abortedByStop) {
          return { suppressed: true, reason: "aborted_by_user" };
        }
        if (options?.shouldSuppressSend?.()) {
          return { suppressed: true, reason: "superseded_by_new_user_message" };
        }
        if (isNoReplyOutput(trimmed)) {
          if (turnState.sentBubbles.length > 0) return;
          if (!allowSilent) {
            return {
              rejected: true,
              message:
                "[rejected] The user asked a question or sent a substantive message; silence ([NO_REPLY]) is not allowed. Call `reply` now with an actual response.",
            };
          }
          turnState.noReplyCalled = true;
          return;
        }
        const parts = this.splitAgyReplyText(trimmed, turnState.sentBubbles.length);
        if (parts.length === 0) return;
        turnState.sentBubbles.push(...parts);
        if (options?.sendBubblesToUser) {
          await options.sendBubblesToUser(parts);
        }
      },
      onNoReply: () => {
        if (turnState.sentBubbles.length > 0) return;
        if (!allowSilent) {
          return {
            rejected: true,
            message:
              "[rejected] The user asked a question or sent a substantive message; staying silent is not allowed. Call `reply` now to respond naturally.",
          };
        }
        turnState.noReplyCalled = true;
      },
    });

    let outcome: AcpPromptOutcome | undefined;
    try {
      const signal = turnState.initialization.signal;
      if (!signal.aborted) {
        await this.acpSession.ensureSession([this.mcpServer.getAcpMcpServerSpec()], signal);
      }
      if (!signal.aborted) {
        turnState.promptStarted = true;
        const first = this.acpSession.sendPrompt(blocks, { silentTimeoutMs: loopCfg.agy.silentTimeoutMs });
        if (!turnState.steerDebounceTimer) this.flushSteer(turnState);
        outcome = await first;
        // A reply can finish inside the debounce window. Drain all accepted input
        // before releasing the turn, including input arriving during a prior steer.
        this.flushSteer(turnState);
        while (turnState.inFlightSteerPromises.length) {
          outcome = await turnState.inFlightSteerPromises.shift()!;
          this.flushSteer(turnState);
        }

        if (
          !turnState.abortedByStop &&
          !signal.aborted &&
          !options?.shouldSuppressSend?.() &&
          outcome &&
          !outcome.timedOut &&
          !outcome.error &&
          outcome.stopReason !== "cancelled" &&
          turnState.sentBubbles.length === 0 &&
          !turnState.noReplyCalled
        ) {
          const deniedList = outcome.deniedBuiltinTools;
          const noReplyHint = allowSilent ? " (or call `no_reply` if no reply is needed)" : "";
          const nudgeText =
            deniedList.length > 0
              ? `[system_notice] Your built-in tool call (${deniedList.join(", ")}) was denied by the permission policy, and you have not called \`reply\` or \`no_reply\` yet. Do not retry denied built-in tools; use \`self_config\` for Hato settings or \`delegate\` to run commands. Call \`reply\` now to briefly inform the user${noReplyHint}.`
              : `[system_notice] You did not call \`reply\` or \`no_reply\` in this turn; plain text output is never delivered to the user. Call \`reply\` now to send your message${noReplyHint}.`;
          logWarn(
            "PERSONA",
            `agy turn ended without reply/no_reply (denied=${deniedList.join(",") || "none"}); sending 1-time compliance nudge`,
          );
          const nudgeOutcome = await this.acpSession.sendPrompt([{ type: "text", text: nudgeText }], {
            silentTimeoutMs: Math.min(loopCfg.agy.silentTimeoutMs, 45_000),
          });
          outcome = {
            ...nudgeOutcome,
            deniedBuiltinTools: [
              ...new Set([...deniedList, ...nudgeOutcome.deniedBuiltinTools]),
            ],
            usage: {
              inputTokens: outcome.usage.inputTokens + nudgeOutcome.usage.inputTokens,
              outputTokens: outcome.usage.outputTokens + nudgeOutcome.usage.outputTokens,
              cachedReadTokens: outcome.usage.cachedReadTokens + nudgeOutcome.usage.cachedReadTokens,
              cachedWriteTokens: outcome.usage.cachedWriteTokens + nudgeOutcome.usage.cachedWriteTokens,
              thoughtTokens: outcome.usage.thoughtTokens + nudgeOutcome.usage.thoughtTokens,
              totalTokens: outcome.usage.totalTokens + nudgeOutcome.usage.totalTokens,
              costTotal: outcome.usage.costTotal + nudgeOutcome.usage.costTotal,
            },
          };
          this.flushSteer(turnState);
          while (turnState.inFlightSteerPromises.length) {
            outcome = await turnState.inFlightSteerPromises.shift()!;
            this.flushSteer(turnState);
          }
        }
      }
    } catch (err) {
      if (!turnState.abortedByStop) throw err;
    } finally {
      if (turnState.steerDebounceTimer) {
        clearTimeout(turnState.steerDebounceTimer);
        turnState.steerDebounceTimer = null;
      }
      options?.signal?.removeEventListener("abort", onAbort);
      this.mcpServer.setTurnSink(null);
      this.activeTurn = null;
      this.activePhotoSender = null;
      this.browserRuntime?.setPhotoSender(null);
      this.liveTraceTracker?.finish(liveTraceId);
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - turnStartPerf));
    const usage: Usage = {
      ...emptyPiUsage(),
      input: outcome?.usage.inputTokens ?? 0,
      output: outcome?.usage.outputTokens ?? 0,
      cacheRead: outcome?.usage.cachedReadTokens ?? 0,
      cacheWrite: outcome?.usage.cachedWriteTokens ?? 0,
      totalTokens: outcome?.usage.totalTokens ?? 0,
    };

    if (outcome && (outcome.timedOut || outcome.error)) {
      trackBoundedId(
        this.ownPersistedMsgIds,
        persistInterruptedTurn(
          { repo: this.repo, hatoConfig: this.hatoConfig },
          {
            canonicalUserId,
            channel: batch.originChannel,
            minCreatedAt: turnState.lastUserCreatedAt + 1,
            compactedUntilTs: wmState.compactedUntilTs,
            compactedUntilMsgId: wmState.compactedUntilMsgId,
            sentParts: turnState.sentBubbles,
            err: outcome.error ?? "agy acp silent timeout",
          },
        ),
      );
      if (outcome.timedOut) {
        await this.acpSession.close();
      }
      throw new Error(outcome.error ?? "agy acp silent timeout");
    }

    if (!outcome || turnState.abortedByStop || outcome.stopReason === "cancelled") {
      const cancelTiming = this.computeOutcomeTiming(outcome, turnStartPerf);
      return {
        rawText: "",
        bubbles: [],
        earlyBubbles: turnState.sentBubbles,
        silent: turnState.sentBubbles.length === 0,
        superseded: false,
        abortedByStop: true,
        usage,
        toolCalls: turnState.toolCalls,
        latencyMs: cancelTiming.latencyMs,
        ttftMs: cancelTiming.ttftMs,
        cacheHitRate: 0,
        tps: cancelTiming.tps,
      };
    }

    if (turnState.sentBubbles.length > 0) {
      const persistedContent = joinPersistedBubbles(turnState.sentBubbles, {
        enabled: this.hatoConfig.gateway.bubbles.enabled,
        delimiter: this.hatoConfig.gateway.bubbles.delimiter,
      });
      const savedAssistant = this.repo.appendRawMessage({
        canonicalUserId,
        channel: batch.originChannel,
        role: "assistant",
        content: persistedContent,
        createdAt: Math.max(Date.now(), turnState.lastUserCreatedAt + 1),
      });
      trackBoundedId(this.ownPersistedMsgIds, savedAssistant.id);
    } else if (!turnState.noReplyCalled && !options?.shouldSuppressSend?.()) {
      logWarn(
        "PERSONA",
        `agy turn ended without calling reply or no_reply (stopReason=${outcome.stopReason ?? "unknown"}); suppressing raw text per compliance guardrail`,
      );
      trackBoundedId(
        this.ownPersistedMsgIds,
        persistInterruptedTurn(
          { repo: this.repo, hatoConfig: this.hatoConfig },
          {
            canonicalUserId,
            channel: batch.originChannel,
            minCreatedAt: turnState.lastUserCreatedAt + 1,
            compactedUntilTs: wmState.compactedUntilTs,
            compactedUntilMsgId: wmState.compactedUntilMsgId,
            sentParts: [],
            err: "agy_no_reply_tool_invoked",
          },
        ),
      );
      if (options?.sendBubblesToUser && !options.shouldSuppressSend?.()) {
        const fallbackNotice =
          outcome.deniedBuiltinTools.length > 0
            ? "（刚才有操作触发了工具权限限制，未能自动执行；如需调整配置或排查问题，请换种方式告诉我或手动处理。）"
            : "（刚才这轮回复未能正常发出，你可以再发一次或换个说法试试。）";
        await options.sendBubblesToUser([fallbackNotice]);
      }
    }

    const { ttftMs, cacheHitRate, tps } = this.recordTurnTraceMetrics({
      canonicalUserId,
      modelId: loopCfg.agy.model,
      outcome,
      turnStartPerf,
      userPreview: batch.combinedText.replace(/\s+/g, " ").trim().slice(0, 60),
      recalledIds: [...this.activeTurnRecalledIds],
      timeCardText: ephemeral.tailText,
      toolCalls: turnState.toolCalls,
    });

    return {
      // Bubbles were already streamed via `reply` MCP -> `options.sendBubblesToUser`.
      // Never return rawText here so TurnOrchestrator never proxies raw text.
      rawText: "",
      bubbles: options?.sendBubblesToUser ? [] : turnState.sentBubbles,
      earlyBubbles: options?.sendBubblesToUser ? turnState.sentBubbles : [],
      silent: turnState.noReplyCalled || turnState.sentBubbles.length === 0,
      superseded: false,
      usage,
      toolCalls: turnState.toolCalls,
      latencyMs,
      ttftMs,
      cacheHitRate,
      tps,
    };
  }

  async narrateBackgroundEvent(params: PersonaNarrateBackgroundEventParams): Promise<string[]> {
    this.activeTurnOriginChannel = params.channel;
    this.resetTurnCounters();

    const narrationStartPerf = performance.now();
    const excludeIds = new Set<string>();
    if (params.persistEvent !== false) {
      const savedEvt = this.repo.appendRawMessage({
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        role: "executed_event",
        content: params.eventSummary,
        createdAt: Date.now(),
      });
      trackBoundedId(this.ownPersistedMsgIds, savedEvt.id);
      excludeIds.add(savedEvt.id);
    }

    const wmState = this.repo.getWorkingMemory(params.canonicalUserId);
    const externalBlock = this.collectExternalContextBlock(
      params.canonicalUserId,
      wmState,
      excludeIds,
    );
    const ephemeral = buildEphemeralContextBlock({
      nowMs: Date.now(),
      repo: this.repo,
      canonicalUserId: params.canonicalUserId,
      baseTimezone: this.hatoConfig.owner.timezone,
      quietHours: this.hatoConfig.owner.quiet_hours,
    });
    const narrationParts = [
      params.persistEvent !== false
        ? `${params.promptInstruction}\n${NARRATION_STYLE_ANCHOR}`
        : params.promptInstruction,
      externalBlock,
      ephemeral.tailText,
    ].filter(Boolean);
    const narrationText = narrationParts.join("\n\n");

    const blocks: AcpPromptBlock[] = [];
    for (const img of (params.images ?? []).slice(0, 4)) {
      blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    blocks.push({ type: "text", text: narrationText });

    const sentBubbles: string[] = [];
    let noReplyCalled = false;
    const narrationToolCalls: string[] = [];
    const loopCfg = resolvePersonaLoopConfig(this.hatoConfig);
    const liveTraceId = `live_agy_narr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.liveTraceTracker?.start({
      id: liveTraceId,
      canonicalUserId: params.canonicalUserId,
      slot: "persona",
      provider: "agy-acp",
      modelId: loopCfg.agy.model,
      api: "acp",
      userPreview: params.eventSummary.replace(/\s+/g, " ").trim().slice(0, 60) || null,
      startedAt: Date.now(),
      progressNote: "agy acp 后台播报中",
    });

    this.activeNarrationToolCalls = narrationToolCalls;
    this.activePhotoSender = params.sendPhotoToUser ?? null;
    this.browserRuntime?.setPhotoSender(params.sendPhotoToUser ?? null);
    this.mcpServer.setTurnSink({
      onReply: (text) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        if (isNoReplyOutput(trimmed)) {
          if (sentBubbles.length === 0) {
            noReplyCalled = true;
          }
          return;
        }
        const parts = this.splitAgyReplyText(trimmed, sentBubbles.length);
        if (parts.length > 0) {
          sentBubbles.push(...parts);
        }
      },
      onNoReply: () => {
        if (sentBubbles.length === 0) {
          noReplyCalled = true;
        }
      },
    });

    let outcome: AcpPromptOutcome | undefined;
    try {
      await this.acpSession.ensureSession([this.mcpServer.getAcpMcpServerSpec()]);
      outcome = await this.acpSession.sendPrompt(blocks, {
        silentTimeoutMs: loopCfg.agy.silentTimeoutMs,
      });
      this.recordTurnTraceMetrics({
        canonicalUserId: params.canonicalUserId,
        modelId: loopCfg.agy.model,
        outcome,
        turnStartPerf: narrationStartPerf,
        userPreview: `[narration] ${params.eventSummary.replace(/\s+/g, " ").trim()}`.slice(0, 60),
        recalledIds: [],
        timeCardText: ephemeral.tailText,
        toolCalls: narrationToolCalls,
      });
      if (outcome.timedOut || outcome.error) {
        logWarn(
          "PERSONA",
          `agy narration prompt error (${outcome.error ?? "silent timeout"}); event=${params.eventSummary.slice(0, 80)}`,
        );
        if (params.fallbackMessage) return [params.fallbackMessage];
        if (params.fallbackToSummary) return [params.eventSummary];
        return [];
      }
      if (sentBubbles.length > 0) {
        const persistedContent = joinPersistedBubbles(sentBubbles, {
          enabled: this.hatoConfig.gateway.bubbles.enabled,
          delimiter: this.hatoConfig.gateway.bubbles.delimiter,
        });
        const saved = this.repo.appendRawMessage({
          canonicalUserId: params.canonicalUserId,
          channel: params.channel,
          role: "assistant",
          content: persistedContent,
          createdAt: Date.now(),
        });
        trackBoundedId(this.ownPersistedMsgIds, saved.id);
        params.onAssistantMessagePersisted?.(saved.id);
        return sentBubbles;
      }
      if (noReplyCalled) {
        return ["[NO_REPLY]"];
      }
      logWarn(
        "PERSONA",
        `agy narration ended without calling reply or no_reply (stopReason=${outcome.stopReason ?? "unknown"}); event=${params.eventSummary.slice(0, 80)}`,
      );
      if (params.fallbackMessage) return [params.fallbackMessage];
      return [];
    } catch (err) {
      logWarn("PERSONA", `agy narrateBackgroundEvent failed: ${summarizeError(err)}`);
      if (params.fallbackMessage) return [params.fallbackMessage];
      if (params.fallbackToSummary) return [params.eventSummary];
      return [];
    } finally {
      this.mcpServer.setTurnSink(null);
      this.activePhotoSender = null;
      this.browserRuntime?.setPhotoSender(null);
      this.activeNarrationToolCalls = null;
      this.liveTraceTracker?.finish(liveTraceId);
    }
  }

  async summarizeCompactionBlock(params: PersonaCompactionBlockParams): Promise<string> {
    if ((this.hatoConfig.context.compaction_mode ?? HATO_CONFIG_DEFAULTS.context.compactionMode) === "reuse_conversation") {
      logWarn(
        "COMPACTION",
        'context.compaction_mode="reuse_conversation" is not supported under persona.loop="agy"; using curator slot',
      );
    }
    try {
      return await summarizeCompactionWithCurator(
        {
          modelRegistry: this.modelRegistry,
          proxyRouter: this.proxyRouter,
          hatoConfig: this.hatoConfig,
          repo: this.repo,
          getEffectiveTimezone: (uid) => this.getEffectiveTimezone(uid),
        },
        params,
      );
    } catch (err) {
      logWarn(
        "COMPACTION",
        `curator compaction unavailable under persona.loop="agy", preserving previous summary: ${summarizeError(err)}`,
      );
      return params.previousSummary;
    }
  }

  async dispose(): Promise<void> {
    await this.acpSession.close();
    await this.mcpServer.close();
    logInfo("PERSONA", "AgyPersonaRuntime disposed");
  }
}
