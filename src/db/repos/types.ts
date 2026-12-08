import type { SQLQueryBindings } from "bun:sqlite";
import { or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { HatoDb } from "../client.js";
import type { ChannelName, InboundAttachment } from "../../gateway/types.js";
import { memorySyncRecords, rawMessages } from "../schema.js";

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

// SQLite lower() folds ASCII only. Keep non-ASCII candidates for JavaScript's
// Unicode folding whenever the needle can be affected by case conversion.
export function needsUnicodeFold(needle: string): boolean {
  return /[\p{Cased_Letter}\u0307]/u.test(needle);
}

export function archiveSearchFilter(needle: string, ...columns: SQLWrapper[]): SQL | undefined {
  if (!needle) return undefined;
  return or(
    ...columns.map((column) => {
      const contains = sql`instr(lower(${column}), ${needle}) > 0`;
      if (!needsUnicodeFold(needle)) return contains;
      return or(contains, sql`${column} GLOB ('*[' || char(128) || '-' || char(1114111) || ']*')`);
    }),
  );
}

export function limitedArchiveMatches<T>(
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
    for (const row of statement.iterate(...(compiled.params as SQLQueryBindings[]))) {
      if (matches(row)) hits.push(row);
      if (hits.length === limit) break;
    }
    return hits;
  } finally {
    statement.finalize();
  }
}

export function toMemorySyncRecordView(
  row: typeof memorySyncRecords.$inferSelect,
): MemorySyncRecordView {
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

export function toRawMessageRecord(row: typeof rawMessages.$inferSelect): RawMessageRecord {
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
