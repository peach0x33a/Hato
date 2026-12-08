import type { SQLQueryBindings } from "bun:sqlite";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { HatoDb } from "./client.js";
import { computeTurnMetrics, type TraceStepRecord } from "../stats/metrics.js";
import {
  chatSessions,
  configAuditLogs,
  jobRuns,
  memorySyncRecords,
  openLoops,
  owners,
  rawMessages,
  relationshipFacts,
  runtimeSettings,
  scheduleOverrides,
  scriptRegistry,
  tickets,
  turnTraces,
  workingMemoryBlocks,
} from "./schema.js";
import type {
  ChannelName,
  HomeChannelPlatform,
  InboundAttachment,
  ProactiveChannelOption,
} from "../gateway/types.js";

export interface ChatSessionRecord {
  id: string;
  canonicalUserId: string;
  title: string;
  summaryText: string;
  startedAt: number;
  endedAt: number;
  messageCount: number;
  traceCount: number;
  createdAt: number;
}

export interface ConfigAuditLogRecord {
  id: string;
  canonicalUserId: string;
  actor: string;
  channel: string;
  ticketId: string | null;
  tier: number;
  action: string;
  summary: string;
  diffJson: string;
  backupPath: string | null;
  status: string;
  createdAt: number;
}

export interface RawMessageRecord {
  id: string;
  canonicalUserId: string;
  channel: ChannelName;
  platformMsgId: string | null;
  replyToId: string | null;
  role: "user" | "assistant" | "executed_event";
  content: string;
  attachments: InboundAttachment[];
  createdAt: number;
}

export interface WorkingMemoryState {
  canonicalUserId: string;
  summaryText: string;
  compactedUntilMsgId: string | null;
  compactedUntilTs: number;
  draftSummary: string | null;
  draftUntilMsgId: string | null;
  draftUntilTs: number | null;
  retainedUntilMsgId: string | null;
}

export type MemorySyncBank = "persona" | "tech" | "notebook";
export type MemorySyncStatus = "synced" | "degraded" | "denied" | "error" | "erased";

export interface MemorySyncRecordView {
  id: string;
  canonicalUserId: string;
  provider: string;
  bank: MemorySyncBank;
  vaultId: string | null;
  sourceMsgIds: string[];
  content: string;
  externalMemoryId: string | null;
  status: MemorySyncStatus;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemorySyncStats {
  total: number;
  synced: number;
  degraded: number;
  denied: number;
  error: number;
  erased: number;
  pendingRawMessages: number;
}

export interface TurnTraceInsertedEvent {
  id: string;
  canonicalUserId: string;
  slot: string;
  createdAt: number;
}

export const ACTIVE_TICKET_STATUSES = [
  "routing",
  "pending",
  "running",
  "needs_input",
  "awaiting_confirm",
] as const;

export type ActiveTicketsCursor = { updatedAt: number; id: string } | number;

export interface MemoryRemoteRef {
  endpointKey: string | null;
  vaultId: string | null;
  externalMemoryId: string;
}

interface StoredMemoryRecordProvenance {
  endpointKey?: string;
  remoteRefs?: Array<{
    endpointKey?: string | null;
    vaultId?: string | null;
    externalMemoryId?: string;
  }>;
}

// SQLite lower() folds ASCII only. Keep non-ASCII candidates for JavaScript's
// Unicode folding whenever the needle can be affected by case conversion.
function needsUnicodeFold(needle: string): boolean {
  return /[\p{Cased_Letter}\u0307]/u.test(needle);
}

function archiveSearchFilter(needle: string, ...columns: SQLWrapper[]): SQL | undefined {
  if (!needle) return undefined;
  return or(...columns.map((column) => {
    const contains = sql`instr(lower(${column}), ${needle}) > 0`;
    if (!needsUnicodeFold(needle)) return contains;
    return or(contains, sql`${column} GLOB ('*[' || char(128) || '-' || char(1114111) || ']*')`);
  }));
}

function limitedArchiveMatches<T>(
  db: HatoDb,
  query: { toSQL(): { sql: string; params: unknown[] }; limit(n: number): { all(): T[] } },
  needle: string,
  limit: number,
  matches: (row: T) => boolean,
): T[] {
  if (!needsUnicodeFold(needle)) return query.limit(limit).all();
  const compiled = query.toSQL();
  const statement = db.$client.prepare<T, SQLQueryBindings[]>(compiled.sql);
  try {
    const hits: T[] = [];
    for (const row of statement.iterate(...compiled.params as SQLQueryBindings[])) {
      if (matches(row)) hits.push(row);
      if (hits.length === limit) break;
    }
    return hits;
  } finally {
    statement.finalize();
  }
}

export class HatoRepository {
  private readonly turnTraceListeners = new Set<(info: TurnTraceInsertedEvent) => void>();

  constructor(private readonly db: HatoDb) {}

  subscribeTurnTrace(listener: (info: TurnTraceInsertedEvent) => void): () => void {
    this.turnTraceListeners.add(listener);
    return () => {
      this.turnTraceListeners.delete(listener);
    };
  }

  ensureOwner(params: {
    canonicalUserId: string;
    tgUserId?: string | null;
    qqOpenId?: string | null;
    timezone: string;
    proactiveChannel: string;
  }): void {
    const now = Date.now();
    this.db
      .insert(owners)
      .values({
        canonicalUserId: params.canonicalUserId,
        tgUserId: params.tgUserId ?? null,
        qqOpenId: params.qqOpenId ?? null,
        timezone: params.timezone,
        proactiveChannel: params.proactiveChannel,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: owners.canonicalUserId,
        set: {
          tgUserId: params.tgUserId ?? null,
          qqOpenId: params.qqOpenId ?? null,
          timezone: params.timezone,
          proactiveChannel: params.proactiveChannel,
          updatedAt: now,
        },
      })
      .run();
  }

  appendRawMessage(params: {
    id?: string;
    canonicalUserId: string;
    channel: ChannelName;
    platformMsgId?: string | null;
    replyToId?: string | null;
    role: "user" | "assistant" | "executed_event";
    content: string;
    attachments?: InboundAttachment[];
    createdAt?: number;
  }): RawMessageRecord {
    const id = params.id ?? `msg_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const createdAt = params.createdAt ?? Date.now();
    const attachments = params.attachments ?? [];

    this.db
      .insert(rawMessages)
      .values({
        id,
        canonicalUserId: params.canonicalUserId,
        channel: params.channel,
        platformMsgId: params.platformMsgId ?? null,
        replyToId: params.replyToId ?? null,
        role: params.role,
        content: params.content,
        attachmentsJson: JSON.stringify(attachments),
        createdAt,
      })
      .run();

    return {
      id,
      canonicalUserId: params.canonicalUserId,
      channel: params.channel,
      platformMsgId: params.platformMsgId ?? null,
      replyToId: params.replyToId ?? null,
      role: params.role,
      content: params.content,
      attachments,
      createdAt,
    };
  }

  updateRawMessage(id: string, patch: { content: string; createdAt?: number }): void {
    this.db
      .update(rawMessages)
      .set({
        content: patch.content,
        ...(patch.createdAt !== undefined ? { createdAt: patch.createdAt } : {}),
      })
      .where(eq(rawMessages.id, id))
      .run();
  }

  findMessageByPlatformId(channel: ChannelName, platformMsgId: string): RawMessageRecord | null {
    const exact = this.db
      .select()
      .from(rawMessages)
      .where(and(eq(rawMessages.channel, channel), eq(rawMessages.platformMsgId, platformMsgId)))
      .limit(1)
      .get();

    if (exact) return toRawMessageRecord(exact);

    const multi = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.channel, channel),
          sql`instr(',' || ${rawMessages.platformMsgId} || ',', ',' || ${platformMsgId} || ',') > 0`,
        ),
      )
      .limit(1)
      .get();

    return multi ? toRawMessageRecord(multi) : null;
  }

  updateLatestAssistantPlatformMsgId(
    canonicalUserId: string,
    channel: ChannelName,
    platformMsgIds: readonly string[],
  ): void {
    const cleaned = platformMsgIds.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length === 0) return;

    const latest = this.db
      .select({ id: rawMessages.id })
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          eq(rawMessages.channel, channel),
          eq(rawMessages.role, "assistant"),
        ),
      )
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();

    if (!latest) return;
    this.db
      .update(rawMessages)
      .set({ platformMsgId: cleaned.join(",") })
      .where(eq(rawMessages.id, latest.id))
      .run();
  }

  /**
   * Update a specific raw_messages row with its actual delivered channel and platform message IDs.
   * Preserves existing mapping untouched when no valid platformMsgIds are provided.
   */
  updateMessageDeliveryMapping(
    messageId: string,
    channel: ChannelName,
    platformMsgIds: readonly string[],
  ): void {
    const cleaned = platformMsgIds.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length === 0) return;

    this.db
      .update(rawMessages)
      .set({
        channel,
        platformMsgId: cleaned.join(","),
      })
      .where(eq(rawMessages.id, messageId))
      .run();
  }

  getWorkingMemory(canonicalUserId: string): WorkingMemoryState {
    const row = this.db
      .select()
      .from(workingMemoryBlocks)
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .get();

    if (row) {
      return {
        canonicalUserId: row.canonicalUserId,
        summaryText: row.summaryText,
        compactedUntilMsgId: row.compactedUntilMsgId,
        compactedUntilTs: row.compactedUntilTs,
        draftSummary: row.draftSummary,
        draftUntilMsgId: row.draftUntilMsgId,
        draftUntilTs: row.draftUntilTs,
        retainedUntilMsgId: row.retainedUntilMsgId,
      };
    }

    const now = Date.now();
    this.db
      .insert(workingMemoryBlocks)
      .values({
        canonicalUserId,
        summaryText: "",
        compactedUntilMsgId: null,
        compactedUntilTs: 0,
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        retainedUntilMsgId: null,
        updatedAt: now,
      })
      .run();

    return {
      canonicalUserId,
      summaryText: "",
      compactedUntilMsgId: null,
      compactedUntilTs: 0,
      draftSummary: null,
      draftUntilMsgId: null,
      draftUntilTs: null,
      retainedUntilMsgId: null,
    };
  }

  /**
   * List all canonical user IDs that currently have a working memory block.
   */
  listWorkingMemoryUserIds(): string[] {
    const rows = this.db
      .select({ canonicalUserId: workingMemoryBlocks.canonicalUserId })
      .from(workingMemoryBlocks)
      .all();
    return rows.map((r) => r.canonicalUserId);
  }

  /**
   * Fetch all messages after the compaction watermark in chronological order.
   * Uses composite cursor (createdAt, id) when `compactedUntilMsgId` is present
   * (normal compaction), and strict `createdAt > compactedUntilTs` when null
   * (initial state or `/new` reset boundary).
   */
  getHotMessages(
    canonicalUserId: string,
    compactedUntilTs: number,
    compactedUntilMsgId?: string | null,
  ): RawMessageRecord[] {
    const resetAt = this.getSessionResetAt(canonicalUserId);
    const isResetBoundary =
      !compactedUntilMsgId || (resetAt !== null && compactedUntilTs <= resetAt);
    const cursorFilter = isResetBoundary
      ? gt(rawMessages.createdAt, compactedUntilTs)
      : or(
          gt(rawMessages.createdAt, compactedUntilTs),
          and(
            eq(rawMessages.createdAt, compactedUntilTs),
            gt(rawMessages.id, compactedUntilMsgId),
          ),
        )!;

    const rows = this.db
      .select()
      .from(rawMessages)
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), cursorFilter))
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .all();

    return rows.map(toRawMessageRecord);
  }

  getRawMessageById(canonicalUserId: string, msgId: string): RawMessageRecord | null {
    const row = this.db
      .select()
      .from(rawMessages)
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), eq(rawMessages.id, msgId)))
      .get();
    return row ? toRawMessageRecord(row) : null;
  }

  getLastUserMessage(canonicalUserId: string): RawMessageRecord | null {
    const resetMeta = this.getRuntimeSetting<{ resetAt?: number }>(
      `session_reset_at:${canonicalUserId}`,
    );
    const conditions: SQL[] = [
      eq(rawMessages.canonicalUserId, canonicalUserId),
      eq(rawMessages.role, "user"),
    ];
    if (typeof resetMeta?.resetAt === "number") {
      conditions.push(gt(rawMessages.createdAt, resetMeta.resetAt));
    }

    const row = this.db
      .select()
      .from(rawMessages)
      .where(and(...conditions))
      .orderBy(desc(rawMessages.createdAt))
      .limit(1)
      .get();
    return row ? toRawMessageRecord(row) : null;
  }

  getLastAnyMessage(canonicalUserId: string): RawMessageRecord | null {
    const row = this.db
      .select()
      .from(rawMessages)
      .where(eq(rawMessages.canonicalUserId, canonicalUserId))
      .orderBy(desc(rawMessages.createdAt))
      .limit(1)
      .get();
    return row ? toRawMessageRecord(row) : null;
  }

  getMessageById(id: string): RawMessageRecord | null {
    const row = this.db.select().from(rawMessages).where(eq(rawMessages.id, id)).get();
    return row ? toRawMessageRecord(row) : null;
  }

  listRecentMessages(canonicalUserId: string, limit = 15): RawMessageRecord[] {
    const rows = this.db
      .select()
      .from(rawMessages)
      .where(eq(rawMessages.canonicalUserId, canonicalUserId))
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(limit)
      .all();
    return rows.reverse().map(toRawMessageRecord);
  }

  getMessagesInIdRange(
    canonicalUserId: string,
    fromMsgId: string,
    toMsgId: string,
    maxCount = 80,
  ): RawMessageRecord[] {
    const fromMsg = this.getMessageById(fromMsgId);
    const toMsg = this.getMessageById(toMsgId);
    if (!fromMsg || !toMsg) {
      return [];
    }
    const startTs = Math.min(fromMsg.createdAt, toMsg.createdAt);
    const endTs = Math.max(fromMsg.createdAt, toMsg.createdAt);
    const rows = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          gte(rawMessages.createdAt, startTs),
          lte(rawMessages.createdAt, endTs),
        ),
      )
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .limit(maxCount)
      .all();
    return rows.map(toRawMessageRecord);
  }

  getMessagesBeforeId(
    canonicalUserId: string,
    beforeMsgId: string,
    limit: number,
    minCreatedAt?: number,
  ): RawMessageRecord[] {
    const anchor = this.getMessageById(beforeMsgId);
    if (!anchor) return [];
    const conditions: SQL[] = [
      eq(rawMessages.canonicalUserId, canonicalUserId),
      lt(rawMessages.createdAt, anchor.createdAt),
    ];
    if (minCreatedAt !== undefined) {
      conditions.push(gte(rawMessages.createdAt, minCreatedAt));
    }
    const rows = this.db
      .select()
      .from(rawMessages)
      .where(and(...conditions))
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(limit)
      .all();
    return rows.reverse().map(toRawMessageRecord);
  }

  saveDraftCompaction(params: {
    canonicalUserId: string;
    draftSummary: string;
    draftUntilMsgId: string;
    draftUntilTs: number;
  }): void {
    this.getWorkingMemory(params.canonicalUserId);
    this.db
      .update(workingMemoryBlocks)
      .set({
        draftSummary: params.draftSummary,
        draftUntilMsgId: params.draftUntilMsgId,
        draftUntilTs: params.draftUntilTs,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, params.canonicalUserId))
      .run();
  }

  invalidateDraftCompaction(canonicalUserId: string): void {
    this.db
      .update(workingMemoryBlocks)
      .set({
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .run();
  }

  commitCompaction(params: {
    canonicalUserId: string;
    summaryText: string;
    compactedUntilMsgId: string;
    compactedUntilTs: number;
  }): void {
    this.getWorkingMemory(params.canonicalUserId);
    this.db
      .update(workingMemoryBlocks)
      .set({
        summaryText: params.summaryText,
        compactedUntilMsgId: params.compactedUntilMsgId,
        compactedUntilTs: params.compactedUntilTs,
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, params.canonicalUserId))
      .run();
  }

  getSessionResetAt(canonicalUserId: string): number | null {
    const resetMeta = this.getRuntimeSetting<{ resetAt?: number }>(
      `session_reset_at:${canonicalUserId}`,
    );
    return typeof resetMeta?.resetAt === "number" ? resetMeta.resetAt : null;
  }

  /**
   * Clear current working context (/new): archives the finished segment as a read-only
   * session for history lookup, clears rolling summary and drafts, and advances
   * compactedUntilTs past existing messages while preserving audit history.
   */
  resetWorkingContext(
    canonicalUserId: string,
    resetAtMs = Date.now(),
  ): { clearedHotMessages: number; hadSummary: boolean; archivedSessionId: string | null } {
    const state = this.getWorkingMemory(canonicalUserId);
    const hot = this.getHotMessages(
      canonicalUserId,
      state.compactedUntilTs,
      state.compactedUntilMsgId,
    );
    const prevResetAt = this.getSessionResetAt(canonicalUserId) ?? 0;
    const lastAny = this.getLastAnyMessage(canonicalUserId);
    const lastTrace = this.getLatestTurnTrace(canonicalUserId);
    const cutoffTs = Math.max(
      resetAtMs,
      lastAny?.createdAt ?? 0,
      lastTrace?.createdAt ?? 0,
      state.compactedUntilTs,
    );

    const sessionMsgs = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          gt(rawMessages.createdAt, prevResetAt),
          lte(rawMessages.createdAt, cutoffTs),
        ),
      )
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .all();

    const sessionTraces = this.db
      .select()
      .from(turnTraces)
      .where(
        and(
          eq(turnTraces.canonicalUserId, canonicalUserId),
          gt(turnTraces.createdAt, prevResetAt),
          lte(turnTraces.createdAt, cutoffTs),
        ),
      )
      .orderBy(asc(turnTraces.createdAt))
      .all();

    let archivedSessionId: string | null = null;
    if (sessionMsgs.length > 0 || sessionTraces.length > 0 || state.summaryText.trim().length > 0) {
      const firstUserMsg = sessionMsgs.find((m) => m.role === "user" && m.content.trim());
      const rawTitle =
        firstUserMsg?.content ??
        sessionTraces.find((t) => t.userPreview)?.userPreview ??
        state.summaryText ??
        "历史会话";
      const normalizedTitle = rawTitle.replace(/\s+/g, " ").trim().slice(0, 36) || "历史会话";
      const minMsgTs = sessionMsgs[0]?.createdAt ?? Infinity;
      const minTraceTs = sessionTraces[0]?.createdAt ?? Infinity;
      const startedAt = Number.isFinite(Math.min(minMsgTs, minTraceTs))
        ? Math.min(minMsgTs, minTraceTs)
        : cutoffTs;

      archivedSessionId = `sess_${cutoffTs}_${randomUUID().slice(0, 6)}`;
      this.db
        .insert(chatSessions)
        .values({
          id: archivedSessionId,
          canonicalUserId,
          title: normalizedTitle,
          summaryText: state.summaryText.trim(),
          startedAt,
          endedAt: cutoffTs,
          messageCount: sessionMsgs.length,
          traceCount: sessionTraces.length,
          createdAt: Date.now(),
        })
        .run();
    }

    this.db
      .update(workingMemoryBlocks)
      .set({
        summaryText: "",
        compactedUntilMsgId: null,
        compactedUntilTs: cutoffTs,
        draftSummary: null,
        draftUntilMsgId: null,
        draftUntilTs: null,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .run();

    this.setRuntimeSetting(`session_reset_at:${canonicalUserId}`, { resetAt: cutoffTs });

    return {
      clearedHotMessages: hot.length,
      hadSummary: state.summaryText.trim().length > 0,
      archivedSessionId,
    };
  }

  listChatSessions(canonicalUserId: string, limit = 40): ChatSessionRecord[] {
    return this.db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.canonicalUserId, canonicalUserId))
      .orderBy(desc(chatSessions.endedAt), desc(chatSessions.createdAt))
      .limit(limit)
      .all();
  }

  getChatSession(sessionId: string): ChatSessionRecord | null {
    return (
      this.db.select().from(chatSessions).where(eq(chatSessions.id, sessionId)).get() ?? null
    );
  }

  getSessionMessages(
    canonicalUserId: string,
    sessionId: string,
  ): { session: ChatSessionRecord; messages: RawMessageRecord[] } | null {
    const session = this.getChatSession(sessionId);
    if (!session || session.canonicalUserId !== canonicalUserId) return null;

    const rows = this.db
      .select()
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          gte(rawMessages.createdAt, session.startedAt),
          lte(rawMessages.createdAt, session.endedAt),
        ),
      )
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .all();

    return {
      session,
      messages: rows.map(toRawMessageRecord),
    };
  }

  searchPastSessions(
    canonicalUserId: string,
    opts?: { query?: string; sessionId?: string; limit?: number },
  ): {
    sessions: ChatSessionRecord[];
    matches: Array<{
      sessionId: string;
      sessionTitle: string;
      messageId: string;
      role: RawMessageRecord["role"];
      channel: ChannelName;
      content: string;
      createdAt: number;
    }>;
  } {
    const requestedLimit = opts?.limit ?? 10;
    const limit = Number.isFinite(requestedLimit) ? Math.min(30, Math.max(1, Math.trunc(requestedLimit))) : 10;
    const needle = opts?.query?.trim().toLowerCase() ?? "";
    const sessionId = opts?.sessionId?.trim();

    if (!needle && !sessionId) {
      return { sessions: this.listChatSessions(canonicalUserId, limit), matches: [] };
    }

    const whichSession = sessionId ? eq(chatSessions.id, sessionId) : undefined;
    const titleQuery = sessionId ? "" : needle;
    const sessionsQuery = this.db
      .select({
        id: chatSessions.id,
        canonicalUserId: sql<string>`${chatSessions.canonicalUserId}`.as("canonicalUserId"),
        title: chatSessions.title,
        summaryText: sql<string>`${chatSessions.summaryText}`.as("summaryText"),
        startedAt: sql<number>`${chatSessions.startedAt}`.as("startedAt"),
        endedAt: sql<number>`${chatSessions.endedAt}`.as("endedAt"),
        messageCount: sql<number>`${chatSessions.messageCount}`.as("messageCount"),
        traceCount: sql<number>`${chatSessions.traceCount}`.as("traceCount"),
        createdAt: sql<number>`${chatSessions.createdAt}`.as("createdAt"),
      })
      .from(chatSessions)
      .where(and(eq(chatSessions.canonicalUserId, canonicalUserId), whichSession,
        archiveSearchFilter(titleQuery, chatSessions.title, chatSessions.summaryText)))
      .orderBy(desc(chatSessions.endedAt), desc(chatSessions.createdAt));
    const sessions = limitedArchiveMatches(this.db, sessionsQuery, titleQuery, limit, (row) =>
      row.title.toLowerCase().includes(titleQuery) || row.summaryText.toLowerCase().includes(titleQuery));

    const messagesQuery = this.db
      .select({
        sessionId: sql<string>`${chatSessions.id}`.as("sessionId"),
        sessionTitle: sql<string>`${chatSessions.title}`.as("sessionTitle"),
        messageId: sql<string>`${rawMessages.id}`.as("messageId"),
        role: sql<RawMessageRecord["role"]>`${rawMessages.role}`,
        channel: sql<ChannelName>`${rawMessages.channel}`,
        content: rawMessages.content,
        createdAt: sql<number>`${rawMessages.createdAt}`.as("createdAt"),
      })
      .from(rawMessages)
      .innerJoin(chatSessions, and(
        eq(rawMessages.canonicalUserId, chatSessions.canonicalUserId),
        gte(rawMessages.createdAt, chatSessions.startedAt),
        lte(rawMessages.createdAt, chatSessions.endedAt),
      ))
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), whichSession,
        archiveSearchFilter(needle, rawMessages.content)))
      .orderBy(...(sessionId
        ? [asc(rawMessages.createdAt), asc(rawMessages.id)]
        : [desc(rawMessages.createdAt), desc(rawMessages.id)]));
    const matches = limitedArchiveMatches(this.db, messagesQuery, needle, limit, (row) => row.content.toLowerCase().includes(needle));
    return { sessions, matches };
  }

  getActiveScheduleOverride(canonicalUserId: string, nowMs = Date.now()) {
    return (
      this.db
        .select()
        .from(scheduleOverrides)
        .where(
          and(
            eq(scheduleOverrides.canonicalUserId, canonicalUserId),
            gt(scheduleOverrides.expiresAt, nowMs),
          ),
        )
        .orderBy(desc(scheduleOverrides.createdAt))
        .limit(1)
        .get() ?? null
    );
  }

  createScheduleOverride(params: {
    id?: string;
    canonicalUserId: string;
    tempTimezone?: string | null;
    statusNote?: string | null;
    expiresAt: number;
    createdAt?: number;
  }) {
    const row = {
      id: params.id ?? `so_${randomBytes(4).toString("hex")}`,
      canonicalUserId: params.canonicalUserId,
      tempTimezone: params.tempTimezone?.trim() || null,
      statusNote: params.statusNote?.trim() || null,
      expiresAt: Math.round(params.expiresAt),
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(scheduleOverrides).values(row).run();
    return row;
  }

  clearScheduleOverrides(canonicalUserId: string): number {
    const res = this.db
      .delete(scheduleOverrides)
      .where(eq(scheduleOverrides.canonicalUserId, canonicalUserId))
      .returning({ id: scheduleOverrides.id })
      .all();
    return res.length;
  }

  listRelationshipFacts(): Array<{ key: string; value: string }> {
    return this.db
      .select({ key: relationshipFacts.key, value: relationshipFacts.value })
      .from(relationshipFacts)
      .orderBy(asc(relationshipFacts.key))
      .all();
  }

  upsertRelationshipFact(key: string, value: string, sourceMsgId?: string | null): void {
    const cleanKey = key.trim();
    const cleanValue = value.trim();
    if (!cleanKey || !cleanValue) {
      throw new Error("relationship_facts key and value cannot be empty");
    }
    this.db
      .insert(relationshipFacts)
      .values({
        key: cleanKey,
        value: cleanValue,
        sourceMsgId: sourceMsgId ?? null,
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: relationshipFacts.key,
        set: {
          value: cleanValue,
          sourceMsgId: sourceMsgId ?? null,
          updatedAt: Date.now(),
        },
      })
      .run();
  }

  deleteRelationshipFact(key: string): boolean {
    const cleanKey = key.trim();
    if (!cleanKey) return false;
    const rows = this.db
      .delete(relationshipFacts)
      .where(eq(relationshipFacts.key, cleanKey))
      .returning({ key: relationshipFacts.key })
      .all();
    return rows.length > 0;
  }

  listOpenLoops(canonicalUserId: string, limit = 20) {
    return this.db
      .select()
      .from(openLoops)
      .where(eq(openLoops.canonicalUserId, canonicalUserId))
      .orderBy(asc(openLoops.dueAt))
      .limit(limit)
      .all();
  }

  listDueOpenLoops(nowMs: number, limit = 20) {
    return this.db
      .select()
      .from(openLoops)
      .where(and(eq(openLoops.status, "pending"), lte(openLoops.dueAt, nowMs)))
      .orderBy(asc(openLoops.dueAt))
      .limit(limit)
      .all();
  }

  createOpenLoop(params: {
    id?: string;
    canonicalUserId: string;
    content: string;
    dueAt: number;
    notifyChannel: string;
    status?: string;
    sourceMsgId?: string | null;
    createdAt?: number;
  }) {
    const id = params.id ?? `ol_${randomBytes(4).toString("hex")}`;
    const row = {
      id,
      canonicalUserId: params.canonicalUserId,
      content: params.content.trim(),
      dueAt: Math.round(params.dueAt),
      notifyChannel: params.notifyChannel,
      status: params.status ?? "pending",
      unansweredStreak: 0,
      sourceMsgId: params.sourceMsgId ?? null,
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(openLoops).values(row).run();
    return row;
  }

  getOpenLoop(loopId: string) {
    return this.db.select().from(openLoops).where(eq(openLoops.id, loopId)).get() ?? null;
  }

  getLastUserMessageTimestamp(canonicalUserId: string): number | null {
    const row = this.db
      .select({ createdAt: rawMessages.createdAt })
      .from(rawMessages)
      .where(and(eq(rawMessages.canonicalUserId, canonicalUserId), eq(rawMessages.role, "user")))
      .orderBy(desc(rawMessages.createdAt))
      .limit(1)
      .get();
    return row ? row.createdAt : null;
  }

  private ticketRevisionKey(ticketId: string): string {
    return `ticket_revision:${ticketId}`;
  }

  private writeTicketRevision(
    ticketId: string,
    revision: number,
    dbConn: Pick<HatoDb, "insert"> = this.db,
  ): number {
    const key = this.ticketRevisionKey(ticketId);
    const now = Date.now();
    const valueJson = JSON.stringify({ revision });
    dbConn
      .insert(runtimeSettings)
      .values({ key, valueJson, updatedAt: now })
      .onConflictDoUpdate({
        target: runtimeSettings.key,
        set: { valueJson, updatedAt: now },
      })
      .run();
    return revision;
  }

  private bumpTicketRevision(
    ticketId: string,
    dbConn: Pick<HatoDb, "select" | "insert"> = this.db,
  ): number {
    const key = this.ticketRevisionKey(ticketId);
    const existing = dbConn
      .select()
      .from(runtimeSettings)
      .where(eq(runtimeSettings.key, key))
      .get();
    let prev = 1;
    if (existing) {
      try {
        const parsed = JSON.parse(existing.valueJson) as { revision?: unknown };
        if (typeof parsed?.revision === "number" && Number.isFinite(parsed.revision) && parsed.revision >= 1) {
          prev = Math.floor(parsed.revision);
        }
      } catch {
        prev = 1;
      }
    }
    return this.writeTicketRevision(ticketId, prev + 1, dbConn);
  }

  private attachTicketRevisions<T extends { id: string }>(
    rows: T[],
  ): Array<T & { revision: number }> {
    if (rows.length === 0) return [];
    const keys = rows.map((row) => this.ticketRevisionKey(row.id));
    const settingRows = this.db
      .select()
      .from(runtimeSettings)
      .where(inArray(runtimeSettings.key, keys))
      .all();
    const revByTicketId = new Map<string, number>();
    for (const s of settingRows) {
      const ticketId = s.key.slice("ticket_revision:".length);
      try {
        const parsed = JSON.parse(s.valueJson) as { revision?: unknown };
        if (typeof parsed?.revision === "number" && Number.isFinite(parsed.revision) && parsed.revision >= 1) {
          revByTicketId.set(ticketId, Math.floor(parsed.revision));
        }
      } catch {
        // fallback to 1
      }
    }
    return rows.map((row) => ({
      ...row,
      revision: revByTicketId.get(row.id) ?? 1,
    }));
  }

  private attachTicketRevision<T extends { id: string }>(
    row: T | null | undefined,
  ): (T & { revision: number }) | null {
    if (!row) return null;
    return this.attachTicketRevisions([row])[0]!;
  }

  listTickets(canonicalUserId: string, limit = 15) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(eq(tickets.canonicalUserId, canonicalUserId))
      .orderBy(desc(tickets.updatedAt))
      .limit(limit)
      .all();
    return this.attachTicketRevisions(rows);
  }

  listAllActiveTickets(canonicalUserId: string) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(
        and(
          eq(tickets.canonicalUserId, canonicalUserId),
          inArray(tickets.status, [...ACTIVE_TICKET_STATUSES]),
        ),
      )
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .all();
    return this.attachTicketRevisions(rows);
  }

  listActiveTickets(
    canonicalUserId: string,
    limit = 15,
    cursor?: ActiveTicketsCursor,
  ) {
    const conditions: SQL[] = [
      eq(tickets.canonicalUserId, canonicalUserId),
      inArray(tickets.status, [...ACTIVE_TICKET_STATUSES]),
    ];
    if (cursor && typeof cursor === "object") {
      const cursorFilter = or(
        lt(tickets.updatedAt, cursor.updatedAt),
        and(eq(tickets.updatedAt, cursor.updatedAt), lt(tickets.id, cursor.id)),
      );
      if (cursorFilter) {
        conditions.push(cursorFilter);
      }
    }
    const baseQuery = this.db
      .select()
      .from(tickets)
      .where(and(...conditions))
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .limit(limit);
    const rows =
      typeof cursor === "number" && Number.isFinite(cursor) && cursor > 0
        ? baseQuery.offset(Math.floor(cursor)).all()
        : baseQuery.all();
    return this.attachTicketRevisions(rows);
  }

  listTicketsByStatus(canonicalUserId: string, status: string, limit = 15) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.canonicalUserId, canonicalUserId), eq(tickets.status, status)))
      .orderBy(desc(tickets.updatedAt))
      .limit(limit)
      .all();
    return this.attachTicketRevisions(rows);
  }

  listExpiredWorkspaceTickets(nowMs = Date.now(), limit = 50) {
    const rows = this.db
      .select()
      .from(tickets)
      .where(lte(tickets.workspaceExpiresAt, nowMs))
      .orderBy(asc(tickets.workspaceExpiresAt))
      .limit(limit)
      .all();
    return this.attachTicketRevisions(rows);
  }

  clearTicketWorkspaceExpiry(ticketId: string): void {
    this.db.transaction((tx) => {
      const updated = tx
        .update(tickets)
        .set({ workspaceExpiresAt: null, updatedAt: Date.now() })
        .where(eq(tickets.id, ticketId))
        .returning({ id: tickets.id })
        .get();
      if (updated) {
        this.bumpTicketRevision(ticketId, tx);
      }
    });
  }

  createTicket(params: {
    id?: string;
    canonicalUserId: string;
    status: string;
    backend: string;
    briefTitle: string;
    originChannel: ChannelName;
    contextId?: string | null;
    contextFromMsgId?: string | null;
    contextToMsgId?: string | null;
    maxLookbackMsgId?: string | null;
    progressNote?: string | null;
    mandateJson?: string | null;
  }) {
    const now = Date.now();
    const id = params.id ?? `t_${randomBytes(4).toString("hex")}`;
    this.db.transaction((tx) => {
      tx
        .insert(tickets)
        .values({
          id,
          canonicalUserId: params.canonicalUserId,
          status: params.status,
          backend: params.backend,
          briefTitle: params.briefTitle,
          contextId: params.contextId ?? null,
          contextFromMsgId: params.contextFromMsgId ?? null,
          contextToMsgId: params.contextToMsgId ?? null,
          maxLookbackMsgId: params.maxLookbackMsgId ?? null,
          externalSessionId: null,
          progressNote: params.progressNote ?? null,
          originChannel: params.originChannel,
          mandateJson: params.mandateJson ?? null,
          modelSnapshotJson: null,
          resultJson: null,
          workspaceExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      this.writeTicketRevision(id, 1, tx);
    });
    return this.getTicket(id)!;
  }

  getTicket(ticketId: string) {
    const row = this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get() ?? null;
    return this.attachTicketRevision(row);
  }

  getTicketByContextId(contextId: string) {
    const row =
      this.db.select().from(tickets).where(eq(tickets.contextId, contextId)).get() ?? null;
    return this.attachTicketRevision(row);
  }

  updateTicket(
    ticketId: string,
    patch: Partial<{
      status: string;
      backend: string;
      briefTitle: string;
      contextId: string | null;
      contextFromMsgId: string | null;
      contextToMsgId: string | null;
      maxLookbackMsgId: string | null;
      externalSessionId: string | null;
      progressNote: string | null;
      mandateJson: string | null;
      modelSnapshotJson: string | null;
      resultJson: string | null;
      workspaceExpiresAt: number | null;
    }>,
  ) {
    this.db.transaction((tx) => {
      const updated = tx
        .update(tickets)
        .set({
          ...patch,
          updatedAt: Date.now(),
        })
        .where(eq(tickets.id, ticketId))
        .returning({ id: tickets.id })
        .get();
      if (updated) {
        this.bumpTicketRevision(ticketId, tx);
      }
    });
    return this.getTicket(ticketId);
  }

  updateTicketIfStatus(
    ticketId: string,
    expectedStatuses: readonly string[],
    patch: Partial<{
      backend: string;
      briefTitle: string;
      contextId: string | null;
      contextFromMsgId: string | null;
      contextToMsgId: string | null;
      maxLookbackMsgId: string | null;
      externalSessionId: string | null;
      progressNote: string | null;
      mandateJson: string | null;
      modelSnapshotJson: string | null;
      resultJson: string | null;
      workspaceExpiresAt: number | null;
    }>,
  ) {
    if (expectedStatuses.length === 0) return null;
    return this.db.transaction((tx) => {
      const updated =
        tx
          .update(tickets)
          .set({
            ...patch,
            updatedAt: Date.now(),
          })
          .where(and(eq(tickets.id, ticketId), inArray(tickets.status, [...expectedStatuses])))
          .returning()
          .get() ?? null;
      if (!updated) return null;
      const revision = this.bumpTicketRevision(ticketId, tx);
      return { ...updated, revision };
    });
  }

  transitionTicketStatus(
    ticketId: string,
    params: {
      fromStatuses: readonly string[];
      toStatus: string;
      canonicalUserId?: string;
      expectedResultJson?: string | null;
      patch?: Partial<{
        backend: string;
        briefTitle: string;
        contextId: string | null;
        contextFromMsgId: string | null;
        contextToMsgId: string | null;
        maxLookbackMsgId: string | null;
        externalSessionId: string | null;
        progressNote: string | null;
        mandateJson: string | null;
        modelSnapshotJson: string | null;
        resultJson: string | null;
        workspaceExpiresAt: number | null;
      }>;
    },
  ) {
    if (params.fromStatuses.length === 0) return null;
    const conditions: SQL[] = [
      eq(tickets.id, ticketId),
      inArray(tickets.status, [...params.fromStatuses]),
    ];
    if (params.canonicalUserId !== undefined) {
      conditions.push(eq(tickets.canonicalUserId, params.canonicalUserId));
    }
    if (params.expectedResultJson !== undefined) {
      conditions.push(
        params.expectedResultJson === null
          ? isNull(tickets.resultJson)
          : eq(tickets.resultJson, params.expectedResultJson),
      );
    }
    return this.db.transaction((tx) => {
      const updated =
        tx
          .update(tickets)
          .set({
            ...(params.patch ?? {}),
            status: params.toStatus,
            updatedAt: Date.now(),
          })
          .where(and(...conditions))
          .returning()
          .get() ?? null;
      if (!updated) return null;
      const revision = this.bumpTicketRevision(ticketId, tx);
      return { ...updated, revision };
    });
  }

  claimNeedsInputTicket(params: {
    ticketId: string;
    canonicalUserId: string;
    expectedUpdatedAt: number;
    expectedResultJson: string | null;
    expectedContextToMsgId: string | null;
    replyMessage: {
      channel: ChannelName;
      platformMsgId?: string | null;
      replyToId?: string | null;
      content: string;
      attachments?: InboundAttachment[];
      createdAt?: number;
    };
  }) {
    return this.db.transaction((tx) => {
      const current = tx
        .select()
        .from(tickets)
        .where(and(eq(tickets.id, params.ticketId), eq(tickets.canonicalUserId, params.canonicalUserId)))
        .get();
      if (!current || current.status !== "needs_input") {
        return null;
      }
      if (current.updatedAt !== params.expectedUpdatedAt) {
        return null;
      }
      if ((current.resultJson ?? null) !== (params.expectedResultJson ?? null)) {
        return null;
      }
      if ((current.contextToMsgId ?? null) !== (params.expectedContextToMsgId ?? null)) {
        return null;
      }

      const nextStatus = current.mandateJson ? "running" : "routing";
      const progressNote = current.mandateJson
        ? "收到补充回复，继续执行中"
        : "收到补充回复，正在重新规划任务";
      const replyMsgId = `msg_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const replyCreatedAt = params.replyMessage.createdAt ?? Date.now();
      const attachments = params.replyMessage.attachments ?? [];

      const updated = tx
        .update(tickets)
        .set({
          status: nextStatus,
          progressNote,
          contextToMsgId: replyMsgId,
          updatedAt: Date.now(),
        })
        .where(
          and(
            eq(tickets.id, params.ticketId),
            eq(tickets.canonicalUserId, params.canonicalUserId),
            eq(tickets.status, "needs_input"),
            eq(tickets.updatedAt, params.expectedUpdatedAt),
            params.expectedResultJson === null
              ? isNull(tickets.resultJson)
              : eq(tickets.resultJson, params.expectedResultJson),
            params.expectedContextToMsgId === null
              ? isNull(tickets.contextToMsgId)
              : eq(tickets.contextToMsgId, params.expectedContextToMsgId),
          ),
        )
        .returning()
        .get();
      if (!updated) {
        return null;
      }
      const revision = this.bumpTicketRevision(params.ticketId, tx);

      tx.insert(rawMessages)
        .values({
          id: replyMsgId,
          canonicalUserId: params.canonicalUserId,
          channel: params.replyMessage.channel,
          platformMsgId: params.replyMessage.platformMsgId ?? null,
          replyToId: params.replyMessage.replyToId ?? null,
          role: "user",
          content: params.replyMessage.content,
          attachmentsJson: JSON.stringify(attachments),
          createdAt: replyCreatedAt,
        })
        .run();

      const replyRecord: RawMessageRecord = {
        id: replyMsgId,
        canonicalUserId: params.canonicalUserId,
        channel: params.replyMessage.channel,
        platformMsgId: params.replyMessage.platformMsgId ?? null,
        replyToId: params.replyMessage.replyToId ?? null,
        role: "user",
        content: params.replyMessage.content,
        attachments,
        createdAt: replyCreatedAt,
      };

      return {
        ticket: { ...updated, revision },
        previousResultJson: current.resultJson,
        replyMessage: replyRecord,
      };
    });
  }

  updateScriptSchedule(
    scriptId: string,
    patch: Partial<{ cronExpr: string; enabled: boolean }>,
  ): boolean {
    const res = this.db
      .update(scriptRegistry)
      .set({
        ...(patch.cronExpr !== undefined ? { cronExpr: patch.cronExpr } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: Date.now(),
      })
      .where(eq(scriptRegistry.id, scriptId))
      .returning({ id: scriptRegistry.id })
      .all();
    return res.length > 0;
  }

  deleteScript(scriptId: string): boolean {
    const res = this.db
      .delete(scriptRegistry)
      .where(eq(scriptRegistry.id, scriptId))
      .returning({ id: scriptRegistry.id })
      .all();
    return res.length > 0;
  }

  updateOpenLoopStatus(loopId: string, status: string): boolean {
    const res = this.db
      .update(openLoops)
      .set({ status })
      .where(eq(openLoops.id, loopId))
      .returning({ id: openLoops.id })
      .all();
    return res.length > 0;
  }

  updateOpenLoop(
    loopId: string,
    patch: { status?: string; dueAt?: number; unansweredStreak?: number },
  ): boolean {
    const setObj: Partial<{ status: string; dueAt: number; unansweredStreak: number }> = {};
    if (patch.status !== undefined) setObj.status = patch.status;
    if (patch.dueAt !== undefined) setObj.dueAt = Math.round(patch.dueAt);
    if (patch.unansweredStreak !== undefined) setObj.unansweredStreak = patch.unansweredStreak;
    if (Object.keys(setObj).length === 0) return false;
    const res = this.db
      .update(openLoops)
      .set(setObj)
      .where(eq(openLoops.id, loopId))
      .returning({ id: openLoops.id })
      .all();
    return res.length > 0;
  }

  resolveFiredOpenLoopsOnUserReply(canonicalUserId: string): number {
    const res = this.db
      .update(openLoops)
      .set({ status: "done" })
      .where(
        and(
          eq(openLoops.canonicalUserId, canonicalUserId),
          eq(openLoops.status, "pending"),
          gt(openLoops.unansweredStreak, 0),
        ),
      )
      .returning({ id: openLoops.id })
      .all();
    return res.length;
  }

  listScripts(limit = 20) {
    return this.db
      .select()
      .from(scriptRegistry)
      .orderBy(desc(scriptRegistry.updatedAt))
      .limit(limit)
      .all();
  }

  getScript(id: string) {
    return this.db.select().from(scriptRegistry).where(eq(scriptRegistry.id, id)).get();
  }

  listEnabledScripts(limit?: number) {
    const query = this.db
      .select()
      .from(scriptRegistry)
      .where(eq(scriptRegistry.enabled, true))
      .orderBy(desc(scriptRegistry.updatedAt));
    return typeof limit === "number" ? query.limit(limit).all() : query.all();
  }

  registerScript(params: {
    id?: string;
    ticketId: string;
    name: string;
    scriptPath: string;
    cronExpr: string;
    notifyChannel: string;
    enabled?: boolean;
    requiredSecrets?: string[];
  }) {
    const now = Date.now();
    const row = {
      id: params.id ?? `scr_${randomBytes(4).toString("hex")}`,
      ticketId: params.ticketId,
      name: params.name.trim(),
      scriptPath: params.scriptPath.trim(),
      cronExpr: params.cronExpr.trim(),
      notifyChannel: params.notifyChannel,
      enabled: params.enabled ?? true,
      requiredSecretsJson: JSON.stringify(params.requiredSecrets ?? []),
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(scriptRegistry).values(row).run();
    return row;
  }

  recordScriptRun(params: {
    scriptId: string;
    exitCode: number;
    stdoutTail: string;
    stderrTail: string;
    ranAt?: number;
  }) {
    const ranAt = params.ranAt ?? Date.now();
    const runRow = {
      id: `run_${randomBytes(4).toString("hex")}`,
      scriptId: params.scriptId,
      exitCode: params.exitCode,
      stdoutTail: params.stdoutTail.slice(-2000),
      stderrTail: params.stderrTail.slice(-2000),
      ranAt,
    };
    this.db.insert(jobRuns).values(runRow).run();

    const script = this.db
      .select()
      .from(scriptRegistry)
      .where(eq(scriptRegistry.id, params.scriptId))
      .get();
    if (script) {
      const nextFailures = params.exitCode === 0 ? 0 : script.consecutiveFailures + 1;
      const nextEnabled = nextFailures >= 5 ? false : script.enabled;
      this.db
        .update(scriptRegistry)
        .set({
          consecutiveFailures: nextFailures,
          enabled: nextEnabled,
          updatedAt: ranAt,
        })
        .where(eq(scriptRegistry.id, params.scriptId))
        .run();
    }
    return runRow;
  }

  listJobRuns(scriptId: string, limit = 20) {
    return this.db
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.scriptId, scriptId))
      .orderBy(desc(jobRuns.ranAt))
      .limit(limit)
      .all();
  }

  getRuntimeSetting<T>(key: string): T | null {
    const row = this.db.select().from(runtimeSettings).where(eq(runtimeSettings.key, key)).get();
    if (!row) return null;
    try {
      return JSON.parse(row.valueJson) as T;
    } catch {
      return null;
    }
  }

  setRuntimeSetting(key: string, value: unknown): void {
    this.db
      .insert(runtimeSettings)
      .values({
        key,
        valueJson: JSON.stringify(value),
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: runtimeSettings.key,
        set: {
          valueJson: JSON.stringify(value),
          updatedAt: Date.now(),
        },
      })
      .run();
  }

  deleteRuntimeSetting(key: string): void {
    this.db.delete(runtimeSettings).where(eq(runtimeSettings.key, key)).run();
  }

  private homeKey(prefix: string, channel: HomeChannelPlatform): string {
    return `${prefix}:${channel}`;
  }

  setHomeChannel(params: {
    canonicalUserId: string;
    channel: HomeChannelPlatform;
    targetId: string;
    defaultProactiveChannel?: ProactiveChannelOption;
  }): void {
    const now = Date.now();
    this.setRuntimeSetting(this.homeKey("home_channel", params.channel), {
      channel: params.channel,
      targetId: params.targetId,
      updatedAt: now,
    });
    this.deleteRuntimeSetting(this.homeKey("home_unbound", params.channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_code", params.channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_failures", params.channel));

    const existing = this.db
      .select()
      .from(owners)
      .where(eq(owners.canonicalUserId, params.canonicalUserId))
      .get();

    if (existing) {
      this.db
        .update(owners)
        .set({
          ...(params.channel === "tg" ? { tgUserId: params.targetId } : { qqOpenId: params.targetId }),
          updatedAt: now,
        })
        .where(eq(owners.canonicalUserId, params.canonicalUserId))
        .run();
    } else {
      this.ensureOwner({
        canonicalUserId: params.canonicalUserId,
        tgUserId: params.channel === "tg" ? params.targetId : null,
        qqOpenId: params.channel === "qq" ? params.targetId : null,
        timezone: "Asia/Shanghai",
        proactiveChannel: params.defaultProactiveChannel ?? "last_active",
      });
    }
  }

  getHomeChannel(
    channel: HomeChannelPlatform,
  ): { channel: HomeChannelPlatform; targetId: string; updatedAt: number } | null {
    return this.getRuntimeSetting<{
      channel: HomeChannelPlatform;
      targetId: string;
      updatedAt: number;
    }>(this.homeKey("home_channel", channel));
  }

  clearHomeChannel(params: {
    channel: HomeChannelPlatform;
    canonicalUserId?: string;
    clearWhitelist?: boolean;
  }): void {
    const now = Date.now();
    this.deleteRuntimeSetting(this.homeKey("home_channel", params.channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_code", params.channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_failures", params.channel));
    this.setRuntimeSetting(this.homeKey("home_unbound", params.channel), {
      unbound: true,
      updatedAt: now,
    });

    if (params.canonicalUserId && params.clearWhitelist) {
      const existing = this.db
        .select()
        .from(owners)
        .where(eq(owners.canonicalUserId, params.canonicalUserId))
        .get();
      if (existing) {
        this.db
          .update(owners)
          .set({
            ...(params.channel === "tg" ? { tgUserId: null } : { qqOpenId: null }),
            updatedAt: now,
          })
          .where(eq(owners.canonicalUserId, params.canonicalUserId))
          .run();
      }
    }
  }

  isHomeExplicitlyUnbound(channel: HomeChannelPlatform): boolean {
    const raw = this.getRuntimeSetting<{ unbound?: boolean }>(
      this.homeKey("home_unbound", channel),
    );
    return Boolean(raw?.unbound);
  }

  getHomePairingCodeInfo(
    channel: HomeChannelPlatform,
    ttlMs = 15 * 60_000,
    nowMs = Date.now(),
  ): { code: string; createdAt: number; expiresAt: number } {
    const codeKey = this.homeKey("home_pairing_code", channel);
    const failuresKey = this.homeKey("home_pairing_failures", channel);
    const existing = this.getRuntimeSetting<{
      code?: string;
      createdAt?: number;
      expiresAt?: number;
    }>(codeKey);
    if (
      existing?.code &&
      typeof existing.code === "string" &&
      typeof existing.expiresAt === "number" &&
      existing.expiresAt > nowMs
    ) {
      return {
        code: existing.code,
        createdAt: existing.createdAt ?? nowMs,
        expiresAt: existing.expiresAt,
      };
    }
    const code = `HATO-${randomBytes(5).toString("hex").toUpperCase()}`;
    const expiresAt = nowMs + Math.max(60_000, ttlMs);
    this.setRuntimeSetting(codeKey, { code, createdAt: nowMs, expiresAt });
    this.deleteRuntimeSetting(failuresKey);
    return { code, createdAt: nowMs, expiresAt };
  }

  getOrCreateHomePairingCode(
    channel: HomeChannelPlatform,
    ttlMs = 15 * 60_000,
    nowMs = Date.now(),
  ): string {
    return this.getHomePairingCodeInfo(channel, ttlMs, nowMs).code;
  }

  deleteHomePairingCode(channel: HomeChannelPlatform): void {
    this.deleteRuntimeSetting(this.homeKey("home_pairing_code", channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_failures", channel));
  }

  verifyAndConsumeHomePairingCode(
    channel: HomeChannelPlatform,
    candidate: string,
    nowMs = Date.now(),
  ): boolean {
    const MAX_FAILURES = 5;
    const LOCKOUT_WINDOW_MS = 5 * 60_000;
    const codeKey = this.homeKey("home_pairing_code", channel);
    const failuresKey = this.homeKey("home_pairing_failures", channel);
    const failureState = this.getRuntimeSetting<{ count?: number; windowStartMs?: number }>(
      failuresKey,
    );
    if (
      failureState &&
      typeof failureState.count === "number" &&
      typeof failureState.windowStartMs === "number" &&
      nowMs - failureState.windowStartMs < LOCKOUT_WINDOW_MS &&
      failureState.count >= MAX_FAILURES
    ) {
      return false;
    }

    const stored = this.getRuntimeSetting<{ code?: string; expiresAt?: number }>(codeKey);
    if (!stored?.code || typeof stored.code !== "string") return false;
    if (typeof stored.expiresAt === "number" && nowMs > stored.expiresAt) {
      this.deleteRuntimeSetting(codeKey);
      return false;
    }

    const expected = Buffer.from(stored.code.trim().toUpperCase(), "utf8");
    const provided = Buffer.from(candidate.trim().toUpperCase(), "utf8");
    const matched = expected.length > 0 && expected.length === provided.length && timingSafeEqual(expected, provided);
    if (!matched) {
      const withinWindow =
        failureState &&
        typeof failureState.windowStartMs === "number" &&
        nowMs - failureState.windowStartMs < LOCKOUT_WINDOW_MS;
      this.setRuntimeSetting(failuresKey, {
        count: withinWindow ? (failureState.count ?? 0) + 1 : 1,
        windowStartMs: withinWindow ? failureState.windowStartMs : nowMs,
      });
      return false;
    }

    this.deleteRuntimeSetting(codeKey);
    this.deleteRuntimeSetting(failuresKey);
    return true;
  }

  setProactiveChannel(canonicalUserId: string, proactiveChannel: ProactiveChannelOption): void {
    const now = Date.now();
    const existing = this.db
      .select()
      .from(owners)
      .where(eq(owners.canonicalUserId, canonicalUserId))
      .get();
    if (existing) {
      this.db
        .update(owners)
        .set({ proactiveChannel, updatedAt: now })
        .where(eq(owners.canonicalUserId, canonicalUserId))
        .run();
      return;
    }
    this.ensureOwner({
      canonicalUserId,
      timezone: "Asia/Shanghai",
      proactiveChannel,
    });
  }

  getLastActiveImChannel(canonicalUserId: string): HomeChannelPlatform | null {
    const row = this.db
      .select({ channel: rawMessages.channel })
      .from(rawMessages)
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          eq(rawMessages.role, "user"),
          inArray(rawMessages.channel, ["tg", "qq"]),
        ),
      )
      .orderBy(desc(rawMessages.createdAt), desc(rawMessages.id))
      .limit(1)
      .get();
    if (!row) return null;
    return row.channel === "tg" || row.channel === "qq" ? row.channel : null;
  }

  failStaleInFlightTickets(reason = "服务重启，中断未完成的后台任务"): number {
    const stale = this.db
      .select()
      .from(tickets)
      .where(inArray(tickets.status, ["routing", "running"]))
      .all();
    if (stale.length === 0) return 0;
    const now = Date.now();
    this.db.transaction((tx) => {
      for (const row of stale) {
        tx
          .update(tickets)
          .set({
            status: "failed",
            progressNote: reason,
            resultJson:
              row.resultJson ??
              JSON.stringify({
                ticket_id: row.id,
                status: "failed",
                narration_hint: reason,
                verbatim_blocks: [],
                artifacts: [],
                required_secrets: [],
                caveats: ["process restarted while ticket was in progress"],
              }),
            updatedAt: now,
          })
          .where(eq(tickets.id, row.id))
          .run();
        this.bumpTicketRevision(row.id, tx);
      }
    });
    return stale.length;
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

  /**
   * Fetch raw messages not yet retained by the Memory Curator in chronological order.
   */
  listMessagesPendingRetain(canonicalUserId: string, limit = 100): RawMessageRecord[] {
    const state = this.getWorkingMemory(canonicalUserId);
    let watermarkRow: { createdAt: number; id: string } | undefined;
    if (state.retainedUntilMsgId) {
      watermarkRow = this.db
        .select({ createdAt: rawMessages.createdAt, id: rawMessages.id })
        .from(rawMessages)
        .where(
          and(
            eq(rawMessages.canonicalUserId, canonicalUserId),
            eq(rawMessages.id, state.retainedUntilMsgId),
          ),
        )
        .get();
    }

    const conditions: SQL[] = [eq(rawMessages.canonicalUserId, canonicalUserId)];
    if (watermarkRow) {
      conditions.push(
        or(
          gt(rawMessages.createdAt, watermarkRow.createdAt),
          and(eq(rawMessages.createdAt, watermarkRow.createdAt), gt(rawMessages.id, watermarkRow.id)),
        )!,
      );
    }

    const rows = this.db
      .select()
      .from(rawMessages)
      .where(and(...conditions))
      .orderBy(asc(rawMessages.createdAt), asc(rawMessages.id))
      .limit(Math.max(1, limit))
      .all();

    return rows.map(toRawMessageRecord);
  }

  markRetainedUntil(canonicalUserId: string, msgId: string): void {
    this.getWorkingMemory(canonicalUserId);
    this.db
      .update(workingMemoryBlocks)
      .set({
        retainedUntilMsgId: msgId,
        updatedAt: Date.now(),
      })
      .where(eq(workingMemoryBlocks.canonicalUserId, canonicalUserId))
      .run();
  }

  insertMemorySyncRecord(params: {
    canonicalUserId: string;
    provider: string;
    bank: MemorySyncBank;
    vaultId?: string | null;
    sourceMsgIds: string[];
    content: string;
    externalMemoryId?: string | null;
    status: MemorySyncStatus;
    errorCode?: string | null;
    errorMessage?: string | null;
    endpointKey?: string | null;
  }): MemorySyncRecordView {
    const now = Date.now();
    const id = `mem_${now}_${randomUUID().slice(0, 8)}`;
    const cleanEndpoint = params.endpointKey?.trim() || null;
    const cleanVault = params.vaultId?.trim() || null;
    const cleanExtId = params.externalMemoryId?.trim() || null;
    this.db.transaction(() => {
      this.db
        .insert(memorySyncRecords)
        .values({
          id,
          canonicalUserId: params.canonicalUserId,
          provider: params.provider,
          bank: params.bank,
          vaultId: cleanVault,
          sourceMsgIdsJson: JSON.stringify(params.sourceMsgIds),
          content: params.content,
          externalMemoryId: cleanExtId,
          status: params.status,
          errorCode: params.errorCode ?? null,
          errorMessage: params.errorMessage ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      if (cleanEndpoint || cleanExtId) {
        this.writeMemoryRecordProvenance(id, {
          endpointKey: cleanEndpoint,
          remoteRefs: cleanExtId
            ? [{ endpointKey: cleanEndpoint, vaultId: cleanVault, externalMemoryId: cleanExtId }]
            : [],
        });
      }
    });

    return {
      id,
      canonicalUserId: params.canonicalUserId,
      provider: params.provider,
      bank: params.bank,
      vaultId: cleanVault,
      sourceMsgIds: params.sourceMsgIds,
      content: params.content,
      externalMemoryId: cleanExtId,
      status: params.status,
      errorCode: params.errorCode ?? null,
      errorMessage: params.errorMessage ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateMemorySyncRecord(
    id: string,
    patch: {
      vaultId?: string | null;
      externalMemoryId?: string | null;
      status: MemorySyncStatus;
      errorCode?: string | null;
      errorMessage?: string | null;
      endpointKey?: string | null;
    },
  ): void {
    this.db.transaction(() => {
      const existingRow = this.db
        .select()
        .from(memorySyncRecords)
        .where(eq(memorySyncRecords.id, id))
        .get();
      const existingEndpoint = this.getMemoryRecordEndpoint(id);
      const existingRefs = this.getMemoryRecordRemoteRefs(id);

      const nextVault =
        patch.vaultId !== undefined
          ? (patch.vaultId?.trim() || null)
          : (existingRow?.vaultId?.trim() || null);
      const nextExtId =
        patch.externalMemoryId !== undefined
          ? (patch.externalMemoryId?.trim() || null)
          : (existingRow?.externalMemoryId?.trim() || null);
      const nextEndpoint = patch.endpointKey?.trim() || existingEndpoint || null;

      this.db
        .update(memorySyncRecords)
        .set({
          ...(patch.vaultId !== undefined ? { vaultId: nextVault } : {}),
          ...(patch.externalMemoryId !== undefined ? { externalMemoryId: nextExtId } : {}),
          status: patch.status,
          errorCode: patch.errorCode ?? null,
          errorMessage: patch.errorMessage ?? null,
          updatedAt: Date.now(),
        })
        .where(eq(memorySyncRecords.id, id))
        .run();

      const mergedRefs = [...existingRefs];
      if (patch.externalMemoryId?.trim()) {
        mergedRefs.push({
          endpointKey: nextEndpoint,
          vaultId: nextVault,
          externalMemoryId: patch.externalMemoryId.trim(),
        });
      }
      const dedupedRefs = this.dedupeMemoryRemoteRefs(mergedRefs);
      if (nextEndpoint || dedupedRefs.length > 0) {
        this.writeMemoryRecordProvenance(id, {
          endpointKey: nextEndpoint,
          remoteRefs: dedupedRefs,
        });
      }
    });
  }

  listMemorySyncRecords(
    canonicalUserId: string,
    opts?: { bank?: MemorySyncBank; status?: MemorySyncStatus; includeErased?: boolean; limit?: number },
  ): MemorySyncRecordView[] {
    const conditions: SQL[] = [eq(memorySyncRecords.canonicalUserId, canonicalUserId)];
    if (opts?.bank) {
      conditions.push(eq(memorySyncRecords.bank, opts.bank));
    }
    if (opts?.status) {
      conditions.push(eq(memorySyncRecords.status, opts.status));
    } else if (!opts?.includeErased) {
      conditions.push(ne(memorySyncRecords.status, "erased"));
    }

    const rows = this.db
      .select()
      .from(memorySyncRecords)
      .where(and(...conditions))
      .orderBy(desc(memorySyncRecords.createdAt))
      .limit(Math.max(1, Math.min(200, opts?.limit ?? 30)))
      .all();

    return rows.map(toMemorySyncRecordView);
  }

  private memoryRecordEndpointKey(recordId: string): string {
    return `memory_record_endpoint:${recordId}`;
  }

  private dedupeMemoryRemoteRefs(
    refs: readonly MemoryRemoteRef[],
  ): MemoryRemoteRef[] {
    const out: MemoryRemoteRef[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const extId = ref.externalMemoryId?.trim();
      if (!extId) continue;
      const endpointKey = ref.endpointKey?.trim() || null;
      const vaultId = ref.vaultId?.trim() || null;
      const key = `${endpointKey ?? ""}\0${vaultId ?? ""}\0${extId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ endpointKey, vaultId, externalMemoryId: extId });
    }
    return out;
  }

  private writeMemoryRecordProvenance(
    recordId: string,
    data: { endpointKey: string | null; remoteRefs: readonly MemoryRemoteRef[] },
  ): void {
    const cleanId = recordId.trim();
    if (!cleanId) return;
    const cleanEndpoint = data.endpointKey?.trim() || null;
    const dedupedRefs = this.dedupeMemoryRemoteRefs(data.remoteRefs);
    const payload: StoredMemoryRecordProvenance = {};
    if (cleanEndpoint) {
      payload.endpointKey = cleanEndpoint;
    }
    if (dedupedRefs.length > 0) {
      payload.remoteRefs = dedupedRefs;
    }
    this.setRuntimeSetting(this.memoryRecordEndpointKey(cleanId), payload);
  }

  setMemoryRecordEndpoint(recordId: string, endpointKey: string | null | undefined): void {
    const cleanId = recordId.trim();
    const cleanEndpoint = endpointKey?.trim();
    if (!cleanId || !cleanEndpoint) return;
    const existingRefs = this.getMemoryRecordRemoteRefs(cleanId).map((ref) => ({
      ...ref,
      endpointKey: ref.endpointKey ?? cleanEndpoint,
    }));
    this.writeMemoryRecordProvenance(cleanId, {
      endpointKey: cleanEndpoint,
      remoteRefs: existingRefs,
    });
  }

  getMemoryRecordEndpoint(recordId: string): string | null {
    const cleanId = recordId.trim();
    if (!cleanId) return null;
    const raw = this.getRuntimeSetting<StoredMemoryRecordProvenance>(
      this.memoryRecordEndpointKey(cleanId),
    );
    return typeof raw?.endpointKey === "string" && raw.endpointKey.trim()
      ? raw.endpointKey.trim()
      : null;
  }

  getMemoryRecordRemoteRefs(recordId: string): MemoryRemoteRef[] {
    const cleanId = recordId.trim();
    if (!cleanId) return [];
    const raw = this.getRuntimeSetting<StoredMemoryRecordProvenance>(
      this.memoryRecordEndpointKey(cleanId),
    );
    const fallbackEndpoint =
      typeof raw?.endpointKey === "string" && raw.endpointKey.trim()
        ? raw.endpointKey.trim()
        : null;
    const collected: MemoryRemoteRef[] = [];
    if (Array.isArray(raw?.remoteRefs)) {
      for (const item of raw.remoteRefs) {
        if (!item || typeof item !== "object") continue;
        const extId =
          typeof item.externalMemoryId === "string" ? item.externalMemoryId.trim() : "";
        if (!extId) continue;
        const ep =
          item.endpointKey === null
            ? null
            : typeof item.endpointKey === "string" && item.endpointKey.trim()
              ? item.endpointKey.trim()
              : fallbackEndpoint;
        const vault =
          typeof item.vaultId === "string" && item.vaultId.trim() ? item.vaultId.trim() : null;
        collected.push({ endpointKey: ep, vaultId: vault, externalMemoryId: extId });
      }
    }
    const row = this.db
      .select({
        externalMemoryId: memorySyncRecords.externalMemoryId,
        vaultId: memorySyncRecords.vaultId,
      })
      .from(memorySyncRecords)
      .where(eq(memorySyncRecords.id, cleanId))
      .get();
    const rowExtId = row?.externalMemoryId?.trim() || "";
    if (rowExtId && !collected.some((ref) => ref.externalMemoryId === rowExtId)) {
      collected.push({
        endpointKey: fallbackEndpoint,
        vaultId: row?.vaultId?.trim() || null,
        externalMemoryId: rowExtId,
      });
    }
    return this.dedupeMemoryRemoteRefs(collected);
  }

  replaceMemoryRecordRemoteRefs(
    recordId: string,
    remainingRefs: readonly MemoryRemoteRef[],
  ): void {
    const cleanId = recordId.trim();
    if (!cleanId) return;
    this.db.transaction(() => {
      const deduped = this.dedupeMemoryRemoteRefs(remainingRefs);
      const primary = deduped[deduped.length - 1] ?? null;
      const effectiveEndpoint = primary?.endpointKey ?? null;
      this.db
        .update(memorySyncRecords)
        .set({
          externalMemoryId: primary?.externalMemoryId ?? null,
          vaultId: primary?.vaultId ?? null,
          updatedAt: Date.now(),
        })
        .where(eq(memorySyncRecords.id, cleanId))
        .run();
      if (effectiveEndpoint || deduped.length > 0) {
        this.writeMemoryRecordProvenance(cleanId, {
          endpointKey: effectiveEndpoint,
          remoteRefs: deduped,
        });
      } else {
        this.deleteRuntimeSetting(this.memoryRecordEndpointKey(cleanId));
      }
    });
  }

  deleteMemoryRecordEndpoints(recordIds: string[]): void {
    const keys = [...new Set(recordIds.map((id) => id.trim()).filter(Boolean))].map((id) =>
      this.memoryRecordEndpointKey(id),
    );
    if (keys.length === 0) return;
    this.db.delete(runtimeSettings).where(inArray(runtimeSettings.key, keys)).run();
  }

  private memoryRetryCursorKey(canonicalUserId: string): string {
    return `memory_retry_cursor:${canonicalUserId.trim()}`;
  }

  getMemoryRetryCursor(canonicalUserId: string): { createdAt: number; id: string } | null {
    const raw = this.getRuntimeSetting<{ createdAt?: unknown; id?: unknown }>(
      this.memoryRetryCursorKey(canonicalUserId),
    );
    if (
      typeof raw?.createdAt === "number" &&
      Number.isFinite(raw.createdAt) &&
      typeof raw?.id === "string" &&
      raw.id.trim()
    ) {
      return { createdAt: raw.createdAt, id: raw.id.trim() };
    }
    return null;
  }

  setMemoryRetryCursor(
    canonicalUserId: string,
    cursor: { createdAt: number; id: string } | null,
  ): void {
    const key = this.memoryRetryCursorKey(canonicalUserId);
    if (!cursor) {
      this.db.delete(runtimeSettings).where(eq(runtimeSettings.key, key)).run();
      return;
    }
    this.setRuntimeSetting(key, { createdAt: cursor.createdAt, id: cursor.id });
  }

  listRetryableMemorySyncRecords(
    canonicalUserId: string,
    opts?: {
      includeDenied?: boolean;
      limit?: number;
      cursor?: { createdAt: number; id: string };
    },
  ): MemorySyncRecordView[] {
    const statuses: MemorySyncStatus[] = opts?.includeDenied
      ? ["degraded", "error", "denied"]
      : ["degraded", "error"];
    const conditions: SQL[] = [
      eq(memorySyncRecords.canonicalUserId, canonicalUserId),
      inArray(memorySyncRecords.status, statuses),
    ];
    if (opts?.cursor) {
      conditions.push(
        or(
          gt(memorySyncRecords.createdAt, opts.cursor.createdAt),
          and(
            eq(memorySyncRecords.createdAt, opts.cursor.createdAt),
            gt(memorySyncRecords.id, opts.cursor.id),
          ),
        )!,
      );
    }
    const rows = this.db
      .select()
      .from(memorySyncRecords)
      .where(and(...conditions))
      .orderBy(asc(memorySyncRecords.createdAt), asc(memorySyncRecords.id))
      .limit(Math.max(1, Math.min(100, opts?.limit ?? 40)))
      .all();

    return rows.map(toMemorySyncRecordView);
  }

  getMemorySyncRecordsByIds(canonicalUserId: string, ids: string[]): MemorySyncRecordView[] {
    const cleanIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (cleanIds.length === 0) return [];
    const rows = this.db
      .select()
      .from(memorySyncRecords)
      .where(
        and(
          eq(memorySyncRecords.canonicalUserId, canonicalUserId),
          inArray(memorySyncRecords.id, cleanIds),
          ne(memorySyncRecords.status, "erased"),
        ),
      )
      .orderBy(desc(memorySyncRecords.createdAt))
      .all();

    return rows.map(toMemorySyncRecordView);
  }

  searchMemorySyncRecords(
    canonicalUserId: string,
    query: string,
    limit = 30,
  ): MemorySyncRecordView[] {
    const needle = query.trim().toLowerCase();
    if (!needle || limit <= 0) return [];

    const batchSize = 200;
    const matched: MemorySyncRecordView[] = [];
    let cursorCreatedAt: number | null = null;
    let cursorId: string | null = null;

    while (matched.length < limit) {
      const conditions: SQL[] = [
        eq(memorySyncRecords.canonicalUserId, canonicalUserId),
        ne(memorySyncRecords.status, "erased"),
      ];
      if (cursorCreatedAt !== null && cursorId !== null) {
        conditions.push(
          or(
            lt(memorySyncRecords.createdAt, cursorCreatedAt),
            and(
              eq(memorySyncRecords.createdAt, cursorCreatedAt),
              lt(memorySyncRecords.id, cursorId),
            ),
          )!,
        );
      }

      const rows = this.db
        .select()
        .from(memorySyncRecords)
        .where(and(...conditions))
        .orderBy(desc(memorySyncRecords.createdAt), desc(memorySyncRecords.id))
        .limit(batchSize)
        .all();

      if (rows.length === 0) break;

      for (const row of rows) {
        const view = toMemorySyncRecordView(row);
        const hitContent = view.content.toLowerCase().includes(needle);
        const hitExtId =
          (view.externalMemoryId ?? "").toLowerCase().includes(needle) ||
          this.getMemoryRecordRemoteRefs(row.id).some((ref) =>
            ref.externalMemoryId.toLowerCase().includes(needle),
          );
        const hitSrcId = view.sourceMsgIds.some((id) => id.toLowerCase().includes(needle));
        if (hitContent || hitExtId || hitSrcId) {
          matched.push(view);
          if (matched.length >= limit) break;
        }
      }

      if (rows.length < batchSize) break;
      const lastRow = rows[rows.length - 1]!;
      cursorCreatedAt = lastRow.createdAt;
      cursorId = lastRow.id;
    }

    return matched;
  }

  markMemoryRecordsErased(ids: string[]): void {
    if (ids.length === 0) return;
    this.db.transaction(() => {
      this.db
        .update(memorySyncRecords)
        .set({
          status: "erased",
          content: "",
          sourceMsgIdsJson: "[]",
          externalMemoryId: null,
          vaultId: null,
          errorCode: null,
          errorMessage: null,
          updatedAt: Date.now(),
        })
        .where(inArray(memorySyncRecords.id, ids))
        .run();
      this.deleteMemoryRecordEndpoints(ids);
    });
  }

  getMemorySyncStats(canonicalUserId: string): MemorySyncStats {
    const rows = this.db
      .select({ status: memorySyncRecords.status })
      .from(memorySyncRecords)
      .where(eq(memorySyncRecords.canonicalUserId, canonicalUserId))
      .all();

    const stats: MemorySyncStats = {
      total: rows.length,
      synced: 0,
      degraded: 0,
      denied: 0,
      error: 0,
      erased: 0,
      pendingRawMessages: this.listMessagesPendingRetain(canonicalUserId, 500).length,
    };

    for (const row of rows) {
      if (row.status === "synced") stats.synced++;
      else if (row.status === "degraded") stats.degraded++;
      else if (row.status === "denied") stats.denied++;
      else if (row.status === "error") stats.error++;
      else if (row.status === "erased") stats.erased++;
    }
    return stats;
  }

  /**
   * Collect aggregate message, hot-context, ticket, and turn-trace stats for Web Console overview.
   */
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

    const wm = this.getWorkingMemory(canonicalUserId);
    const hotCount = this.getHotMessages(
      canonicalUserId,
      wm.compactedUntilTs,
      wm.compactedUntilMsgId,
    ).length;

    const ticketRows = this.listTickets(canonicalUserId, 500);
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

function toMemorySyncRecordView(row: typeof memorySyncRecords.$inferSelect): MemorySyncRecordView {
  let sourceMsgIds: string[] = [];
  try {
    const parsed = JSON.parse(row.sourceMsgIdsJson);
    if (Array.isArray(parsed)) sourceMsgIds = parsed.map(String);
  } catch {
    sourceMsgIds = [];
  }
  return {
    id: row.id,
    canonicalUserId: row.canonicalUserId,
    provider: row.provider,
    bank: row.bank as MemorySyncBank,
    vaultId: row.vaultId,
    sourceMsgIds: row.status === "erased" ? [] : sourceMsgIds,
    content: row.status === "erased" ? "" : row.content,
    externalMemoryId: row.externalMemoryId,
    status: row.status as MemorySyncStatus,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRawMessageRecord(row: typeof rawMessages.$inferSelect): RawMessageRecord {
  let attachments: InboundAttachment[] = [];
  try {
    attachments = JSON.parse(row.attachmentsJson) as InboundAttachment[];
  } catch {
    attachments = [];
  }
  return {
    id: row.id,
    canonicalUserId: row.canonicalUserId,
    channel: row.channel as ChannelName,
    platformMsgId: row.platformMsgId,
    replyToId: row.replyToId,
    role: row.role as RawMessageRecord["role"],
    content: row.content,
    attachments,
    createdAt: row.createdAt,
  };
}
