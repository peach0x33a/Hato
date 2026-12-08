import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import type { BrowserRuntime } from "../browser/runtime.js";
import type { ActorLock } from "../bus/actor-bus.js";
import { tryExecuteSlashCommand, type SlashCommandDeps } from "../commands/slash.js";
import { resolveWebConsoleConfig, type HatoConfig } from "../config/app.js";
import { resolveEffectiveSlotViews } from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import { ModelsDevRegistry } from "../config/models-dev.js";
import { ConfigMutationService } from "../config/mutation.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { PlatformHomeBinding } from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketAbortOutcome, TicketCoordinator } from "../dispatch/coordinator.js";
import type { ConfirmActionDetailedResult } from "../gateway/confirmation.js";
import { formatGatewayMessageLog } from "../gateway/msg-log.js";
import type { HomeChannelPlatform, ProactiveChannelOption } from "../gateway/types.js";
import { WebChatGateway } from "../gateway/web.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import type { MemoryStore } from "../memory/store.js";
import type { NotebookService } from "../notebook/service.js";
import { isNoReplyOutput } from "../persona/agent.js";
import { splitIntoBubbles } from "../persona/bubbles.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import type { StickerService } from "../stickers/service.js";
import { logError, logInfo, logWarn, summarizeError } from "../utils/logger.js";
import type { ExternalCliProbeEntry } from "../worker/cli-probe.js";
import {
  handleBrowserAction,
  handleBrowserInput,
  handleBrowserScreenshot,
  handleBrowserStatus,
  handleBrowserStream,
} from "./browser-routes.js";
import {
  handleDeletePromptBlock,
  handleGetConfig,
  handleModelsDevLookup,
  handleModelsDevSearch,
  handleSaveHato,
  handleSaveModels,
  handleSavePrompt,
  handleSavePromptOrder,
  handleSaveSecrets,
  handleSaveThinking,
  handleUpsertPromptBlock,
  type ConfigRoutesDeps,
} from "./config-routes.js";
import {
  buildHomeBindingsSnapshot,
  createHomeRoutesState,
  handleChatMedia,
  handleGetOverview,
  handleListSessions,
  handleSetProactiveChannel,
  handleToggleGateway,
  handleUnbindHome,
  invalidateBotProfileCache,
  type HomeRoutesDeps,
} from "./home-routes.js";
import {
  HttpStatusError,
  consoleAuthPolicy,
  hasConsoleAuthorization,
  readJsonBody,
  sendJson,
  serveStaticAsset,
  timingSafeTokenEqual,
  validateRequestOriginAndHost,
  type WebConsoleReloadResult,
} from "./http-utils.js";
import { tryHandleMediaNotebookRoute } from "./media-notebook-routes.js";
import {
  handleMemoryForget,
  handleMemoryOverview,
  handleMemoryRecall,
  handleMemoryRecords,
  handleMemorySync,
} from "./memory-routes.js";
import {
  createProbeRoutesState,
  handleFetchUpstreamModels,
  handlePersonaAgyModels,
  handleProbe,
  handleTelegramUsersLookup,
  handleTestModel,
  handleWorkerCliModels,
  handleWorkerCliProbe,
  type ProbeRoutesDeps,
} from "./probe-routes.js";
import { SseHub } from "./sse-hub.js";
import { handleAgyUsage, handleGetLogs, handleHealth, handleStatics } from "./stats-routes.js";
import { handleListTickets, handleTicketAbort, handleTicketConfirm } from "./ticket-routes.js";

export type { WebConsoleReloadResult } from "./http-utils.js";

export interface WebConsoleServerDeps {
  hatoConfigPath: string;
  modelsConfigPath: string;
  envPath?: string;
  staticDir?: string;
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getProxyRouter: () => ScopedProxyRouter;
  getStickerService?: () => StickerService;
  getNotebookService?: () => NotebookService | null;
  getRepo: () => HatoRepository;
  getPersonaRuntime: () => IPersonaRuntime;
  getBrowserRuntime: () => BrowserRuntime;
  getCompactionManager: () => CompactionManager;
  getMemoryCurator?: () => MemoryCurator;
  getMemoryStore?: () => MemoryStore | null;
  getTicketCoordinator?: () => TicketCoordinator;
  stopTicket?: (
    canonicalUserId: string,
    ticketId: string,
  ) => Promise<{
    outcome?: TicketAbortOutcome;
    stopped?: Array<{ id: string; briefTitle: string }>;
    nonCancellable?: Array<{ id: string; briefTitle: string; message: string }>;
    message: string;
  }>;
  onConfirmAction?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<string>;
  onConfirmActionDetailed?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<ConfirmActionDetailedResult>;
  getLiveTraceTracker?: () => LiveTraceTracker;
  getActorLock: () => ActorLock;
  getSlashDeps: (canonicalUserId: string) => SlashCommandDeps;
  reloadAll: () => Promise<WebConsoleReloadResult>;
  configMutation?: ConfigMutationService<WebConsoleReloadResult>;
  modelsDevRegistry?: ModelsDevRegistry;
  probeExternalClis?: (config: HatoConfig) => Promise<ExternalCliProbeEntry[]>;
  getGatewayStatus?: () => {
    telegram: { enabled: boolean; running: boolean; online: boolean; username?: string };
    qq: { enabled: boolean; running: boolean; online: boolean; sessionId?: string };
  };
  toggleGateway?: (channel: "tg" | "qq", enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  unbindHome?: (options: {
    channel: HomeChannelPlatform;
    clearChannelWhitelist?: boolean;
  }) => Promise<{
    ok: boolean;
    previousHome: PlatformHomeBinding;
    home: PlatformHomeBinding;
    clearedWhitelist: boolean;
    error?: string;
  }>;
  setProactiveChannel?: (proactiveChannel: ProactiveChannelOption) => Promise<{
    ok: boolean;
    proactiveChannel: ProactiveChannelOption;
    error?: string;
  }>;
  tryHandleConfirmText?: (
    canonicalUserId: string,
    text: string,
  ) => Promise<{ handled: boolean; reply?: string }>;
}

interface WebTurnEntry {
  canonicalUserId: string;
  turnId: string;
  abortController: AbortController;
  cancelled: boolean;
  status: "queued" | "running" | "completed" | "cancelled";
}

/**
 * Embedded HTTP/SSE console server exposing config, diagnostics, telemetry, and live chat APIs
 * alongside the built Vite + beUI SPA bundle.
 */
export class WebConsoleServer {
  private server: http.Server | null = null;
  private boundAddress: { host: string; port: number } | null = null;
  private readonly startedAtMs = Date.now();
  private readonly envPath: string;
  private readonly staticDir: string;
  private readonly modelsDevRegistry: ModelsDevRegistry;
  private readonly configMutation: ConfigMutationService<WebConsoleReloadResult>;
  private readonly webChatGateway: WebChatGateway;
  private readonly sseHub = new SseHub();
  private readonly homeState = createHomeRoutesState();
  private readonly probeState = createProbeRoutesState();
  private readonly activeWebTurns = new Map<string, WebTurnEntry>();
  private readonly earlyCancelledTurns = new Map<string, number>();
  private readonly recentlyFinishedWebTurns = new Map<
    string,
    { status: "completed" | "cancelled"; expiresAt: number }
  >();
  private readonly activeTurnPromises = new Set<Promise<void>>();
  private shutdownAbortController: AbortController | null = null;
  private stopping = false;
  private stopped = false;
  private readonly webTurnContext = new AsyncLocalStorage<WebTurnEntry>();
  private readonly parsedBodyCache = new WeakMap<IncomingMessage, unknown>();

  constructor(private readonly deps: WebConsoleServerDeps) {
    this.envPath = deps.envPath ?? ".env";
    this.staticDir = resolve(deps.staticDir ?? "web/dist");
    this.modelsDevRegistry =
      deps.modelsDevRegistry ??
      new ModelsDevRegistry({
        cacheFilePath: resolve("data/models-dev-cache.json"),
        getProxyRouter: deps.getProxyRouter,
      });
    this.configMutation =
      deps.configMutation ??
      new ConfigMutationService<WebConsoleReloadResult>({
        hatoConfigPath: deps.hatoConfigPath,
        modelsConfigPath: deps.modelsConfigPath,
        envPath: this.envPath,
        getFallbackConfig: deps.getConfig,
        getModelRegistry: deps.getModelRegistry,
        onReload: deps.reloadAll,
      });
    this.webChatGateway = new WebChatGateway({
      getOwnerUserId: () => deps.getConfig().owner.canonical_user_id,
      getTimezone: () => deps.getConfig().owner.timezone,
      getBubbleConfig: () => {
        const b = deps.getConfig().gateway.bubbles;
        return { enabled: b.enabled, maxPerTurn: b.max_per_turn, delimiter: b.delimiter };
      },
      splitBubbles: (text, opts) => splitIntoBubbles(text, opts),
      getRepo: deps.getRepo,
      getMediaDataDir: () => dirname(deps.getConfig().paths.sqlite),
      isPendingTakeover: () => deps.getBrowserRuntime().isPendingTakeover(),
      getSlotViews: () => resolveEffectiveSlotViews(deps.getConfig(), deps.getModelRegistry()),
      getAvailableModels: () => deps.getModelRegistry().listTargets(),
      trySlashCommand: ({ canonicalUserId, text }) =>
        tryExecuteSlashCommand({
          canonicalUserId,
          text,
          channel: "web",
          platformUserId: canonicalUserId,
          deps: deps.getSlashDeps(canonicalUserId),
        }),
      handleChatTurn: async ({ batch, images, emit }) => {
        const uid = batch.canonicalUserId;
        const turnEntry = this.webTurnContext.getStore();
        if (turnEntry?.cancelled || turnEntry?.abortController.signal.aborted) {
          if (turnEntry) turnEntry.status = "cancelled";
          emit({ type: "aborted", turnId: turnEntry?.turnId, queued: true });
          return;
        }

        const compactionManager = deps.getCompactionManager();
        const personaRuntime = deps.getPersonaRuntime();
        const actorLock = deps.getActorLock();
        const ticketCoordinator = deps.getTicketCoordinator?.();
        const signal = turnEntry?.abortController.signal;
        const safeEmit = (payload: Record<string, unknown>) => {
          if (this.stopped) return;
          emit(payload);
        };

        const endTurn =
          typeof compactionManager.beginTurn === "function"
            ? compactionManager.beginTurn(uid)
            : (() => {
                compactionManager.markTurnStarted(uid);
                let ended = false;
                return (opts?: { completed?: boolean; skipReschedule?: boolean }) => {
                  if (ended) return;
                  ended = true;
                  if (!this.stopped && !opts?.skipReschedule) {
                    compactionManager.recordInteraction(uid);
                  }
                };
              })();
        let lockAcquired = false;
        let lockWaitAborted = false;
        let onAbortWhileWaiting: (() => void) | undefined;

        const lockPromise = actorLock.run(uid, async () => {
          lockAcquired = true;
          if (lockWaitAborted || this.stopped || turnEntry?.cancelled || signal?.aborted) {
            if (turnEntry) turnEntry.status = "cancelled";
            if (!lockWaitAborted) {
              safeEmit({ type: "aborted", turnId: turnEntry?.turnId, queued: true });
            }
            endTurn({ completed: false, skipReschedule: this.stopped });
            return;
          }
          let turnCompleted = false;
          try {
            if (turnEntry) {
              turnEntry.status = "running";
            }

            if (deps.tryHandleConfirmText) {
              const confirmRes = await deps
                .tryHandleConfirmText(uid, batch.combinedText)
                .catch(() => ({ handled: false as const }));
              if (this.stopped || turnEntry?.cancelled || signal?.aborted) {
                if (turnEntry) turnEntry.status = "cancelled";
                safeEmit({ type: "aborted", turnId: turnEntry?.turnId });
                return;
              }
              if (confirmRes.handled) {
                turnCompleted = true;
                safeEmit({
                  type: "assistant_bubbles",
                  bubbles: [confirmRes.reply || "已处理确认操作。"],
                });
                return;
              }
            }

            if (ticketCoordinator) {
              const routed = await ticketCoordinator
                .tryRouteInboundToTicket(batch, {
                  signal,
                })
                .catch(() => ({ handledByTicket: false as const }));
              if (this.stopped || turnEntry?.cancelled || signal?.aborted) {
                if (turnEntry) turnEntry.status = "cancelled";
                safeEmit({ type: "aborted", turnId: turnEntry?.turnId });
                return;
              }
              if (routed.handledByTicket) {
                turnCompleted = true;
                if (!this.stopped) {
                  personaRuntime.refreshTranscriptFromDb();
                }
                const ackBubbles = [`已收到补充说明，正在继续执行工单 ${routed.ticketId ?? ""}…`];
                safeEmit({ type: "assistant_bubbles", bubbles: ackBubbles });
                return;
              }
            }

            const output = await personaRuntime.handleUserBatch(batch, images, {
              signal,
              sendPhotoToUser: async (photo, caption) => {
                const dataUrl = `data:image/png;base64,${photo.toString("base64")}`;
                safeEmit({ type: "photo", dataUrl, caption });
              },
              sendBubblesToUser: async (earlyBubbles) => {
                const safeEarly = earlyBubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
                if (safeEarly.length === 0 || this.stopped) return;
                for (const bubble of safeEarly) {
                  console.log(
                    formatGatewayMessageLog({
                      direction: "outbound",
                      channel: "web",
                      timeZone: deps.getConfig().owner.timezone,
                      userSlug: uid,
                      text: bubble,
                    }),
                  );
                }
                safeEmit({ type: "early_bubbles", bubbles: safeEarly });
              },
              onRetryNotice: async (noticeText) => {
                safeEmit({ type: "early_bubbles", bubbles: [noticeText] });
              },
            });

            if (this.stopped || output.abortedByStop || turnEntry?.cancelled) {
              if (turnEntry) turnEntry.status = "cancelled";
              safeEmit({ type: "aborted", turnId: turnEntry?.turnId });
              return;
            }
            turnCompleted = true;
            if (turnEntry) {
              turnEntry.status = "completed";
            }

            const safeBubbles = output.bubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
            for (const bubble of safeBubbles) {
              console.log(
                formatGatewayMessageLog({
                  direction: "outbound",
                  channel: "web",
                  timeZone: deps.getConfig().owner.timezone,
                  userSlug: uid,
                  text: bubble,
                }),
              );
            }

            safeEmit({
              type: "assistant_bubbles",
              bubbles: safeBubbles,
              telemetry: {
                latencyMs: output.latencyMs,
                ttftMs: output.ttftMs,
                cacheHitRate: output.cacheHitRate,
                tps: output.tps,
                toolCalls: output.toolCalls,
              },
            });

            if (!this.stopped) {
              deps.getMemoryCurator?.().recordInteraction(uid);
              void actorLock.runDetached(() => {
                if (this.stopped) return Promise.resolve();
                return compactionManager.checkHighWatermark(uid).catch(() => undefined);
              });
            }
          } finally {
            endTurn({ completed: turnCompleted, skipReschedule: this.stopped });
          }
        });

        if (signal) {
          lockPromise.catch(() => undefined);
          await Promise.race([
            lockPromise,
            new Promise<void>((resolveWait) => {
              if (signal.aborted && !lockAcquired) {
                lockWaitAborted = true;
                resolveWait();
                return;
              }
              onAbortWhileWaiting = () => {
                if (!lockAcquired) {
                  lockWaitAborted = true;
                  resolveWait();
                }
              };
              signal.addEventListener("abort", onAbortWhileWaiting, { once: true });
            }),
          ]).finally(() => {
            if (onAbortWhileWaiting) {
              signal.removeEventListener("abort", onAbortWhileWaiting);
            }
          });
          if (lockWaitAborted) {
            if (turnEntry) turnEntry.status = "cancelled";
            endTurn({ completed: false, skipReschedule: this.stopped });
            safeEmit({ type: "aborted", turnId: turnEntry?.turnId, queued: true });
          }
        } else {
          await lockPromise;
        }
      },
      readJsonBody: (req) => this.readCachedJsonBody(req),
      sendJson,
    });
  }

  private get homeRoutesDeps(): HomeRoutesDeps {
    return {
      hatoConfigPath: this.deps.hatoConfigPath,
      envPath: this.envPath,
      startedAtMs: this.startedAtMs,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getProxyRouter: this.deps.getProxyRouter,
      getRepo: this.deps.getRepo,
      getBrowserRuntime: this.deps.getBrowserRuntime,
      configMutation: this.configMutation,
      reloadAll: this.deps.reloadAll,
      getGatewayStatus: this.deps.getGatewayStatus,
      toggleGateway: this.deps.toggleGateway,
      unbindHome: this.deps.unbindHome,
      setProactiveChannel: this.deps.setProactiveChannel,
    };
  }

  private get configRoutesDeps(): ConfigRoutesDeps {
    return {
      hatoConfigPath: this.deps.hatoConfigPath,
      envPath: this.envPath,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getRepo: this.deps.getRepo,
      configMutation: this.configMutation,
      modelsDevRegistry: this.modelsDevRegistry,
      reloadAll: this.deps.reloadAll,
      getBoundHost: () => this.boundAddress?.host,
    };
  }

  private get probeRoutesDeps(): ProbeRoutesDeps {
    return {
      envPath: this.envPath,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getProxyRouter: this.deps.getProxyRouter,
      getRepo: this.deps.getRepo,
      modelsDevRegistry: this.modelsDevRegistry,
      probeExternalClis: this.deps.probeExternalClis,
    };
  }

  private get statsRoutesDeps() {
    return {
      startedAtMs: this.startedAtMs,
      getConfig: this.deps.getConfig,
      getModelRegistry: this.deps.getModelRegistry,
      getProxyRouter: this.deps.getProxyRouter,
      getRepo: this.deps.getRepo,
      getBrowserRuntime: this.deps.getBrowserRuntime,
      getBoundAddress: () => this.boundAddress,
    };
  }

  private webTurnKey(canonicalUserId: string, turnId: string): string {
    return `${canonicalUserId}\0${turnId}`;
  }

  private pruneTurnTtlMaps(now = Date.now()): void {
    for (const [key, expiresAt] of this.earlyCancelledTurns) {
      if (expiresAt <= now) this.earlyCancelledTurns.delete(key);
    }
    for (const [key, entry] of this.recentlyFinishedWebTurns) {
      if (entry.expiresAt <= now) this.recentlyFinishedWebTurns.delete(key);
    }
  }

  private extractEarlyTurnId(req: IncomingMessage): string | null {
    const rawHeader = req.headers["x-hato-turn-id"];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof headerVal === "string" && headerVal.trim().length > 0) {
      return headerVal.trim();
    }
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const queryVal = parsedUrl.searchParams.get("turnId");
      if (typeof queryVal === "string" && queryVal.trim().length > 0) {
        return queryVal.trim();
      }
    } catch {
      // ignore malformed URL
    }
    return null;
  }

  private createWebTurnEntry(uid: string, turnId: string): WebTurnEntry {
    const key = this.webTurnKey(uid, turnId);
    this.pruneTurnTtlMaps();
    const preCancelled = this.earlyCancelledTurns.delete(key) || this.stopping;
    const entry: WebTurnEntry = {
      canonicalUserId: uid,
      turnId,
      abortController: new AbortController(),
      cancelled: preCancelled,
      status: preCancelled ? "cancelled" : "queued",
    };
    if (preCancelled) {
      entry.abortController.abort();
    }
    this.activeWebTurns.set(key, entry);
    return entry;
  }

  private writeEarlyAbortedSse(res: ServerResponse, turnId: string): void {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "aborted", turnId, queued: true })}\n\n`);
    res.write(
      `data: ${JSON.stringify({ type: "done", pendingTakeover: this.deps.getBrowserRuntime().isPendingTakeover() })}\n\n`,
    );
    res.end();
  }

  private async readCachedJsonBody(
    req: IncomingMessage,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    if (this.parsedBodyCache.has(req)) {
      return this.parsedBodyCache.get(req);
    }
    const parsed = await readJsonBody(req, options);
    this.parsedBodyCache.set(req, parsed);
    return parsed;
  }

  private async handleChatSend(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.stopping) {
      sendJson(res, 503, { ok: false, error: "Server is shutting down" });
      return;
    }

    const uid = this.deps.getConfig().owner.canonical_user_id;
    const earlyTurnId = this.extractEarlyTurnId(req);
    let entry: WebTurnEntry | null = earlyTurnId
      ? this.createWebTurnEntry(uid, earlyTurnId)
      : null;

    const revoked = new AbortController();
    this.sseHub.trackProtectedStream(req, res, () => {
      revoked.abort();
      if (entry) {
        entry.cancelled = true;
        entry.status = "cancelled";
        entry.abortController.abort();
      }
    });

    const turnPromise = (async () => {
      try {
        let body: { turnId?: unknown };
        const shutdownSignal = this.shutdownAbortController?.signal;
        const signals = [revoked.signal];
        if (entry) signals.push(entry.abortController.signal);
        if (shutdownSignal) signals.push(shutdownSignal);
        const readSignal = AbortSignal.any(signals);
        try {
          body = (await this.readCachedJsonBody(req, {
            signal: readSignal,
          })) as { turnId?: unknown };
        } catch (err) {
          if (entry && (entry.cancelled || entry.abortController.signal.aborted)) {
            entry.cancelled = true;
            entry.status = "cancelled";
            this.writeEarlyAbortedSse(res, entry.turnId);
            return;
          }
          if (
            !(err instanceof HttpStatusError) &&
            (this.stopping ||
              shutdownSignal?.aborted ||
              req.destroyed ||
              (err instanceof Error && err.name === "AbortError"))
          ) {
            if (entry) {
              entry.cancelled = true;
              entry.status = "cancelled";
            }
            if (!res.writableEnded) {
              res.end();
            }
            return;
          }
          throw err;
        }
        if (revoked.signal.aborted) return;
        if (!entry) {
          const bodyTurnId =
            typeof body?.turnId === "string" && body.turnId.trim().length > 0
              ? body.turnId.trim()
              : randomUUID();
          entry = this.createWebTurnEntry(uid, bodyTurnId);
        }

        if (entry.cancelled || entry.abortController.signal.aborted) {
          entry.cancelled = true;
          entry.status = "cancelled";
          this.writeEarlyAbortedSse(res, entry.turnId);
          return;
        }

        await this.webTurnContext.run(entry, () => this.webChatGateway.handleSend(req, res));
      } finally {
        if (entry) {
          const key = this.webTurnKey(uid, entry.turnId);
          if (this.activeWebTurns.get(key) === entry) {
            this.activeWebTurns.delete(key);
          }
          this.pruneTurnTtlMaps();
          this.recentlyFinishedWebTurns.set(key, {
            status: entry.cancelled || entry.status === "cancelled" ? "cancelled" : "completed",
            expiresAt: Date.now() + 60_000,
          });
        }
      }
    })();

    this.activeTurnPromises.add(turnPromise);
    try {
      await turnPromise;
    } finally {
      this.activeTurnPromises.delete(turnPromise);
    }
  }

  private async handleChatStop(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as { turnId?: unknown };
    const turnId = typeof body?.turnId === "string" ? body.turnId.trim() : "";
    if (!turnId) {
      sendJson(res, 400, { ok: false, error: "turnId is required" });
      return;
    }
    const uid = this.deps.getConfig().owner.canonical_user_id;
    const key = this.webTurnKey(uid, turnId);
    const entry = this.activeWebTurns.get(key);
    if (!entry) {
      this.pruneTurnTtlMaps();
      const finished = this.recentlyFinishedWebTurns.get(key);
      if (finished) {
        sendJson(res, 200, {
          ok: true,
          turnId,
          stopped: false,
          status: finished.status === "completed" ? "already_completed" : "cancelled",
        });
        return;
      }
      this.earlyCancelledTurns.set(key, Date.now() + 60_000);
      sendJson(res, 200, {
        ok: true,
        turnId,
        stopped: true,
        status: "cancelled",
      });
      return;
    }
    if (entry.status === "completed" || entry.cancelled) {
      sendJson(res, 200, {
        ok: true,
        turnId,
        stopped: false,
        status: entry.status,
      });
      return;
    }
    entry.cancelled = true;
    entry.status = "cancelled";
    entry.abortController.abort();
    sendJson(res, 200, {
      ok: true,
      turnId,
      stopped: true,
      status: "cancelled",
    });
  }

  getAddress(): { host: string; port: number } | null {
    return this.boundAddress ? { ...this.boundAddress } : null;
  }

  invalidateBotProfileCache(channel?: "tg" | "qq"): void {
    invalidateBotProfileCache(this.homeState, channel);
  }

  notifyChatHistoryUpdated(reason: string, ticketId?: string): void {
    this.sseHub.notifyChatHistoryUpdated(reason, ticketId);
  }

  refreshStreamAuthorization(): void {
    this.sseHub.refreshStreamAuthorization(this.boundAddress?.host ?? null, this.deps.getConfig());
  }

  async start(): Promise<{ host: string; port: number } | null> {
    const cfg = resolveWebConsoleConfig(this.deps.getConfig());
    if (!cfg.enabled) return null;
    if (this.server) return this.getAddress();
    const auth = consoleAuthPolicy(cfg, cfg.host);
    if (auth.required && !auth.token) {
      throw new Error(
        "Web Console authentication requires a configured auth_token_env and a non-empty token.",
      );
    }
    this.stopping = false;
    this.stopped = false;
    this.shutdownAbortController = new AbortController();
    this.modelsDevRegistry.warmCache();

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res, cfg.host);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(cfg.port, cfg.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    const addr = server.address();
    this.server = server;
    const port = addr && typeof addr !== "string" ? addr.port : cfg.port;
    this.boundAddress = { host: cfg.host, port };
    logInfo("WEB", `console listening on http://${cfg.host}:${port}`);
    return { host: cfg.host, port };
  }

  async stop(options?: { drainTimeoutMs?: number }): Promise<{ drained: boolean }> {
    this.stopping = true;
    this.shutdownAbortController?.abort();
    const drainTimeoutMs = options?.drainTimeoutMs ?? 10_000;
    const srv = this.server;
    this.server = null;
    this.boundAddress = null;

    const closePromise = srv
      ? new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
      : Promise.resolve();

    for (const entry of this.activeWebTurns.values()) {
      if (!entry.cancelled && entry.status !== "completed") {
        entry.cancelled = true;
        entry.status = "cancelled";
        entry.abortController.abort();
      }
    }

    let drained = true;
    if (this.activeTurnPromises.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.activeTurnPromises]),
        new Promise<void>((resolveTimeout) => {
          timer = setTimeout(() => {
            drained = false;
            resolveTimeout();
          }, drainTimeoutMs);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (!drained) {
        logWarn(
          "WEB",
          `WebConsoleServer.stop() drain timed out after ${drainTimeoutMs}ms with ${this.activeTurnPromises.size} active turn(s); forcing close`,
        );
      }
    }

    this.stopped = true;
    this.sseHub.closeAll();

    if (!srv) return { drained };
    srv.closeAllConnections?.();
    if (drained) {
      await closePromise;
    } else {
      await Promise.race([
        closePromise,
        new Promise<void>((resolveWait) => setTimeout(resolveWait, 200)),
      ]);
    }
    return { drained };
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    boundHost: string,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = parsedUrl.pathname;

    try {
      if (pathname.startsWith("/api/")) {
        const csrfCheck = validateRequestOriginAndHost(req, method, boundHost);
        if (!csrfCheck.ok) {
          sendJson(res, 403, { ok: false, error: csrfCheck.error });
          return;
        }
      }

      if (pathname === "/api/health" && method === "GET") {
        handleHealth(this.statsRoutesDeps, boundHost, res);
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!this.isAuthorized(req, pathname, parsedUrl, boundHost)) {
          sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing console token" });
          return;
        }

        if (method === "GET" && (pathname.endsWith("/stream") || pathname === "/api/chat/events")) {
          this.sseHub.trackProtectedStream(req, res);
        }

        if (pathname === "/api/overview" && method === "GET") {
          await handleGetOverview(this.homeRoutesDeps, this.homeState, res);
          return;
        }
        if (pathname === "/api/pairing-code" && method === "GET") {
          const refresh = parsedUrl.searchParams.get("refresh") === "1";
          const chParam = parsedUrl.searchParams.get("channel");
          const refreshChannel: HomeChannelPlatform | undefined =
            chParam === "tg" || chParam === "qq" ? chParam : undefined;
          sendJson(res, 200, buildHomeBindingsSnapshot(this.homeRoutesDeps, { refresh, refreshChannel }));
          return;
        }
        if (pathname === "/api/home/unbind" && method === "POST") {
          await handleUnbindHome(this.homeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/home/proactive-channel" && method === "PUT") {
          await handleSetProactiveChannel(this.homeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/gateway/toggle" && method === "POST") {
          await handleToggleGateway(this.homeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/sessions" && method === "GET") {
          handleListSessions(this.homeRoutesDeps, res);
          return;
        }
        if (pathname === "/api/chat/history" && method === "GET") {
          await this.webChatGateway.handleHistory(parsedUrl, res);
          return;
        }
        if (pathname === "/api/chat/media" && method === "GET") {
          handleChatMedia(this.homeRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/chat/send" && method === "POST") {
          await this.handleChatSend(req, res);
          return;
        }
        if (pathname === "/api/chat/stop" && method === "POST") {
          await this.handleChatStop(req, res);
          return;
        }
        if (pathname === "/api/chat/events" && method === "GET") {
          this.sseHub.handleChatEventsStream(req, res);
          return;
        }
        if (pathname === "/api/config" && method === "GET") {
          await handleGetConfig(this.configRoutesDeps, res);
          return;
        }
        if (pathname === "/api/config/hato" && method === "PUT") {
          await handleSaveHato(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/models" && method === "PUT") {
          await handleSaveModels(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/thinking" && method === "PUT") {
          await handleSaveThinking(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/models/test" && method === "POST") {
          await handleTestModel(this.probeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/models/upstream" && method === "POST") {
          await handleFetchUpstreamModels(this.probeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/models-dev/lookup" && method === "GET") {
          await handleModelsDevLookup(this.configRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/models-dev/search" && method === "GET") {
          await handleModelsDevSearch(this.configRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/config/prompt" && method === "PUT") {
          await handleSavePrompt(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/prompts/order" && method === "PUT") {
          await handleSavePromptOrder(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/prompts/block" && method === "PUT") {
          await handleUpsertPromptBlock(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/prompts/block" && method === "DELETE") {
          await handleDeletePromptBlock(this.configRoutesDeps, parsedUrl, req, res);
          return;
        }
        if (pathname === "/api/config/secrets" && method === "PUT") {
          await handleSaveSecrets(this.configRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/config/reload" && method === "POST") {
          const reloadRes = await this.configMutation.reloadRuntime();
          sendJson(res, 200, { ok: true, ...reloadRes });
          return;
        }
        if (pathname === "/api/config/probe" && method === "POST") {
          await handleProbe(this.probeRoutesDeps, req, res);
          return;
        }
        if (pathname === "/api/gateway/telegram/users" && method === "POST") {
          await handleTelegramUsersLookup(this.probeRoutesDeps, this.probeState, req, res);
          return;
        }
        if (pathname === "/api/worker/cli-probe" && (method === "GET" || method === "POST")) {
          await handleWorkerCliProbe(this.probeRoutesDeps, this.probeState, method, parsedUrl, res);
          return;
        }
        if (pathname === "/api/worker/cli-models" && method === "GET") {
          await handleWorkerCliModels(this.probeRoutesDeps, this.probeState, parsedUrl, res);
          return;
        }
        if (pathname === "/api/persona/agy/models" && method === "GET") {
          await handlePersonaAgyModels(this.probeRoutesDeps, this.probeState, parsedUrl, res);
          return;
        }
        if (pathname === "/api/memory/overview" && method === "GET") {
          await handleMemoryOverview(this.deps, res);
          return;
        }
        if (pathname === "/api/memory/records" && method === "GET") {
          await handleMemoryRecords(this.deps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/memory/recall" && method === "POST") {
          await handleMemoryRecall(this.deps, req, res);
          return;
        }
        if (pathname === "/api/memory/sync" && method === "POST") {
          await handleMemorySync(this.deps, req, res);
          return;
        }
        if (pathname === "/api/memory/forget" && method === "POST") {
          await handleMemoryForget(this.deps, req, res);
          return;
        }
        if (pathname === "/api/statics" && method === "GET") {
          handleStatics(this.statsRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/agy/usage" && method === "GET") {
          await handleAgyUsage(this.statsRoutesDeps, parsedUrl, res);
          return;
        }
        if (pathname === "/api/traces/stream" && method === "GET") {
          this.sseHub.handleTracesStream(this.deps, req, res);
          return;
        }
        if (pathname === "/api/logs" && method === "GET") {
          handleGetLogs(parsedUrl, res);
          return;
        }
        if (pathname === "/api/logs/stream" && method === "GET") {
          this.sseHub.handleLogsStream(req, res);
          return;
        }
        if (await tryHandleMediaNotebookRoute(this.deps, req, res, pathname, method, parsedUrl)) {
          return;
        }
        if (res.writableEnded) return;
        if (pathname === "/api/tickets" && method === "GET") {
          handleListTickets(this.deps, res, parsedUrl);
          return;
        }
        if (pathname === "/api/tickets/stream" && method === "GET") {
          this.sseHub.handleTicketActivityStream(this.deps, parsedUrl, req, res);
          return;
        }
        if (pathname === "/api/tickets/confirm" && method === "POST") {
          await handleTicketConfirm(this.deps, req, res);
          return;
        }
        if (pathname === "/api/tickets/abort" && method === "POST") {
          await handleTicketAbort(this.deps, req, res);
          return;
        }
        if (pathname === "/api/browser/status" && method === "GET") {
          await handleBrowserStatus(this.deps, res);
          return;
        }
        if (pathname === "/api/browser/stream" && method === "GET") {
          handleBrowserStream(this.deps, req, res);
          return;
        }
        if (pathname === "/api/browser/screenshot" && method === "GET") {
          await handleBrowserScreenshot(this.deps, res);
          return;
        }
        if (pathname === "/api/browser/action" && method === "POST") {
          await handleBrowserAction(this.deps, req, res);
          return;
        }
        if (pathname === "/api/browser/input" && method === "POST") {
          await handleBrowserInput(this.deps, req, res);
          return;
        }

        sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      if (method === "GET" || method === "HEAD") {
        serveStaticAsset(this.staticDir, pathname, res, method === "HEAD");
        return;
      }

      sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
    } catch (err) {
      const statusCode = err instanceof HttpStatusError ? err.statusCode : 500;
      const msg = err instanceof HttpStatusError ? err.message : summarizeError(err);
      if (statusCode >= 500) {
        logError("WEB", `${method} ${pathname} (${statusCode})`, err);
      } else if (statusCode >= 400 && statusCode !== 401) {
        logWarn("WEB", `${method} ${pathname} (${statusCode}): ${msg}`);
      }
      if (!res.headersSent) {
        sendJson(res, statusCode, { ok: false, error: msg });
      } else {
        res.end();
      }
    }
  }

  private isAuthorized(
    req: IncomingMessage,
    pathname: string,
    parsedUrl: URL,
    boundHost: string,
  ): boolean {
    const consoleCfg = resolveWebConsoleConfig(this.deps.getConfig());
    const policy = consoleAuthPolicy(consoleCfg, boundHost);
    if (hasConsoleAuthorization(req, policy)) return true;
    const requiredToken = policy.token;
    if (!requiredToken) return false;

    // Support query token exclusively for image <img> tags on chat media, sticker & notebook thumbnails.
    if (
      (req.method ?? "GET").toUpperCase() === "GET" &&
      (pathname === "/api/chat/media" ||
        /^\/api\/stickers\/[^/]+\/image$/.test(pathname) ||
        /^\/api\/notebook\/[^/]+\/image$/.test(pathname))
    ) {
      const queryToken = parsedUrl.searchParams.get("token")?.trim() ?? "";
      if (queryToken && timingSafeTokenEqual(queryToken, requiredToken)) {
        return true;
      }
    }

    return false;
  }
}
