import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { ChannelName, HomeChannelPlatform, InboundAttachment } from "../../gateway/types.js";
import type { HatoDb } from "../client.js";
import { chatSessions, rawMessages, turnTraces, workingMemoryBlocks } from "../schema.js";
import type { SettingsRepo } from "./settings-repo.js";
import {
  archiveSearchFilter,
  limitedArchiveMatches,
  toRawMessageRecord,
  type ChatSessionRecord,
  type RawMessageRecord,
  type WorkingMemoryState,
} from "./types.js";

/**
 * Persists raw chat transcripts, working-memory watermarks, compaction states,
 * and archived chat session search.
 */
export class MessageRepo {
  constructor(
    private readonly db: HatoDb,
    private readonly settings: SettingsRepo,
    private readonly getLatestTurnTrace: (
      canonicalUserId: string,
    ) => { createdAt: number } | null,
  ) {}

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
    const resetMeta = this.settings.getRuntimeSetting<{ resetAt?: number }>(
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
    const resetMeta = this.settings.getRuntimeSetting<{ resetAt?: number }>(
      `session_reset_at:${canonicalUserId}`,
    );
    return typeof resetMeta?.resetAt === "number" ? resetMeta.resetAt : null;
  }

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

    this.settings.setRuntimeSetting(`session_reset_at:${canonicalUserId}`, { resetAt: cutoffTs });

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
      .where(
        and(
          eq(chatSessions.canonicalUserId, canonicalUserId),
          whichSession,
          archiveSearchFilter(titleQuery, chatSessions.title, chatSessions.summaryText),
        ),
      )
      .orderBy(desc(chatSessions.endedAt), desc(chatSessions.createdAt));
    const sessions = limitedArchiveMatches(this.db, sessionsQuery, titleQuery, limit, (row) =>
      row.title.toLowerCase().includes(titleQuery) || row.summaryText.toLowerCase().includes(titleQuery),
    );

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
      .innerJoin(
        chatSessions,
        and(
          eq(rawMessages.canonicalUserId, chatSessions.canonicalUserId),
          gte(rawMessages.createdAt, chatSessions.startedAt),
          lte(rawMessages.createdAt, chatSessions.endedAt),
        ),
      )
      .where(
        and(
          eq(rawMessages.canonicalUserId, canonicalUserId),
          whichSession,
          archiveSearchFilter(needle, rawMessages.content),
        ),
      )
      .orderBy(
        ...(sessionId
          ? [asc(rawMessages.createdAt), asc(rawMessages.id)]
          : [desc(rawMessages.createdAt), desc(rawMessages.id)]),
      );
    const matches = limitedArchiveMatches(this.db, messagesQuery, needle, limit, (row) =>
      row.content.toLowerCase().includes(needle),
    );
    return { sessions, matches };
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
}
