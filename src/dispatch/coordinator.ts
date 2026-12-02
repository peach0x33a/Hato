import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { EventBus } from "../bus/actor-bus.js";
import {
  resolveWorkerExecutionMode,
  resolveWorkerExternalCliConfig,
  resolveWorkerVmWorkdir,
  type HatoConfig,
} from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import {
  ACTIVE_TICKET_STATUSES,
  type ActiveTicketsCursor,
  type HatoRepository,
} from "../db/repo.js";
import type { ChannelName, InboundBatch } from "../gateway/types.js";
import {
  buildTicketSummaryView,
  EXPIRED_CONFIRM_MESSAGE,
  resolveConfirmActionOptions,
  resolveFailedConfirmTransition,
  validateConfirmToken,
  type ConfirmActionDetailedResult,
  type ConfirmActionOptions,
  type GenericConfirmAbortResult,
} from "../gateway/confirmation.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import { computeTurnMetrics } from "../stats/metrics.js";
import { logError, logInfo, summarizeError } from "../utils/logger.js";
import type { TicketActivitySink, WorkerExecutionDispatcher } from "../contracts/worker.js";
import { isValidCronExpression, nextCronTime } from "./script-scheduler.js";
import { parseLocalDateTimeToEpochMs } from "../time/clock.js";
import type { NeutralRouter } from "./router.js";
import {
  parseWorkerMandate,
  type RouterDecision,
  type WorkerMandate,
  type WorkerResult,
} from "./schema.js";

export type TicketAbortOutcome =
  | "stopped"
  | "process_exit_unconfirmed"
  | "non_cancellable"
  | "already_finished"
  | "not_found";

export interface TicketAbortResult {
  ticketId: string;
  outcome: TicketAbortOutcome;
  message: string;
}

export interface BulkTicketAbortResult {
  stopped: Array<{ id: string; briefTitle: string }>;
  nonCancellable: Array<{ id: string; briefTitle: string; message: string }>;
  exitUnconfirmed?: Array<{ id: string; briefTitle: string; message: string }>;
}

export function formatBulkStopMessage(
  stopped: ReadonlyArray<{ id: string; briefTitle: string }>,
  nonCancellable: ReadonlyArray<{ id: string; briefTitle: string }>,
  exitUnconfirmed: ReadonlyArray<{ id: string; briefTitle: string }> = [],
): string {
  if (stopped.length === 0 && nonCancellable.length === 0) {
    return "当前没有运行中的后台任务。";
  }
  const parts: string[] = [];
  if (stopped.length > 0) {
    parts.push(
      `已停止 ${stopped.length} 个后台任务：${stopped.map((t) => `${t.id} (${t.briefTitle})`).join("、")}`,
    );
  }
  if (exitUnconfirmed.length > 0) {
    const label = exitUnconfirmed.map((t) => `${t.id} (${t.briefTitle})`).join("、");
    parts.push(`其中 ${exitUnconfirmed.length} 个任务后台进程退出尚未确认（${label}），请留意残留进程`);
  }
  if (nonCancellable.length > 0) {
    const label = nonCancellable.map((t) => `${t.id} (${t.briefTitle})`).join("、");
    parts.push(
      stopped.length > 0
        ? `另有 ${nonCancellable.length} 个任务已进入不可取消的确认执行阶段（${label}），请等待其完成`
        : `未停止任何任务：${nonCancellable.length} 个任务已进入不可取消的确认执行阶段（${label}），请等待其完成`,
    );
  }
  return parts.length === 1 && stopped.length > 0 ? parts[0]! : `${parts.join("；")}。`;
}

export interface TicketCoordinatorDeps {
  getHatoConfig: () => HatoConfig;
  repo: HatoRepository;
  router: NeutralRouter;
  dispatcher: WorkerExecutionDispatcher;
  activitySink?: TicketActivitySink;
  bus: EventBus;
  getModelRegistry?: () => ModelRegistry;
  proxyRouter?: ScopedProxyRouter;
  liveTraceTracker?: LiveTraceTracker;
  maxConcurrentTickets?: number;
  runDetached?: <T>(fn: () => T) => T;
  onAbortGenericConfirm?: (ticketId: string) => Promise<GenericConfirmAbortResult>;
}

const DEFAULT_MAX_CONCURRENT_TICKETS = 5;

/**
 * Coordinates fast `delegate()` queueing, asynchronous Neutral Router boundary setting,
 * Worker execution/resumption, `needs_input` reply classification, and confirmation callbacks.
 */
export class TicketCoordinator {
  private readonly pendingRuns = new Set<Promise<void>>();
  private readonly maxConcurrentTickets: number;

  constructor(private readonly deps: TicketCoordinatorDeps) {
    this.maxConcurrentTickets = Math.max(1, deps.maxConcurrentTickets ?? DEFAULT_MAX_CONCURRENT_TICKETS);
  }

  /**
   * Mark tickets left in `routing`/`running` from a previous crashed/restarted process as failed.
   */
  recoverStaleTickets(): number {
    return this.deps.repo.failStaleInFlightTickets();
  }

  async abortAll(): Promise<void> {
    await this.deps.dispatcher.abortAll();
  }

  private emitTicketLiveMeta(ticketId: string): void {
    const row = this.deps.repo.getTicket(ticketId);
    if (!row) return;
    const mandate = parseWorkerMandate(row.mandateJson);
    this.deps.activitySink?.emitTicketUpdate(
      buildTicketSummaryView(row, mandate?.workspace_dir),
    );
  }

  async abortTicketDetailed(ticketId: string): Promise<TicketAbortResult> {
    if (this.deps.onAbortGenericConfirm) {
      const genericResult = await this.deps.onAbortGenericConfirm(ticketId);
      if (genericResult.handled) {
        this.emitTicketLiveMeta(ticketId);
        const outcome: TicketAbortOutcome = genericResult.cancelled
          ? "stopped"
          : genericResult.reason === "non_cancellable"
            ? "non_cancellable"
            : "already_finished";
        return {
          ticketId,
          outcome,
          message: genericResult.message,
        };
      }
    }
    const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ACTIVE_TICKET_STATUSES,
      toStatus: "cancelled",
      patch: {
        progressNote: "已手动中止任务",
      },
    });
    if (!cancelled) {
      const row = this.deps.repo.getTicket(ticketId);
      if (!row) {
        return {
          ticketId,
          outcome: "not_found",
          message: `未找到工单 ${ticketId}`,
        };
      }
      return {
        ticketId,
        outcome: "already_finished",
        message: `工单 ${ticketId} 已结束（${row.status}）。`,
      };
    }
    this.emitTicketLiveMeta(ticketId);
    let processExitUnconfirmed = false;
    try {
      const abortRes = await this.deps.dispatcher.abort(ticketId);
      if (abortRes && abortRes.processExitUnconfirmed === true) {
        processExitUnconfirmed = true;
      }
    } catch (err) {
      logError("DISPATCH", `abort backend cleanup failed for ${ticketId}`, err);
      processExitUnconfirmed = true;
    }
    if (processExitUnconfirmed) {
      return {
        ticketId,
        outcome: "process_exit_unconfirmed",
        message: `已中止工单 ${ticketId}，但后台进程退出尚未确认，请留意残留进程。`,
      };
    }
    return {
      ticketId,
      outcome: "stopped",
      message: `已中止工单 ${ticketId}`,
    };
  }

  async abortTicket(ticketId: string): Promise<string> {
    return (await this.abortTicketDetailed(ticketId)).message;
  }

  async abortActiveForUserDetailed(canonicalUserId: string): Promise<BulkTicketAbortResult> {
    const snapshot: Array<{ id: string; briefTitle: string }> = [];
    const seenIds = new Set<string>();

    if (typeof this.deps.repo.listAllActiveTickets === "function") {
      for (const row of this.deps.repo.listAllActiveTickets(canonicalUserId)) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        snapshot.push({ id: row.id, briefTitle: row.briefTitle });
      }
    } else {
      const pageSize = 50;
      let cursor: ActiveTicketsCursor | undefined;
      while (true) {
        const page = this.deps.repo.listActiveTickets(canonicalUserId, pageSize, cursor);
        if (page.length === 0) break;
        for (const row of page) {
          if (seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          snapshot.push({ id: row.id, briefTitle: row.briefTitle });
        }
        if (page.length < pageSize) break;
        const last = page[page.length - 1]!;
        cursor = { updatedAt: last.updatedAt, id: last.id };
      }
    }

    const stopped: Array<{ id: string; briefTitle: string }> = [];
    const nonCancellable: Array<{ id: string; briefTitle: string; message: string }> = [];
    const exitUnconfirmed: Array<{ id: string; briefTitle: string; message: string }> = [];

    for (const row of snapshot) {
      const res = await this.abortTicketDetailed(row.id);
      if (res.outcome === "stopped") {
        stopped.push({ id: row.id, briefTitle: row.briefTitle });
      } else if (res.outcome === "process_exit_unconfirmed") {
        stopped.push({ id: row.id, briefTitle: row.briefTitle });
        exitUnconfirmed.push({
          id: row.id,
          briefTitle: row.briefTitle,
          message: res.message,
        });
      } else if (res.outcome === "non_cancellable") {
        nonCancellable.push({
          id: row.id,
          briefTitle: row.briefTitle,
          message: res.message,
        });
      }
    }

    return { stopped, nonCancellable, exitUnconfirmed };
  }

  async abortActiveForUser(
    canonicalUserId: string,
  ): Promise<Array<{ id: string; briefTitle: string }>> {
    return (await this.abortActiveForUserDetailed(canonicalUserId)).stopped;
  }

  enqueueDelegation(params: {
    canonicalUserId: string;
    originChannel: ChannelName;
    hint: string;
    urgency?: "normal" | "high";
    deliverFiles?: boolean;
  }): { ticketId: string; status: "routing" } {
    if (this.pendingRuns.size >= this.maxConcurrentTickets) {
      throw new Error(
        `当前后台并发任务已达上限 (${this.maxConcurrentTickets})，请等待已有任务完成后再派发。`,
      );
    }
    const cfg = this.deps.getHatoConfig();
    const ticketId = `t_${randomBytes(4).toString("hex")}`;
    const briefTitle = params.hint.trim().slice(0, 48) || "后台任务";

    this.deps.repo.createTicket({
      id: ticketId,
      canonicalUserId: params.canonicalUserId,
      status: "routing",
      backend: cfg.worker.default_backend,
      briefTitle,
      originChannel: params.originChannel,
      progressNote: "正在分析任务上下文与边界",
    });

    const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
    const job = detach(() =>
      this.processDelegation(ticketId, params).catch((err) => {
        logError("DISPATCH", `delegation ${ticketId} crashed`, err);
      }),
    );
    this.trackPending(job);

    return { ticketId, status: "routing" };
  }

  /**
   * Check whether an incoming user batch answers an active `needs_input` ticket.
   */
  async tryRouteInboundToTicket(
    batch: InboundBatch,
    options?: { signal?: AbortSignal },
  ): Promise<{
    handledByTicket: boolean;
    ticketId?: string;
  }> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return { handledByTicket: false };
    }

    const waitingTickets = this.deps.repo.listTicketsByStatus(
      batch.canonicalUserId,
      "needs_input",
      20,
    );
    if (waitingTickets.length === 0) {
      return { handledByTicket: false };
    }

    const candidateSnapshots = new Map<
      string,
      { updatedAt: number; resultJson: string | null; contextToMsgId: string | null }
    >();
    const parsedQuestions = waitingTickets.map((t) => {
      candidateSnapshots.set(t.id, {
        updatedAt: t.updatedAt,
        resultJson: t.resultJson ?? null,
        contextToMsgId: t.contextToMsgId ?? null,
      });
      let question: string | undefined;
      if (t.resultJson) {
        try {
          const parsed = JSON.parse(t.resultJson) as { question?: string };
          question = parsed.question;
        } catch {
          question = undefined;
        }
      }
      return { id: t.id, briefTitle: t.briefTitle, question };
    });

    if (signal?.aborted) {
      return { handledByTicket: false };
    }

    const classifyPromise = this.deps.router.classifyNeedsInputReply({
      canonicalUserId: batch.canonicalUserId,
      latestUserText: batch.combinedText,
      needsInputTickets: parsedQuestions,
      signal,
    });
    let decision: Awaited<typeof classifyPromise> | null;
    if (signal) {
      classifyPromise.catch(() => undefined);
      let onAbort: (() => void) | undefined;
      decision = await Promise.race([
        classifyPromise,
        new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      });
    } else {
      decision = await classifyPromise;
    }

    if (!decision || signal?.aborted) {
      return { handledByTicket: false };
    }

    if (decision.route !== "reply_ticket" || !decision.ticket_id) {
      return { handledByTicket: false };
    }

    const snapshot = candidateSnapshots.get(decision.ticket_id);
    if (!snapshot) {
      return { handledByTicket: false };
    }

    const claimed = this.deps.repo.claimNeedsInputTicket({
      ticketId: decision.ticket_id,
      canonicalUserId: batch.canonicalUserId,
      expectedUpdatedAt: snapshot.updatedAt,
      expectedResultJson: snapshot.resultJson,
      expectedContextToMsgId: snapshot.contextToMsgId,
      replyMessage: {
        channel: batch.originChannel,
        platformMsgId: batch.latestPlatformMsgId,
        replyToId: batch.replyToPlatformMsgId ?? null,
        content: batch.combinedText,
        attachments: batch.attachments,
        createdAt: batch.lastTimestampMs,
      },
    });
    if (!claimed) {
      return { handledByTicket: false };
    }

    const target = claimed.ticket;
    const cfg = this.deps.getHatoConfig();
    const replyText = decision.objective_reply?.trim() || batch.combinedText;

    if (!target.mandateJson) {
      const deliverFiles = parseDeliverFilesFromResultJson(claimed.previousResultJson);
      const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
      const job = detach(() =>
        this.processDelegation(target.id, {
          canonicalUserId: target.canonicalUserId,
          originChannel: target.originChannel as ChannelName,
          hint: `${target.briefTitle}\n用户补充：${replyText}`,
          deliverFiles,
        }).catch((err) => {
          logError("DISPATCH", `re-route ${target.id} failed`, err);
        }),
      );
      this.trackPending(job);
      return { handledByTicket: true, ticketId: target.id };
    }

    const mandate =
      parseWorkerMandate(target.mandateJson) ??
      buildDefaultMandate(cfg, target.id);

    const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
    const job = detach(() =>
      this.runTicketResume(
        {
          ticketId: target.id,
          canonicalUserId: target.canonicalUserId,
          backend: target.backend as WorkerMandate extends never ? never : any,
          briefTitle: target.briefTitle,
          contextId: target.contextId || `ctx_${target.id}`,
          externalSessionId: target.externalSessionId,
        },
        mandate,
        target.originChannel as ChannelName,
        replyText,
      ).catch((err) => {
        logError("DISPATCH", `resume ${target.id} failed`, err);
      }),
    );
    this.trackPending(job);

    return { handledByTicket: true, ticketId: target.id };
  }

  async handleConfirmActionDetailed(
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ): Promise<ConfirmActionDetailedResult> {
    const options = resolveConfirmActionOptions(tokenOrOptions);
    const current = this.deps.repo.getTicket(ticketId);
    if (!current) {
      return {
        outcome: "not_found",
        message: `未找到工单 ${ticketId}`,
      };
    }
    if (current.status !== "awaiting_confirm") {
      return {
        outcome: "already_finished",
        message: `工单 ${ticketId} 当前状态为 ${current.status}，无需确认。`,
      };
    }
    if (!validateConfirmToken(current.resultJson, options)) {
      return {
        outcome: "expired",
        message: EXPIRED_CONFIRM_MESSAGE,
      };
    }

    if (!approved) {
      const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        expectedResultJson: current.resultJson ?? null,
        patch: {
          progressNote: "用户已取消执行",
        },
      });
      if (!cancelled) {
        return resolveFailedConfirmTransition(this.deps.repo, ticketId);
      }
      this.emitTicketLiveMeta(ticketId);
      return {
        outcome: "cancelled",
        message: `已取消工单 ${ticketId}`,
      };
    }

    const claimed = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["awaiting_confirm"],
      toStatus: "running",
      expectedResultJson: current.resultJson ?? null,
      patch: {
        progressNote: "用户已确认，恢复执行",
      },
    });
    if (!claimed) {
      return resolveFailedConfirmTransition(this.deps.repo, ticketId);
    }

    const cfg = this.deps.getHatoConfig();
    const mandate =
      parseWorkerMandate(claimed.mandateJson) ?? buildDefaultMandate(cfg, claimed.id);

    const detach = this.deps.runDetached ?? (<T>(fn: () => T) => fn());
    const job = detach(() =>
      this.runTicketResume(
        {
          ticketId: claimed.id,
          canonicalUserId: claimed.canonicalUserId,
          backend: claimed.backend as any,
          briefTitle: claimed.briefTitle,
          contextId: claimed.contextId || `ctx_${claimed.id}`,
          externalSessionId: claimed.externalSessionId,
        },
        mandate,
        claimed.originChannel as ChannelName,
        "用户已确认批准该高危操作，请继续完成任务。",
        true,
      ).catch((err) => {
        logError("DISPATCH", `confirmed resume ${ticketId} failed`, err);
      }),
    );
    this.trackPending(job);

    return {
      outcome: "approved",
      message: `已确认执行工单 ${ticketId}`,
    };
  }

  async handleConfirmAction(
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ): Promise<string> {
    return (await this.handleConfirmActionDetailed(ticketId, approved, tokenOrOptions)).message;
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingRuns.size > 0) {
      await Promise.all([...this.pendingRuns]);
    }
  }

  private trackPending(p: Promise<void>): void {
    this.pendingRuns.add(p);
    void p.finally(() => {
      this.pendingRuns.delete(p);
    });
  }

  private async processDelegation(
    ticketId: string,
    params: {
      canonicalUserId: string;
      originChannel: ChannelName;
      hint: string;
      urgency?: "normal" | "high";
      deliverFiles?: boolean;
    },
  ): Promise<void> {
    const decision = await this.deps.router.routeDelegation({
      canonicalUserId: params.canonicalUserId,
      hint: params.hint,
      urgency: params.urgency,
    });

    const latest = this.deps.repo.getTicket(ticketId);
    if (!latest || latest.status === "cancelled") {
      return;
    }

    await this.applyRouterDecision(
      ticketId,
      params.canonicalUserId,
      params.originChannel,
      decision,
      params.deliverFiles,
    );
  }

  private async applyRouterDecision(
    ticketId: string,
    canonicalUserId: string,
    originChannel: ChannelName,
    decision: RouterDecision,
    deliverFiles?: boolean,
  ): Promise<void> {
    const preCheck = this.deps.repo.getTicket(ticketId);
    if (!preCheck || preCheck.status === "cancelled") {
      return;
    }

    if (decision.decision === "schedule_op") {
      let applied = false;
      let invalidSchedule = false;
      if (decision.target_type === "script") {
        if (decision.action === "delete") {
          applied = this.deps.repo.deleteScript(decision.target_id);
        } else if (decision.action === "pause" || decision.action === "resume") {
          applied = this.deps.repo.updateScriptSchedule(decision.target_id, {
            enabled: decision.action === "resume",
          });
        } else if (decision.action === "reschedule") {
          const cron = decision.cron_expr?.trim();
          const tz = this.deps.getHatoConfig().owner.timezone;
          if (cron && nextCronTime(cron, Date.now(), tz) !== null) {
            applied = this.deps.repo.updateScriptSchedule(decision.target_id, { cronExpr: cron });
          } else {
            invalidSchedule = true;
          }
        }
      } else if (decision.target_type === "open_loop") {
        if (decision.action === "reschedule") {
          const tz = this.deps.getHatoConfig().owner.timezone;
          const nextDueAt = decision.cron_expr
            ? resolveNextDueAtFromExpr(decision.cron_expr, tz)
            : null;
          if (nextDueAt === null) {
            invalidSchedule = true;
          } else {
            applied = this.deps.repo.updateOpenLoop(decision.target_id, { status: "pending", dueAt: nextDueAt });
          }
        } else {
          const nextStatus =
            decision.action === "delete"
              ? "cancelled"
              : decision.action === "pause"
                ? "paused"
                : "pending";
          applied = this.deps.repo.updateOpenLoopStatus(decision.target_id, nextStatus);
        }
      }

      const summary = applied
        ? `已执行调度修改: ${decision.summary}`
        : invalidSchedule
          ? "无效或已过期的调度时间，原计划保持不变"
          : `未找到目标调度项 (${decision.target_id})，未作变更`;

      const updated = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["routing"],
        toStatus: applied ? "done" : "failed",
        patch: {
          briefTitle: decision.summary.slice(0, 48),
          progressNote: summary,
        },
      });
      if (!updated) {
        return;
      }

      await this.deps.bus.emit({
        type: "executed_event",
        canonicalUserId,
        channel: originChannel,
        summary,
        occurredAtMs: Date.now(),
      });
      return;
    }

    if (decision.decision === "needs_input") {
      const recentMsgs = this.deps.repo.listRecentMessages(canonicalUserId, 20);
      const fromMsgId = recentMsgs[0]?.id ?? null;
      const toMsgId = recentMsgs[recentMsgs.length - 1]?.id ?? null;
      const updated = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["routing"],
        toStatus: "needs_input",
        patch: {
          briefTitle: decision.brief_title,
          contextId: `ctx_${ticketId}`,
          ...(fromMsgId ? { contextFromMsgId: fromMsgId } : {}),
          ...(toMsgId ? { contextToMsgId: toMsgId } : {}),
          progressNote: "等待补充信息",
          resultJson: JSON.stringify({
            ticket_id: ticketId,
            status: "needs_input",
            narration_hint: decision.question,
            verbatim_blocks: [],
            artifacts: [],
            required_secrets: [],
            caveats: [],
            question: decision.question,
            ...(deliverFiles ? { deliver_files: true } : {}),
          }),
        },
      });
      if (!updated) {
        return;
      }
      await this.deps.bus.emit({
        type: "ticket_needs_input",
        canonicalUserId,
        originChannel,
        ticketId,
        briefTitle: decision.brief_title,
        question: decision.question,
      });
      return;
    }

    const cfg = this.deps.getHatoConfig();
    const contextId = `ctx_${ticketId}`;
    const mandate = buildMandateFromRouterDecision(cfg, ticketId, decision);
    if (deliverFiles) {
      mandate.deliver_files = true;
    }

    const dispatched = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["routing"],
      toStatus: "running",
      patch: {
        backend: decision.backend,
        briefTitle: decision.brief_title,
        contextId,
        contextFromMsgId: decision.context_range.from_msg_id,
        contextToMsgId: decision.context_range.to_msg_id,
        progressNote: `已派发给 ${decision.backend} 执行`,
        mandateJson: JSON.stringify(mandate),
        workspaceExpiresAt: Date.now() + cfg.worker.workspace_ttl_days * 24 * 60 * 60 * 1000,
      },
    });
    if (!dispatched) {
      return;
    }
    this.emitTicketLiveMeta(ticketId);

    logInfo("DISPATCH", `ticket=${ticketId} backend=${decision.backend} ctx=${contextId}`);

    const extLiveTraceId =
      decision.backend !== "builtin-pi" ? `live_worker_${ticketId}` : null;
    if (extLiveTraceId) {
      this.deps.liveTraceTracker?.start({
        id: extLiveTraceId,
        canonicalUserId,
        slot: "worker",
        provider: decision.backend,
        modelId: decision.backend,
        api: "worker-cli",
        userPreview: `[工单 ${ticketId}] ${decision.brief_title}`,
        startedAt: Date.now(),
        progressNote: `已派发给 ${decision.backend} 执行`,
      });
    }

    let result: WorkerResult;
    const workerStartPerf = performance.now();
    try {
      result = await this.deps.dispatcher.execute(
        {
          ticketId,
          canonicalUserId,
          backend: decision.backend,
          briefTitle: decision.brief_title,
          contextId,
          externalSessionId: null,
        },
        mandate,
        {
          onSessionId: (sid) => {
            this.deps.repo.updateTicketIfStatus(ticketId, ["running"], { externalSessionId: sid });
          },
          onProgress: (note) => {
            if (!this.deps.repo.updateTicketIfStatus(ticketId, ["running"], { progressNote: note })) {
              return;
            }
            this.emitTicketLiveMeta(ticketId);
            if (extLiveTraceId) {
              this.deps.liveTraceTracker?.update(extLiveTraceId, { progressNote: note });
            }
          },
        },
      );
    } catch (err) {
      result = {
        ticket_id: ticketId,
        status: "failed",
        narration_hint: `后台执行异常：${summarizeError(err)}`,
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [summarizeError(err)],
      };
    } finally {
      if (extLiveTraceId) {
        this.deps.liveTraceTracker?.finish(extLiveTraceId);
      }
    }

    this.recordWorkerTrace({
      ticketId,
      canonicalUserId,
      backend: decision.backend,
      briefTitle: decision.brief_title,
      mandate,
      contextRange: decision.context_range,
      result,
      latencyMs: Math.max(1, Math.round(performance.now() - workerStartPerf)),
    });

    await this.handleWorkerOutcome(ticketId, canonicalUserId, originChannel, decision.brief_title, result);
  }

  private async runTicketResume(
    ticket: Parameters<WorkerExecutionDispatcher["resume"]>[0],
    mandate: WorkerMandate,
    originChannel: ChannelName,
    userReply: string,
    approvedConfirm = false,
  ): Promise<void> {
    this.emitTicketLiveMeta(ticket.ticketId);
    const extLiveTraceId =
      ticket.backend !== "builtin-pi" ? `live_worker_${ticket.ticketId}` : null;
    if (extLiveTraceId) {
      this.deps.liveTraceTracker?.start({
        id: extLiveTraceId,
        canonicalUserId: ticket.canonicalUserId,
        slot: "worker",
        provider: ticket.backend,
        modelId: ticket.backend,
        api: "worker-cli",
        userPreview: `[工单 ${ticket.ticketId}] ${ticket.briefTitle}`,
        startedAt: Date.now(),
        progressNote: "正在续跑后台任务",
      });
    }

    let approvedConfirmKey: string | undefined;
    if (approvedConfirm) {
      const row = this.deps.repo.getTicket(ticket.ticketId);
      if (row?.resultJson) {
        try {
          const parsed = JSON.parse(row.resultJson) as { confirm_key?: unknown };
          if (typeof parsed.confirm_key === "string" && parsed.confirm_key.trim()) {
            approvedConfirmKey = parsed.confirm_key.trim();
          }
        } catch {
          // ignore malformed stored resultJson
        }
      }
    }

    let result: WorkerResult;
    const workerStartPerf = performance.now();
    try {
      result = await this.deps.dispatcher.resume(ticket, mandate, userReply, {
        ...(approvedConfirm
          ? {
              approvedConfirm: true,
              ...(approvedConfirmKey ? { approvedConfirmKey } : {}),
            }
          : {}),
        onSessionId: (sid) => {
          this.deps.repo.updateTicketIfStatus(ticket.ticketId, ["running"], {
            externalSessionId: sid,
          });
        },
        onProgress: (note) => {
          if (
            !this.deps.repo.updateTicketIfStatus(ticket.ticketId, ["running"], {
              progressNote: note,
            })
          ) {
            return;
          }
          this.emitTicketLiveMeta(ticket.ticketId);
          if (extLiveTraceId) {
            this.deps.liveTraceTracker?.update(extLiveTraceId, { progressNote: note });
          }
        },
      });
    } catch (err) {
      result = {
        ticket_id: ticket.ticketId,
        status: "failed",
        narration_hint: `工单续跑失败：${summarizeError(err)}`,
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [summarizeError(err)],
      };
    } finally {
      if (extLiveTraceId) {
        this.deps.liveTraceTracker?.finish(extLiveTraceId);
      }
    }

    this.recordWorkerTrace({
      ticketId: ticket.ticketId,
      canonicalUserId: ticket.canonicalUserId,
      backend: ticket.backend,
      briefTitle: ticket.briefTitle,
      mandate,
      userReply,
      result,
      latencyMs: Math.max(1, Math.round(performance.now() - workerStartPerf)),
    });

    await this.handleWorkerOutcome(
      ticket.ticketId,
      ticket.canonicalUserId,
      originChannel,
      ticket.briefTitle,
      result,
    );
  }

  private recordWorkerTrace(params: {
    ticketId: string;
    canonicalUserId: string;
    backend: string;
    briefTitle: string;
    mandate: WorkerMandate;
    contextRange?: { from_msg_id: string; to_msg_id: string };
    userReply?: string;
    result: WorkerResult;
    latencyMs: number;
  }): void {
    const outputParts = [params.result.narration_hint];
    for (const block of params.result.verbatim_blocks) {
      outputParts.push(`**${block.title}**\n${block.content}`);
    }
    if (params.result.artifacts.length > 0) {
      outputParts.push(
        `产物: ${params.result.artifacts.map((a) => `${a.filename} (${a.path})`).join(", ")}`,
      );
    }
    if (params.result.caveats.length > 0) {
      outputParts.push(`注意: ${params.result.caveats.join("；")}`);
    }
    const outputText = outputParts.filter(Boolean).join("\n\n").trim();

    const workerTrace = params.result.trace;
    const steps =
      workerTrace && workerTrace.steps.length > 0
        ? workerTrace.steps
        : [
            {
              step: 1,
              kind: "assistant" as const,
              text: outputText || `status=${params.result.status}`,
              stopReason: params.result.status === "failed" ? "error" : "stop",
              toolCalls: [],
            },
          ];

    const workerMetrics = workerTrace
      ? computeTurnMetrics({
          inputTokens: workerTrace.inputTokens,
          outputTokens: workerTrace.outputTokens,
          cacheReadTokens: workerTrace.cacheReadTokens,
          cacheWriteTokens: workerTrace.cacheWriteTokens,
          latencyMs: params.latencyMs,
        })
      : null;

    this.deps.repo.insertTurnTrace({
      canonicalUserId: params.canonicalUserId,
      slot: "worker",
      provider: workerTrace?.provider ?? params.backend,
      modelId: workerTrace?.modelId ?? params.backend,
      api: workerTrace?.api ?? "worker-cli",
      inputTokens: workerTrace?.inputTokens ?? 0,
      outputTokens: workerTrace?.outputTokens ?? 0,
      cacheReadTokens: workerTrace?.cacheReadTokens ?? 0,
      cacheWriteTokens: workerTrace?.cacheWriteTokens ?? 0,
      cacheHitRate: workerMetrics?.cacheHitRate ?? 0,
      ttftMs: null,
      tps: null,
      userPreview: `[工单 ${params.ticketId}] ${params.briefTitle}`,
      recalledIds: [],
      timeCardText: [
        `ticket_id: ${params.ticketId}`,
        `backend: ${params.backend}`,
        `status: ${params.result.status}`,
        `workspace_mode: ${params.mandate.workspace_mode}`,
        `workspace_dir: ${params.mandate.workspace_dir}`,
        params.contextRange
          ? `context_range: ${params.contextRange.from_msg_id} .. ${params.contextRange.to_msg_id}`
          : "",
        params.userReply ? `user_reply: ${params.userReply}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      toolCalls: workerTrace?.toolCalls ?? [],
      steps,
      latencyMs: params.latencyMs,
    });
  }

  private async handleWorkerOutcome(
    ticketId: string,
    canonicalUserId: string,
    originChannel: ChannelName,
    briefTitle: string,
    result: WorkerResult,
  ): Promise<void> {
    const { trace: _trace, ...persistedResult } = result;
    const confirmToken =
      result.status === "awaiting_confirm" ? randomBytes(4).toString("hex") : undefined;
    const resultPayload = confirmToken
      ? { ...persistedResult, confirm_token: confirmToken }
      : persistedResult;
    const updated = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["running"],
      toStatus: result.status,
      patch: {
        progressNote: result.narration_hint.slice(0, 120),
        resultJson: JSON.stringify(resultPayload),
      },
    });
    if (!updated) {
      this.emitTicketLiveMeta(ticketId);
      return;
    }
    this.emitTicketLiveMeta(ticketId);

    if (result.status === "needs_input") {
      await this.deps.bus.emit({
        type: "ticket_needs_input",
        canonicalUserId,
        originChannel,
        ticketId,
        briefTitle,
        question: result.question || result.narration_hint,
      });
      return;
    }

    if (result.status === "awaiting_confirm") {
      await this.deps.bus.emit({
        type: "ticket_confirm_required",
        canonicalUserId,
        originChannel,
        ticketId,
        briefTitle,
        promptText: result.confirm_action || result.narration_hint,
      });
      return;
    }

    await this.deps.bus.emit({
      type: "ticket_result",
      canonicalUserId,
      originChannel,
      briefTitle,
      result,
    });
  }
}

function parseDeliverFilesFromResultJson(resultJson: string | null | undefined): boolean {
  if (!resultJson) return false;
  try {
    const parsed = JSON.parse(resultJson) as { deliver_files?: unknown };
    return parsed.deliver_files === true;
  } catch {
    return false;
  }
}

function buildDefaultMandate(cfg: HatoConfig, ticketId: string): WorkerMandate {
  const extCfg = resolveWorkerExternalCliConfig(cfg);
  return {
    workspace_mode: "isolated",
    workspace_dir: resolve(cfg.paths.workspaces_dir, ticketId),
    is_host_repo: false,
    network: "egress",
    timeout_ms: extCfg.timeoutMs,
    skills: [],
    allowed_mcp_servers: [],
    confirm_before: [],
  };
}

function buildMandateFromRouterDecision(
  cfg: HatoConfig,
  ticketId: string,
  decision: Extract<RouterDecision, { decision: "ticket" }>,
): WorkerMandate {
  const extCfg = resolveWorkerExternalCliConfig(cfg);
  const executionMode = resolveWorkerExecutionMode(cfg);

  if (executionMode === "vm_unrestricted") {
    const vmWorkdir = resolveWorkerVmWorkdir(cfg);
    return {
      workspace_mode: "host_repo",
      workspace_dir: vmWorkdir,
      is_host_repo: false,
      network: "egress",
      timeout_ms: extCfg.timeoutMs,
      skills: decision.skills ?? [],
      allowed_mcp_servers: decision.allowed_mcp_servers ?? [],
      confirm_before: decision.confirm_before ?? [],
      execution_mode: "vm_unrestricted",
    };
  }

  let workspaceDir = resolve(cfg.paths.workspaces_dir, ticketId);
  let isHostRepo = false;

  if (decision.workspace_mode === "host_repo" && decision.repo_path?.trim()) {
    const candidate = resolve(decision.repo_path.trim());
    if (existsSync(candidate)) {
      let realCandidate = candidate;
      try {
        realCandidate = realpathSync(candidate);
      } catch {
        realCandidate = candidate;
      }
      const allowed = extCfg.allowedRepos.some((rawRoot) => {
        const root = resolve(rawRoot);
        let realRoot = root;
        try {
          if (existsSync(root)) realRoot = realpathSync(root);
        } catch {
          realRoot = root;
        }
        return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
      });
      if (allowed) {
        workspaceDir = realCandidate;
        isHostRepo = true;
      }
    }
  }

  return {
    workspace_mode: isHostRepo ? "host_repo" : "isolated",
    workspace_dir: workspaceDir,
    is_host_repo: isHostRepo,
    network: decision.network ?? "egress",
    timeout_ms: extCfg.timeoutMs,
    skills: decision.skills ?? [],
    allowed_mcp_servers: decision.allowed_mcp_servers ?? [],
    confirm_before: decision.confirm_before ?? [],
  };
}

function resolveNextDueAtFromExpr(expr: string, timeZone: string, nowMs = Date.now()): number | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;

  if (isValidCronExpression(trimmed)) {
    return nextCronTime(trimmed, nowMs, timeZone);
  }

  // Date.parse normalizes impossible dates, e.g. February 30. Reject them before
  // timezone conversion so a mistyped date can never silently move a reminder.
  const parts = /^(\d{4})-(\d{2})-(\d{2})(?:$|[ T])/.exec(trimmed);
  if (!parts) return null;
  const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
  if (date.toISOString().slice(0, 10) !== trimmed.slice(0, 10)) return null;
  const parsed = parseLocalDateTimeToEpochMs(trimmed, timeZone);
  return parsed !== null && parsed > nowMs ? parsed : null;
}
