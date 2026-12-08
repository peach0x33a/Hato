import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, gte, lte, type SQL } from "drizzle-orm";
import { computeTurnMetrics, type TraceStepRecord } from "../../stats/metrics.js";
import type { HatoDb } from "../client.js";
import { configAuditLogs, rawMessages, turnTraces } from "../schema.js";
import type { MessageRepo } from "./message-repo.js";
import type { TicketRepo } from "./ticket-repo.js";
import type { ConfigAuditLogRecord, TurnTraceInsertedEvent } from "./types.js";

/**
 * Manages LLM turn traces, real-time trace listeners, overview stats, and self-config audit logs.
 */
export class TraceRepo {
  private readonly turnTraceListeners = new Set<(info: TurnTraceInsertedEvent) => void>();

  constructor(
    private readonly db: HatoDb,
    private readonly messages: MessageRepo,
    private readonly tickets: TicketRepo,
  ) {}

  subscribeTurnTrace(listener: (info: TurnTraceInsertedEvent) => void): () => void {
    this.turnTraceListeners.add(listener);
    return () => {
      this.turnTraceListeners.delete(listener);
    };
  }

  insertTurnTrace(trace: {
    canonicalUserId: string;
    slot: string;
    provider: string;
    modelId: string;
    api: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheHitRate?: number;
    ttftMs?: number | null;
    tps?: number | null;
    userPreview?: string | null;
    recalledIds: string[];
    timeCardText: string;
    toolCalls: string[];
    steps?: TraceStepRecord[];
    latencyMs: number;
  }): string {
    const id = `tr_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const computed = computeTurnMetrics({
      inputTokens: trace.inputTokens,
      outputTokens: trace.outputTokens,
      cacheReadTokens: trace.cacheReadTokens,
      cacheWriteTokens: trace.cacheWriteTokens,
      latencyMs: trace.latencyMs,
      ttftMs: trace.ttftMs,
    });
    const cacheHitRate = trace.cacheHitRate ?? computed.cacheHitRate;

    const createdAt = Date.now();
    this.db
      .insert(turnTraces)
      .values({
        id,
        canonicalUserId: trace.canonicalUserId,
        slot: trace.slot,
        provider: trace.provider,
        modelId: trace.modelId,
        api: trace.api,
        inputTokens: trace.inputTokens,
        outputTokens: trace.outputTokens,
        cacheReadTokens: trace.cacheReadTokens,
        cacheWriteTokens: trace.cacheWriteTokens,
        cacheHitRate,
        ttftMs: trace.ttftMs ?? null,
        tps: trace.tps ?? null,
        userPreview: trace.userPreview ?? null,
        recalledIdsJson: JSON.stringify(trace.recalledIds),
        timeCardText: trace.timeCardText,
        toolCallsJson: JSON.stringify(trace.toolCalls),
        stepsJson: JSON.stringify(trace.steps ?? []),
        latencyMs: trace.latencyMs,
        createdAt,
      })
      .run();

    const insertedEvent: TurnTraceInsertedEvent = {
      id,
      canonicalUserId: trace.canonicalUserId,
      slot: trace.slot,
      createdAt,
    };
    for (const listener of [...this.turnTraceListeners]) {
      try {
        listener(insertedEvent);
      } catch {
        // Ignore broken trace subscribers so DB persistence never fails.
      }
    }
    return id;
  }

  getLatestTurnTrace(canonicalUserId: string) {
    return (
      this.db
        .select()
        .from(turnTraces)
        .where(eq(turnTraces.canonicalUserId, canonicalUserId))
        .orderBy(desc(turnTraces.createdAt))
        .limit(1)
        .get() ?? null
    );
  }

  listTurnTraces(filter?: {
    canonicalUserId?: string;
    slot?: string;
    provider?: string;
    modelId?: string;
    sinceMs?: number;
    afterMs?: number;
    untilMs?: number;
    limit?: number;
  }) {
    const conditions: SQL[] = [];
    if (filter?.canonicalUserId) {
      conditions.push(eq(turnTraces.canonicalUserId, filter.canonicalUserId));
    }
    if (filter?.slot) {
      conditions.push(eq(turnTraces.slot, filter.slot));
    }
    if (filter?.provider) {
      conditions.push(eq(turnTraces.provider, filter.provider));
    }
    if (filter?.modelId) {
      conditions.push(eq(turnTraces.modelId, filter.modelId));
    }
    if (typeof filter?.sinceMs === "number") {
      conditions.push(gte(turnTraces.createdAt, filter.sinceMs));
    }
    if (typeof filter?.afterMs === "number") {
      conditions.push(gt(turnTraces.createdAt, filter.afterMs));
    }
    if (typeof filter?.untilMs === "number") {
      conditions.push(lte(turnTraces.createdAt, filter.untilMs));
    }

    const base = this.db.select().from(turnTraces);
    const filtered = conditions.length > 0 ? base.where(and(...conditions)) : base;
    const ordered = filtered.orderBy(desc(turnTraces.createdAt));

    if (typeof filter?.limit === "number" && filter.limit > 0) {
      return ordered.limit(filter.limit).all();
    }
    return ordered.all();
  }

  getOverviewStats(canonicalUserId: string): {
    messages: {
      total: number;
      inbound: number;
      outbound: number;
      last24h: number;
      hotCount: number;
      byChannel: { tg: number; qq: number; web: number };
    };
    tickets: {
      total: number;
      active: number;
      done: number;
      failed: number;
    };
    turns: {
      total: number;
      last24h: number;
      avgLatencyMs: number | null;
      avgCacheHitRate: number | null;
    };
  } {
    const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
    const msgRows = this.db
      .select({
        role: rawMessages.role,
        channel: rawMessages.channel,
        createdAt: rawMessages.createdAt,
      })
      .from(rawMessages)
      .where(eq(rawMessages.canonicalUserId, canonicalUserId))
      .all();

    let inbound = 0;
    let outbound = 0;
    let last24hMsgs = 0;
    const byChannel = { tg: 0, qq: 0, web: 0 };
    for (const r of msgRows) {
      if (r.role === "user") inbound++;
      else if (r.role === "assistant") outbound++;
      if (r.createdAt >= cutoff24h) last24hMsgs++;
      if (r.channel === "tg") byChannel.tg++;
      else if (r.channel === "qq") byChannel.qq++;
      else if (r.channel === "web") byChannel.web++;
    }

    const wm = this.messages.getWorkingMemory(canonicalUserId);
    const hotCount = this.messages.getHotMessages(
      canonicalUserId,
      wm.compactedUntilTs,
      wm.compactedUntilMsgId,
    ).length;

    const ticketRows = this.tickets.listTickets(canonicalUserId, 500);
    let activeTickets = 0;
    let doneTickets = 0;
    let failedTickets = 0;
    for (const t of ticketRows) {
      if (t.status === "done") doneTickets++;
      else if (t.status === "failed" || t.status === "cancelled") failedTickets++;
      else activeTickets++;
    }

    const traceRows = this.listTurnTraces({ canonicalUserId, limit: 500 });
    let last24hTurns = 0;
    let latencySum = 0;
    let cacheSum = 0;
    for (const tr of traceRows) {
      if (tr.createdAt >= cutoff24h) last24hTurns++;
      latencySum += tr.latencyMs;
      cacheSum += tr.cacheHitRate;
    }

    return {
      messages: {
        total: msgRows.length,
        inbound,
        outbound,
        last24h: last24hMsgs,
        hotCount,
        byChannel,
      },
      tickets: {
        total: ticketRows.length,
        active: activeTickets,
        done: doneTickets,
        failed: failedTickets,
      },
      turns: {
        total: traceRows.length,
        last24h: last24hTurns,
        avgLatencyMs: traceRows.length > 0 ? Math.round(latencySum / traceRows.length) : null,
        avgCacheHitRate:
          traceRows.length > 0
            ? Math.round((cacheSum / traceRows.length) * 10) / 10
            : null,
      },
    };
  }

  insertConfigAuditLog(params: {
    canonicalUserId: string;
    actor: string;
    channel: string;
    ticketId?: string | null;
    tier: 0 | 1 | 2;
    action: string;
    summary: string;
    diffJson: string;
    backupPath?: string | null;
    status: "applied" | "rejected" | "failed";
    createdAt?: number;
  }): ConfigAuditLogRecord {
    const record: ConfigAuditLogRecord = {
      id: `cfg_${randomBytes(4).toString("hex")}`,
      canonicalUserId: params.canonicalUserId,
      actor: params.actor,
      channel: params.channel,
      ticketId: params.ticketId ?? null,
      tier: params.tier,
      action: params.action,
      summary: params.summary,
      diffJson: params.diffJson,
      backupPath: params.backupPath ?? null,
      status: params.status,
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(configAuditLogs).values(record).run();
    return record;
  }

  listConfigAuditLogs(canonicalUserId: string, limit = 50): ConfigAuditLogRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    return this.db
      .select()
      .from(configAuditLogs)
      .where(eq(configAuditLogs.canonicalUserId, canonicalUserId))
      .orderBy(desc(configAuditLogs.createdAt))
      .limit(safeLimit)
      .all();
  }
}
