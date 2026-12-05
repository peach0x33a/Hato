import type { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, Usage } from "@earendil-works/pi-ai";
import type { BrowserRuntime, SendPhotoToUserFn } from "../../browser/runtime.js";
import {
  resolveContextCompactionMode,
  resolvePersonaLoopConfig,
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
import type { ActiveTurnInterruptOutcome, PersonaTurnOutput } from "../agent.js";
import { summarizeCompactionWithCurator } from "../compaction-summarizer.js";
import { buildEphemeralContextBlock, NARRATION_STYLE_ANCHOR } from "../context.js";
import { loadPersonaPromptBundle } from "../prompt-loader.js";
import type {
  IPersonaRuntime,
  PersonaCompactionBlockParams,
  PersonaHandleUserBatchOptions,
  PersonaNarrateBackgroundEventParams,
  PersonaToolHost,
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

export interface AgyPersonaRuntimeOptions {
  workspaceDir?: string;
  spawnProcess?: typeof spawn;
  extraAcpArgs?: string[];
  mcpCoreToolsOnly?: boolean;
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
  private toolHost: PersonaToolHost = {
    delegate: null,
    imageGen: null,
    stopTickets: null,
    sensitiveFileConfirm: null,
    selfConfigConfirm: null,
    stickers: null,
    notebook: null,
    sendFile: null,
    sendMessage: null,
    botProfile: null,
    reload: null,
    renderMarkdownImage: null,
  };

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

  constructor(
    private hatoConfig: HatoConfig,
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    private readonly browserRuntime: BrowserRuntime,
    private memoryStore: MemoryStore | null,
    private readonly hatoConfigPath: string,
    private readonly mcpPool: McpClientPool | null = null,
    options?: AgyPersonaRuntimeOptions,
  ) {
    const loopCfg = resolvePersonaLoopConfig(hatoConfig);
    this.workspaceDir =
      options?.workspaceDir ?? join(dirname(hatoConfig.paths.sqlite), "agy-persona-workspace");

    this.reloadPromptAndWorkspace();
    this.allTools = this.buildTools();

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
      allowedReadonlyPaths: this.resolveAllowedReadonlyPaths(hatoConfig),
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
    syncAgyPersonaWorkspace({
      workspaceDir: this.workspaceDir,
      agentsMdContent: renderAgyPersonaAgentsMd({
        basePersonaPrompt: this.basePersonaPrompt,
        personalSkillsIndexText: this.personalSkillsIndexText,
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
        recordDispatchedTaskExecutedEvent(this.repo, params);
      },
      onSentFile: (params) => {
        recordSentFileExecutedEvent(this.repo, params);
      },
      onPersonaThinkingLevelChanged: () => {
        // Managed by agy session config
      },
      onReloadRuntimeFallback: () => {
        this.reloadPromptAndWorkspace();
        this.allTools = this.buildTools();
      },
      isTurnActive: () => Boolean(this.activeTurn),
      markPendingTranscriptRefresh: () => {},
      onMemoryRecalled: (ids) => {
        for (const id of ids) this.activeTurnRecalledIds.add(id);
      },
      onBeforeToolExecute: async (toolName) => {
        this.activeTurn?.toolCalls.push(toolName);
      },
    });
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

  attachToolHost(host: Partial<PersonaToolHost>): void {
    this.toolHost = { ...this.toolHost, ...host };
    if (!this.activeTurn) {
      this.allTools = this.buildTools();
    }
  }

  updateConfig(nextConfig: HatoConfig, nextMemoryStore?: MemoryStore | null): void {
    this.hatoConfig = nextConfig;
    if (nextMemoryStore !== undefined) {
      this.memoryStore = nextMemoryStore;
    }
    const loopCfg = resolvePersonaLoopConfig(nextConfig);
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
  }

  setLiveTraceTracker(tracker: LiveTraceTracker | null): void {
    this.liveTraceTracker = tracker;
  }

  syncThinkingLevelFromRegistry(): void {
    // Thinking/effort for agy loop is configured via persona.agy.effort
  }

  getToolIndexText(): string {
    return "";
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
    // agy maintains its own resident session transcript
  }

  resetSession(): void {
    this.acpSession.resetSession();
    this.repo.setRuntimeSetting(RUNTIME_SETTING_AGY_SESSION_ID, { sessionId: null });
    this.sessionInjectedMemoryIds.clear();
    this.pendingCancelBackfillBubbles = [];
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
    this.repo.appendRawMessage({
      canonicalUserId: msg.canonicalUserId,
      channel: msg.channel,
      platformMsgId: msg.platformMsgId,
      replyToId: msg.replyToPlatformMsgId ?? null,
      role: "user",
      content: msg.text,
      attachments: msg.attachments,
      createdAt: turn.lastUserCreatedAt,
    });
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
    tailParts.push(ephemeral.tailText);

    const promptText = [batch.combinedText.trim(), ...tailParts].filter(Boolean).join("\n\n");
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
        turnState.sentBubbles.push(trimmed);
        if (options?.sendBubblesToUser) {
          await options.sendBubblesToUser([trimmed]);
        }
      },
      onNoReply: () => {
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
          const nudgeText =
            deniedList.length > 0
              ? `[system_notice] Your built-in tool call (${deniedList.join(", ")}) was denied by the permission policy, and you have not called \`reply\` or \`no_reply\` yet. Do not retry denied built-in tools; use \`self_config\` for Hato settings or \`delegate\` to run commands. Call \`reply\` now to briefly inform the user (or call \`no_reply\` if no reply is needed).`
              : "[system_notice] You did not call `reply` or `no_reply` in this turn; plain text output is never delivered to the user. Call `reply` now to send your message (or call `no_reply` if no reply is needed).";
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
      );
      if (outcome.timedOut) {
        await this.acpSession.close();
      }
      throw new Error(outcome.error ?? "agy acp silent timeout");
    }

    const ttftMs =
      typeof outcome?.ttftMs === "number"
        ? Math.min(latencyMs, Math.max(0, outcome.ttftMs))
        : latencyMs;
    const genDurationMs = Math.max(1, latencyMs - ttftMs);
    const outputTokens = outcome?.usage.outputTokens ?? 0;
    const tps =
      outputTokens > 0
        ? Math.round((outputTokens / (genDurationMs / 1000)) * 10) / 10
        : null;

    if (!outcome || turnState.abortedByStop || outcome.stopReason === "cancelled") {
      return {
        rawText: "",
        bubbles: [],
        earlyBubbles: turnState.sentBubbles,
        silent: turnState.sentBubbles.length === 0,
        superseded: false,
        abortedByStop: true,
        usage,
        toolCalls: turnState.toolCalls,
        latencyMs,
        ttftMs,
        cacheHitRate: 0,
        tps,
      };
    }

    if (turnState.sentBubbles.length > 0) {
      const delimiter = this.hatoConfig.gateway.bubbles.enabled
        ? this.hatoConfig.gateway.bubbles.delimiter
        : "\n";
      this.repo.appendRawMessage({
        canonicalUserId,
        channel: batch.originChannel,
        role: "assistant",
        content: turnState.sentBubbles.join(delimiter),
        createdAt: Math.max(Date.now(), turnState.lastUserCreatedAt + 1),
      });
    } else if (!turnState.noReplyCalled && !options?.shouldSuppressSend?.()) {
      logWarn(
        "PERSONA",
        `agy turn ended without calling reply or no_reply (stopReason=${outcome.stopReason ?? "unknown"}); suppressing raw text per compliance guardrail`,
      );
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
      );
      if (options?.sendBubblesToUser && !options.shouldSuppressSend?.()) {
        const fallbackNotice =
          outcome.deniedBuiltinTools.length > 0
            ? "（刚才有操作触发了工具权限限制，未能自动执行；如需调整配置或排查问题，请换种方式告诉我或手动处理。）"
            : "（刚才这轮回复未能正常发出，你可以再发一次或换个说法试试。）";
        await options.sendBubblesToUser([fallbackNotice]);
      }
    }

    const totalIn =
      outcome.usage.inputTokens + outcome.usage.cachedReadTokens + outcome.usage.cachedWriteTokens;
    const cacheHitRate = totalIn > 0 ? outcome.usage.cachedReadTokens / totalIn : 0;
    try {
      this.repo.insertTurnTrace({
        canonicalUserId,
        slot: "persona",
        provider: "agy-acp",
        modelId: loopCfg.agy.model,
        api: "acp",
        inputTokens: outcome.usage.inputTokens,
        outputTokens: outcome.usage.outputTokens,
        cacheReadTokens: outcome.usage.cachedReadTokens,
        cacheWriteTokens: outcome.usage.cachedWriteTokens,
        cacheHitRate,
        ttftMs,
        tps,
        userPreview: batch.combinedText.replace(/\s+/g, " ").trim().slice(0, 60),
        recalledIds: [...this.activeTurnRecalledIds],
        timeCardText: ephemeral.tailText,
        toolCalls: turnState.toolCalls,
        steps: [],
        latencyMs,
      });
    } catch {
      // ignore trace DB error
    }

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

    if (params.persistEvent !== false) {
      this.repo.appendRawMessage({
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        role: "executed_event",
        content: params.eventSummary,
        createdAt: Date.now(),
      });
    }

    const ephemeral = buildEphemeralContextBlock({
      nowMs: Date.now(),
      repo: this.repo,
      canonicalUserId: params.canonicalUserId,
      baseTimezone: this.hatoConfig.owner.timezone,
      quietHours: this.hatoConfig.owner.quiet_hours,
    });
    const narrationText =
      params.persistEvent !== false
        ? `${params.promptInstruction}\n${NARRATION_STYLE_ANCHOR}\n\n${ephemeral.tailText}`
        : `${params.promptInstruction}\n\n${ephemeral.tailText}`;

    const blocks: AcpPromptBlock[] = [];
    for (const img of (params.images ?? []).slice(0, 4)) {
      blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    blocks.push({ type: "text", text: narrationText });

    const sentBubbles: string[] = [];
    let noReplyCalled = false;

    this.activePhotoSender = params.sendPhotoToUser ?? null;
    this.browserRuntime?.setPhotoSender(params.sendPhotoToUser ?? null);
    this.mcpServer.setTurnSink({
      onReply: (text) => {
        const trimmed = text.trim();
        if (trimmed) sentBubbles.push(trimmed);
      },
      onNoReply: () => {
        noReplyCalled = true;
      },
    });

    try {
      const loopCfg = resolvePersonaLoopConfig(this.hatoConfig);
      await this.acpSession.ensureSession([this.mcpServer.getAcpMcpServerSpec()]);
      const outcome = await this.acpSession.sendPrompt(blocks, {
        silentTimeoutMs: loopCfg.agy.silentTimeoutMs,
      });
      if (outcome.timedOut || outcome.error) {
        if (params.fallbackMessage) return [params.fallbackMessage];
        if (params.fallbackToSummary) return [params.eventSummary];
        return [];
      }
      if (sentBubbles.length > 0) {
        const delimiter = this.hatoConfig.gateway.bubbles.enabled
          ? this.hatoConfig.gateway.bubbles.delimiter
          : "\n";
        const saved = this.repo.appendRawMessage({
          canonicalUserId: params.canonicalUserId,
          channel: params.channel,
          role: "assistant",
          content: sentBubbles.join(delimiter),
          createdAt: Date.now(),
        });
        params.onAssistantMessagePersisted?.(saved.id);
        return sentBubbles;
      }
      if (noReplyCalled) {
        return ["[NO_REPLY]"];
      }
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
    }
  }

  async summarizeCompactionBlock(params: PersonaCompactionBlockParams): Promise<string> {
    if (resolveContextCompactionMode(this.hatoConfig) === "reuse_conversation") {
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
