import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, lt, ne, or, type SQL } from "drizzle-orm";
import type { HatoDb } from "../client.js";
import { memorySyncRecords, rawMessages, runtimeSettings, workingMemoryBlocks } from "../schema.js";
import type { MessageRepo } from "./message-repo.js";
import type { SettingsRepo } from "./settings-repo.js";
import {
  toMemorySyncRecordView,
  toRawMessageRecord,
  type MemoryRemoteRef,
  type MemorySyncBank,
  type MemorySyncRecordView,
  type MemorySyncStats,
  type MemorySyncStatus,
  type RawMessageRecord,
} from "./types.js";

interface StoredMemoryRecordProvenance {
  endpointKey?: string;
  remoteRefs?: Array<{
    endpointKey?: string | null;
    vaultId?: string | null;
    externalMemoryId?: string;
  }>;
}

/**
 * Manages curator retention watermarks, memory sync ledger records,
 * endpoint/remote-ref provenance, retry cursors, and erasure bookkeeping.
 */
export class MemoryRepo {
  constructor(
    private readonly db: HatoDb,
    private readonly settings: SettingsRepo,
    private readonly messages: MessageRepo,
  ) {}

  /**
   * Fetch raw messages not yet retained by the Memory Curator in chronological order.
   */
  listMessagesPendingRetain(canonicalUserId: string, limit = 100): RawMessageRecord[] {
    const state = this.messages.getWorkingMemory(canonicalUserId);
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
    this.messages.getWorkingMemory(canonicalUserId);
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

  private dedupeMemoryRemoteRefs(refs: readonly MemoryRemoteRef[]): MemoryRemoteRef[] {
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
    this.settings.setRuntimeSetting(this.memoryRecordEndpointKey(cleanId), payload);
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
    const raw = this.settings.getRuntimeSetting<StoredMemoryRecordProvenance>(
      this.memoryRecordEndpointKey(cleanId),
    );
    return typeof raw?.endpointKey === "string" && raw.endpointKey.trim()
      ? raw.endpointKey.trim()
      : null;
  }

  getMemoryRecordRemoteRefs(recordId: string): MemoryRemoteRef[] {
    const cleanId = recordId.trim();
    if (!cleanId) return [];
    const raw = this.settings.getRuntimeSetting<StoredMemoryRecordProvenance>(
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
        this.settings.deleteRuntimeSetting(this.memoryRecordEndpointKey(cleanId));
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
    const raw = this.settings.getRuntimeSetting<{ createdAt?: unknown; id?: unknown }>(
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
    this.settings.setRuntimeSetting(key, { createdAt: cursor.createdAt, id: cursor.id });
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
}
