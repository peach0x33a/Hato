import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import {
  resolveHindsightConfig,
  resolveMemoryCuratorConfig,
  resolveMemoryEchoConfig,
  toConfigGetter,
  type HatoConfig,
  type ResolvedMemoryCuratorConfig,
} from "../config/app.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import { streamSimpleWithRetry } from "../utils/llm-retry.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type {
  HatoRepository,
  MemoryRemoteRef,
  MemorySyncBank,
  MemorySyncRecordView,
  RawMessageRecord,
} from "../db/repo.js";
import { buildFailedTraceSteps, computeTurnMetrics, extractTraceSteps, formatLlmTelemetryLog } from "../stats/metrics.js";
import { stripErrorInterruptionNotices } from "../persona/interruption.js";
import { formatLocalDateTime, parseLocalDateTimeToEpochMs } from "../time/clock.js";
import { logInfo, logWarn, summarizeError } from "../utils/logger.js";
import { HindsightStore } from "./hindsight.js";
import { MemoryEchoStore } from "./memoryecho.js";
import { normalizeMemoryEndpointKey, type MemoryStore } from "./store.js";

const DEFAULT_CURATOR_PROMPT = `You are Hato's neutral, asynchronous Memory Curator. Objectively extract facts worth retaining long-term from timestamped conversation logs and route them strictly into two isolated banks: persona (personal life, preferences, events) and tech (tech stack, environment, engineering habits), plus optional upcoming proactive care follow-ups (open_loops).
Rules:
1. [CHAT_RELAY] lines are ONLY for coreference disambiguation; never record the assistant's own banter, suggestions, or unconfirmed claims as user facts or open_loops.
2. Resolve relative time expressions (tomorrow, next week, etc.) into explicit YYYY-MM-DD dates using each message's timestamp.
3. Ignore low-value greetings/filler; write concise standalone third-person objective statements in the user's primary language.
4. Only add an item to open_loops when [USER] explicitly mentions an upcoming personal event, appointment, exam, trip, illness/recovery, or personal life follow-up worth checking in on later, with resolved local "due_at" ("YYYY-MM-DD HH:mm"). NEVER add background worker tickets, file processing/conversion, coding/research tasks, bug fixes, tool execution status, or ongoing work-in-progress requests to open_loops.
5. Output JSON only: { "persona": [{ "fact": "...", "occurred_at": "YYYY-MM-DD HH:mm" }], "tech": [...], "open_loops": [{ "content": "...", "due_at": "YYYY-MM-DD HH:mm" }] }.`;

export interface CuratorFactItem {
  fact: string;
  occurredAt?: string;
}

export interface CuratorOpenLoopItem {
  content: string;
  dueAt?: string;
}

const ACTIVE_TICKET_STATUSES = new Set(["pending", "running", "needs_input", "needs_confirm"]);
const TICKET_REF_RE = /\bt_[a-f0-9]{6,}\b/i;
const WORKER_PROGRESS_OPEN_LOOP_RE =
  /(后台工单|工单进展|工单状态|worker\s*任务|子代理任务|压缩包处理|附件处理进度|needs_input|needs_confirm)/i;
const TASK_PROGRESS_VERB_RE =
  /(处理|完成|结果|进度|文件|压缩包|修复|修改|排查|编译|测试|调研|分析|转换|执行)/i;
const GENERIC_LOOP_TOKENS = new Set([
  "the",
  "for",
  "with",
  "from",
  "into",
  "and",
  "file",
  "task",
  "check",
  "跟进",
  "检查",
  "查看",
  "提醒",
  "确认",
  "用户",
  "情况",
  "一下",
  "问题",
]);

function extractTicketTitleTokens(title: string): string[] {
  const lower = title.toLowerCase();
  const tokens = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{2,}/g)) {
    const tok = m[0];
    if (!GENERIC_LOOP_TOKENS.has(tok)) {
      tokens.add(tok);
    }
  }
  for (const m of title.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const span = m[0];
    for (let i = 0; i <= span.length - 2; i++) {
      const bigram = span.slice(i, i + 2);
      if (!GENERIC_LOOP_TOKENS.has(bigram)) {
        tokens.add(bigram);
      }
    }
  }
  return [...tokens];
}

/**
 * Filter out background worker tickets / ongoing task follow-ups accidentally extracted
 * as personal proactive-care `open_loops`.
 */
export function isBackgroundTicketOpenLoop(
  content: string,
  recentTickets: ReadonlyArray<{
    id?: string;
    ticketId?: string;
    briefTitle: string;
    status: string;
    createdAt: number;
    updatedAt?: number;
  }>,
  nowMs = Date.now(),
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (TICKET_REF_RE.test(trimmed)) return true;

  const recentCutoffMs = nowMs - 6 * 3600 * 1000;
  const candidateTickets = recentTickets.filter(
    (t) =>
      ACTIVE_TICKET_STATUSES.has(t.status) ||
      (t.updatedAt ?? t.createdAt) >= recentCutoffMs,
  );
  if (candidateTickets.length === 0) return false;
  if (WORKER_PROGRESS_OPEN_LOOP_RE.test(trimmed)) return true;

  const lowerContent = trimmed.toLowerCase();
  for (const ticket of candidateTickets) {
    const tokens = extractTicketTitleTokens(ticket.briefTitle);
    const matched = tokens.filter((tok) => lowerContent.includes(tok));
    const hasSpecificIdentifierMatch = matched.some(
      (tok) => /[._-]/.test(tok) || (/^[a-z0-9]+$/.test(tok) && tok.length >= 6),
    );
    if (hasSpecificIdentifierMatch && (matched.length >= 2 || TASK_PROGRESS_VERB_RE.test(trimmed))) {
      return true;
    }
    if (matched.length >= 2 && TASK_PROGRESS_VERB_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export interface CuratorExtractionOutput {
  persona: CuratorFactItem[];
  tech: CuratorFactItem[];
  openLoops?: CuratorOpenLoopItem[];
}

export interface RetainRunSummary {
  processedMessages: number;
  extractedCount: number;
  syncedCount: number;
  degradedCount: number;
  deniedCount: number;
  errorCount: number;
  retriedCount: number;
  lastErrorCode?: string;
  lastErrorMessage?: string;
}

export interface ForgetRunSummary {
  matchedCount: number;
  erasedLocalCount: number;
  erasedRemoteCount: number;
  alreadyErasedCount: number;
  missingRemoteCount: number;
  unmappedCount: number;
  failedCount: number;
  errors: string[];
  matchedContents: string[];
}

export type MemoryStoreSelection =
  | { status: "matched"; store: MemoryStore; verifiedOriginalEndpoint: boolean }
  | { status: "missing_provenance" }
  | { status: "unavailable" };

/**
 * Coordinates asynchronous neutral memory extraction (Curator slot), bank routing
 * (`persona` vs `tech`), pre-compaction retention, degraded retries, and `/forget`.
 */
export class MemoryCurator {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly userLocks = new Map<string, Promise<unknown>>();
  private readonly inflightTasks = new Set<Promise<unknown>>();
  private readonly providerStores = new Map<string, MemoryStore>();
  private readonly fallbackStores = new Map<string, MemoryStore>();
  private readonly closedStores = new Set<MemoryStore>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly disposeController = new AbortController();
  private curatorPrompt = DEFAULT_CURATOR_PROMPT;
  private readonly getHatoConfig: () => HatoConfig;
  private readonly getMemoryStore: () => MemoryStore | null;

  constructor(
    hatoConfigOrGetter: HatoConfig | (() => HatoConfig),
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    memoryStoreOrGetter: MemoryStore | null | (() => MemoryStore | null),
    providerStores?: readonly MemoryStore[],
  ) {
    this.getHatoConfig = toConfigGetter(hatoConfigOrGetter);
    this.getMemoryStore = toConfigGetter(memoryStoreOrGetter);
    if (providerStores) {
      for (const store of providerStores) {
        this.registerProviderStore(store);
      }
    }
    const initialStore = this.memoryStore;
    if (initialStore) {
      this.registerProviderStore(initialStore);
    }
    this.reloadPrompt();
  }

  private get hatoConfig(): HatoConfig {
    return this.getHatoConfig();
  }

  private get memoryStore(): MemoryStore | null {
    return this.getMemoryStore();
  }

  private storeRegistrationKey(provider: string, endpointKey?: string | null): string {
    const normalizedEndpoint = normalizeMemoryEndpointKey(endpointKey) ?? "";
    return `${provider.trim()}\0${normalizedEndpoint}`;
  }

  registerProviderStore(store: MemoryStore): void {
    this.providerStores.set(
      this.storeRegistrationKey(store.providerName, store.endpointKey),
      store,
    );
  }

  onConfigReloaded(): void {
    const activeStore = this.memoryStore;
    if (activeStore) {
      this.registerProviderStore(activeStore);
    }
    this.reloadPrompt();
  }

  private isStoreUsable(store: MemoryStore, provider: string): boolean {
    if (store.providerName !== provider) return false;
    if (store instanceof MemoryEchoStore && this.hatoConfig.memory.memoryecho?.enabled === false) {
      return false;
    }
    return store.isConfigured();
  }

  private resolveStoreForTarget(
    provider: string,
    expectedEndpointKey?: string | null,
  ): MemoryStore | null {
    const normalized = provider.trim();
    if (!normalized || normalized === "none") return null;

    const expectedKey = normalizeMemoryEndpointKey(expectedEndpointKey);

    if (expectedKey) {
      if (
        this.memoryStore &&
        normalizeMemoryEndpointKey(this.memoryStore.endpointKey) === expectedKey &&
        this.isStoreUsable(this.memoryStore, normalized)
      ) {
        return this.memoryStore;
      }

      const exact = this.providerStores.get(this.storeRegistrationKey(normalized, expectedKey));
      if (
        exact &&
        normalizeMemoryEndpointKey(exact.endpointKey) === expectedKey &&
        this.isStoreUsable(exact, normalized)
      ) {
        return exact;
      }

      for (const store of this.providerStores.values()) {
        if (
          normalizeMemoryEndpointKey(store.endpointKey) === expectedKey &&
          this.isStoreUsable(store, normalized)
        ) {
          return store;
        }
      }

      if (normalized === "memoryecho" && this.hatoConfig.memory.memoryecho?.enabled !== false) {
        const meCfg = resolveMemoryEchoConfig(this.hatoConfig);
        if (normalizeMemoryEndpointKey(meCfg.baseUrl) === expectedKey) {
          const cacheKey = this.storeRegistrationKey(normalized, expectedKey);
          const cached = this.fallbackStores.get(cacheKey);
          if (cached && this.isStoreUsable(cached, normalized)) {
            if (this.disposed) return null;
            return cached;
          }
          const fallback = new MemoryEchoStore({ ...meCfg, enabled: true }, this.proxyRouter, this.repo);
          if (fallback.isConfigured()) {
            if (this.disposed) {
              fallback.close();
              return null;
            }
            this.fallbackStores.set(cacheKey, fallback);
            return fallback;
          }
          return null;
        }
      }

      if (normalized === "hindsight" && Boolean(this.hatoConfig.memory.hindsight?.base_url?.trim())) {
        const hsCfg = resolveHindsightConfig(this.hatoConfig);
        if (normalizeMemoryEndpointKey(hsCfg.baseUrl) === expectedKey) {
          const cacheKey = this.storeRegistrationKey(normalized, expectedKey);
          const cached = this.fallbackStores.get(cacheKey);
          if (cached && this.isStoreUsable(cached, normalized)) {
            if (this.disposed) return null;
            return cached;
          }
          const fallback = new HindsightStore({ ...hsCfg, enabled: true }, this.proxyRouter, this.repo);
          if (fallback.isConfigured()) {
            if (this.disposed) {
              return null;
            }
            this.fallbackStores.set(cacheKey, fallback);
            return fallback;
          }
          return null;
        }
      }

      return null;
    }

    if (this.memoryStore && this.isStoreUsable(this.memoryStore, normalized)) {
      return this.memoryStore;
    }

    for (const store of this.providerStores.values()) {
      if (this.isStoreUsable(store, normalized)) {
        return store;
      }
    }

    if (normalized === "memoryecho" && this.hatoConfig.memory.memoryecho?.enabled !== false) {
      const meCfg = resolveMemoryEchoConfig(this.hatoConfig);
      const cacheKey = this.storeRegistrationKey(
        normalized,
        normalizeMemoryEndpointKey(meCfg.baseUrl),
      );
      const cached = this.fallbackStores.get(cacheKey);
      if (cached && this.isStoreUsable(cached, normalized)) {
        if (this.disposed) return null;
        return cached;
      }
      const fallback = new MemoryEchoStore({ ...meCfg, enabled: true }, this.proxyRouter, this.repo);
      if (fallback.isConfigured()) {
        if (this.disposed) {
          fallback.close();
          return null;
        }
        this.fallbackStores.set(cacheKey, fallback);
        return fallback;
      }
      return null;
    }

    if (normalized === "hindsight" && Boolean(this.hatoConfig.memory.hindsight?.base_url?.trim())) {
      const hsCfg = resolveHindsightConfig(this.hatoConfig);
      const cacheKey = this.storeRegistrationKey(
        normalized,
        normalizeMemoryEndpointKey(hsCfg.baseUrl),
      );
      const cached = this.fallbackStores.get(cacheKey);
      if (cached && this.isStoreUsable(cached, normalized)) {
        if (this.disposed) return null;
        return cached;
      }
      const fallback = new HindsightStore({ ...hsCfg, enabled: true }, this.proxyRouter, this.repo);
      if (fallback.isConfigured()) {
        if (this.disposed) {
          return null;
        }
        this.fallbackStores.set(cacheKey, fallback);
        return fallback;
      }
      return null;
    }

    return null;
  }

  /**
   * Select the target MemoryStore for a ledger record (shared by `/forget` and sync retries).
   * Records that already hold a remote `externalMemoryId` without endpoint provenance are
   * refused (`missing_provenance`) whenever the candidate store is endpoint-based, preventing
   * cross-instance overwrites or false-positive erases.
   */
  selectStoreForRecord(params: {
    provider: string;
    endpointKey: string | null | undefined;
    externalMemoryId: string | null | undefined;
  }): MemoryStoreSelection {
    const normalizedProvider = params.provider.trim();
    if (!normalizedProvider || normalizedProvider === "none") {
      return { status: "unavailable" };
    }

    const expectedKey = normalizeMemoryEndpointKey(params.endpointKey);
    const hasExternalId = Boolean(params.externalMemoryId?.trim());

    if (expectedKey) {
      const store = this.resolveStoreForTarget(normalizedProvider, expectedKey);
      if (!store || !store.isConfigured()) {
        return { status: "unavailable" };
      }
      const resolvedKey = normalizeMemoryEndpointKey(store.endpointKey);
      if (resolvedKey !== expectedKey) {
        return { status: "unavailable" };
      }
      return { status: "matched", store, verifiedOriginalEndpoint: true };
    }

    const candidate = this.resolveStoreForTarget(normalizedProvider, null);
    if (!candidate || !candidate.isConfigured()) {
      return { status: "unavailable" };
    }

    if (hasExternalId && normalizeMemoryEndpointKey(candidate.endpointKey)) {
      return { status: "missing_provenance" };
    }

    return { status: "matched", store: candidate, verifiedOriginalEndpoint: false };
  }

  reloadPrompt(): void {
    const promptPath = resolve(this.hatoConfig.paths.prompts_dir, "curator.md");
    if (existsSync(promptPath)) {
      this.curatorPrompt = readFileSync(promptPath, "utf8").trim() || DEFAULT_CURATOR_PROMPT;
    } else {
      this.curatorPrompt = DEFAULT_CURATOR_PROMPT;
    }
  }

  getCuratorConfig(): ResolvedMemoryCuratorConfig {
    return resolveMemoryCuratorConfig(this.hatoConfig);
  }

  isActive(): boolean {
    if (this.disposed) return false;
    return (
      this.getCuratorConfig().enabled &&
      Boolean(this.memoryStore && this.memoryStore.isConfigured())
    );
  }

  /**
   * Schedule idle extraction or trigger immediate batch extraction once pending messages
   * exceed `batch_message_threshold`.
   */
  recordInteraction(canonicalUserId: string): void {
    this.clearUserTimer(canonicalUserId);
    if (this.disposed || !this.isActive()) return;

    const cfg = this.getCuratorConfig();
    const pending = this.repo.listMessagesPendingRetain(canonicalUserId, cfg.batchMessageThreshold + 1);
    if (pending.length >= cfg.batchMessageThreshold) {
      void this.retainPending(canonicalUserId).catch((err) => {
        logWarn(
          "CURATOR",
          `batch retain failed for ${canonicalUserId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return;
    }

    const idleMs = Math.max(1, cfg.idleRetainAfterMinutes) * 60_000;
    const timer = setTimeout(() => {
      this.timers.delete(canonicalUserId);
      if (this.disposed) return;
      void this.retainPending(canonicalUserId).catch((err) => {
        logWarn(
          "CURATOR",
          `idle retain failed for ${canonicalUserId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, idleMs);
    timer.unref();
    this.timers.set(canonicalUserId, timer);
  }

  /**
   * Pre-compaction hook: guarantee messages leaving the hot zone have been distilled
   * and queued/synced before CompactionManager truncates them.
   */
  async retainBeforeCompaction(
    canonicalUserId: string,
    messagesToCompact: readonly RawMessageRecord[],
  ): Promise<RetainRunSummary> {
    if (this.disposed || messagesToCompact.length === 0 || !this.isActive()) {
      return emptySummary();
    }
    const cutoffMsg = messagesToCompact[messagesToCompact.length - 1]!;
    return this.runWithUserLock(canonicalUserId, () =>
      this.retainUpTo(canonicalUserId, {
        maxCreatedAt: cutoffMsg.createdAt,
        maxMsgId: cutoffMsg.id,
        includeDeniedRetries: false,
      }),
    );
  }

  /**
   * Flush all pending messages (and optionally retry previously failed/denied syncs).
   */
  async retainPending(
    canonicalUserId: string,
    opts?: { includeDeniedRetries?: boolean },
  ): Promise<RetainRunSummary> {
    if (this.disposed || !this.isActive()) {
      return emptySummary();
    }
    return this.runWithUserLock(canonicalUserId, () =>
      this.retainUpTo(canonicalUserId, {
        includeDeniedRetries: opts?.includeDeniedRetries ?? false,
      }),
    );
  }

  /**
   * Retry degraded/error (and optionally denied) memory sync records without re-running LLM extraction.
   */
  async retryPendingSyncs(
    canonicalUserId: string,
    opts?: { includeDenied?: boolean },
  ): Promise<Pick<RetainRunSummary, "retriedCount" | "syncedCount" | "degradedCount" | "deniedCount" | "errorCount" | "lastErrorCode" | "lastErrorMessage">> {
    if (this.disposed || !this.memoryStore || !this.memoryStore.isConfigured()) {
      return {
        retriedCount: 0,
        syncedCount: 0,
        degradedCount: 0,
        deniedCount: 0,
        errorCount: 0,
      };
    }
    return this.runWithUserLock(canonicalUserId, () =>
      this.retrySyncRecordsInternal(canonicalUserId, opts?.includeDenied ?? false),
    );
  }

  /**
   * Cascade forget matching memory records remotely (MemoryEcho `/messages/erase`) and locally in SQLite.
   */
  async forgetByQuery(canonicalUserId: string, query: string): Promise<ForgetRunSummary> {
    const trimmed = query.trim();
    if (!trimmed || this.disposed) {
      return emptyForgetSummary();
    }

    return this.runWithUserLock(canonicalUserId, async () => {
      if (this.disposed) return emptyForgetSummary();
      const matches = this.repo.searchMemorySyncRecords(canonicalUserId, trimmed, 50);
      return this.eraseMatchedRecords(canonicalUserId, matches);
    });
  }

  async forgetByRecordIds(canonicalUserId: string, recordIds: string[]): Promise<ForgetRunSummary> {
    const cleanIds = [...new Set(recordIds.map((id) => id.trim()).filter(Boolean))];
    if (cleanIds.length === 0 || this.disposed) {
      return emptyForgetSummary();
    }

    return this.runWithUserLock(canonicalUserId, async () => {
      if (this.disposed) return emptyForgetSummary();
      const matches = this.repo.getMemorySyncRecordsByIds(canonicalUserId, cleanIds);
      return this.eraseMatchedRecords(canonicalUserId, matches);
    });
  }

  private async eraseMatchedRecords(
    canonicalUserId: string,
    matches: MemorySyncRecordView[],
  ): Promise<ForgetRunSummary> {
    const targetMatches = matches.filter(
      (m): m is MemorySyncRecordView & { bank: "persona" | "tech" } =>
        m.bank === "persona" || m.bank === "tech",
    );
    if (targetMatches.length === 0) {
      return emptyForgetSummary();
    }

    const summary: ForgetRunSummary = {
      matchedCount: targetMatches.length,
      erasedLocalCount: 0,
      erasedRemoteCount: 0,
      alreadyErasedCount: 0,
      missingRemoteCount: 0,
      unmappedCount: 0,
      failedCount: 0,
      errors: [],
      matchedContents: targetMatches.map((m) => m.content),
    };

    interface TrackedRemoteRef {
      groupKey: string;
      rawRef: MemoryRemoteRef;
      externalMemoryId: string;
    }

    const localIdsToErase: string[] = [];
    const syncedMissingExternalId: MemorySyncRecordView[] = [];
    const recordRemoteRefs = new Map<string, { rec: MemorySyncRecordView; refs: TrackedRemoteRef[] }>();
    const groups = new Map<
      string,
      {
        key: string;
        provider: string;
        endpointKey: string | null;
        bank: "persona" | "tech";
        vaultId: string | null;
        remoteIds: Set<string>;
        recordIds: Set<string>;
      }
    >();

    for (const rec of targetMatches) {
      let rawRefs = this.repo.getMemoryRecordRemoteRefs(rec.id);
      if (rawRefs.length === 0 && rec.externalMemoryId?.trim()) {
        rawRefs = [
          {
            endpointKey: this.repo.getMemoryRecordEndpoint(rec.id),
            vaultId: rec.vaultId?.trim() || null,
            externalMemoryId: rec.externalMemoryId.trim(),
          },
        ];
      }

      if (rawRefs.length === 0) {
        if (rec.status === "synced") {
          syncedMissingExternalId.push(rec);
          summary.unmappedCount++;
          summary.failedCount++;
          continue;
        }
        localIdsToErase.push(rec.id);
        continue;
      }

      const provider = rec.provider?.trim() || "memoryecho";
      const tracked: TrackedRemoteRef[] = [];
      for (const ref of rawRefs) {
        const extId = ref.externalMemoryId.trim();
        if (!extId) continue;
        const endpointKey = normalizeMemoryEndpointKey(ref.endpointKey) ?? null;
        const vaultId =
          ref.vaultId?.trim() ||
          (extId === rec.externalMemoryId ? rec.vaultId?.trim() : undefined) ||
          null;
        const groupKey = `${provider}\0${endpointKey ?? ""}\0${rec.bank}\0${vaultId ?? ""}`;
        let group = groups.get(groupKey);
        if (!group) {
          group = {
            key: groupKey,
            provider,
            endpointKey,
            bank: rec.bank,
            vaultId,
            remoteIds: new Set<string>(),
            recordIds: new Set<string>(),
          };
          groups.set(groupKey, group);
        }
        group.remoteIds.add(extId);
        group.recordIds.add(rec.id);
        tracked.push({
          groupKey,
          rawRef: {
            endpointKey: ref.endpointKey ?? endpointKey,
            vaultId,
            externalMemoryId: extId,
          },
          externalMemoryId: extId,
        });
      }

      if (tracked.length === 0) {
        if (rec.status === "synced") {
          syncedMissingExternalId.push(rec);
          summary.unmappedCount++;
          summary.failedCount++;
        } else {
          localIdsToErase.push(rec.id);
        }
        continue;
      }

      recordRemoteRefs.set(rec.id, { rec, refs: tracked });
    }

    if (syncedMissingExternalId.length > 0) {
      summary.errors.push(
        `有 ${syncedMissingExternalId.length} 条已同步记录缺少 externalMemoryId，无法定位远程记忆进行删除（已保留本地台账以便后续排查或重试）`,
      );
    }

    type GroupOutcome =
      | { status: "selection_failed" }
      | {
          status: "executed";
          ok: boolean;
          erasedSet: Set<string>;
          alreadyErasedSet: Set<string>;
          missingSet: Set<string>;
          unmappedSet: Set<string>;
          derivedCleanupFailed: boolean;
          errorMessage?: string;
        };

    const groupOutcomes = new Map<string, GroupOutcome>();

    for (const group of groups.values()) {
      if (this.disposed) {
        groupOutcomes.set(group.key, { status: "selection_failed" });
        summary.errors.push("MemoryCurator 已关闭，已保留未确认删除的记忆记录以便后续重试");
        continue;
      }

      const sampleExtId = group.remoteIds.values().next().value ?? null;
      const selection = this.selectStoreForRecord({
        provider: group.provider,
        endpointKey: group.endpointKey,
        externalMemoryId: sampleExtId,
      });
      if (selection.status === "missing_provenance") {
        groupOutcomes.set(group.key, { status: "selection_failed" });
        const vaultLabel = group.vaultId ? ` (vault=${group.vaultId})` : "";
        summary.errors.push(
          `记忆提供商 ${group.provider}${vaultLabel} 的 ${group.recordIds.size} 条记录缺少原始服务端点记录（可能来自升级前），无法确认归属实例；请先运行 scripts/backfill-memory-endpoints.ts 回填端点映射后再删除`,
        );
        continue;
      }
      if (selection.status !== "matched") {
        groupOutcomes.set(group.key, { status: "selection_failed" });
        const endpointLabel = group.endpointKey ? ` @ ${group.endpointKey}` : "";
        const vaultLabel = group.vaultId ? ` (vault=${group.vaultId})` : "";
        summary.errors.push(
          `原记忆提供商 ${group.provider}${endpointLabel}${vaultLabel} 当前不可用或与当前配置地址不一致，无法从远程 ${group.bank} 库删除 ${group.recordIds.size} 条记录，请恢复原配置后重试`,
        );
        continue;
      }

      const eraseRes = await selection.store.erase(canonicalUserId, {
        bank: group.bank,
        vaultId: group.vaultId,
        memoryIds: [...group.remoteIds],
      });

      const erasedSet = new Set(eraseRes.erased);
      const alreadyErasedSet = new Set(eraseRes.alreadyErased);
      const missingSet = new Set(eraseRes.missing);
      const unmappedSet = new Set(eraseRes.unmapped);

      groupOutcomes.set(group.key, {
        status: "executed",
        ok: eraseRes.ok,
        erasedSet,
        alreadyErasedSet,
        missingSet,
        unmappedSet,
        derivedCleanupFailed: eraseRes.derivedCleanupFailed,
        errorMessage: eraseRes.errorMessage,
      });

      for (const extId of group.remoteIds) {
        if (unmappedSet.has(extId)) {
          summary.unmappedCount++;
        } else if (!eraseRes.derivedCleanupFailed) {
          if (erasedSet.has(extId)) {
            summary.erasedRemoteCount++;
          } else if (alreadyErasedSet.has(extId)) {
            summary.alreadyErasedCount++;
          } else if (missingSet.has(extId)) {
            summary.missingRemoteCount++;
          }
        }
      }

      if (eraseRes.derivedCleanupFailed) {
        summary.errors.push(
          eraseRes.errorMessage ??
            `远程 ${group.provider}/${group.bank} 衍生记忆清理未完成 (derivedCleanupFailed)，已保留本地台账以便重试`,
        );
      } else {
        const anyUnconfirmedInGroup = [...group.remoteIds].some(
          (extId) =>
            !erasedSet.has(extId) &&
            !alreadyErasedSet.has(extId) &&
            !(missingSet.has(extId) && !unmappedSet.has(extId)),
        );
        if (!eraseRes.ok || anyUnconfirmedInGroup) {
          summary.errors.push(
            eraseRes.errorMessage ?? `远程 ${group.provider}/${group.bank} 库删除失败`,
          );
        }
      }
    }

    for (const { rec, refs } of recordRemoteRefs.values()) {
      const confirmedRefs: MemoryRemoteRef[] = [];
      const remainingUnconfirmedRefs: MemoryRemoteRef[] = [];

      for (const tracked of refs) {
        const outcome = groupOutcomes.get(tracked.groupKey);
        if (!outcome || outcome.status !== "executed") {
          remainingUnconfirmedRefs.push(tracked.rawRef);
          continue;
        }
        if (outcome.derivedCleanupFailed) {
          remainingUnconfirmedRefs.push(tracked.rawRef);
          continue;
        }
        const extId = tracked.externalMemoryId;
        const confirmed =
          outcome.erasedSet.has(extId) ||
          outcome.alreadyErasedSet.has(extId) ||
          (outcome.missingSet.has(extId) && !outcome.unmappedSet.has(extId));
        if (confirmed) {
          confirmedRefs.push(tracked.rawRef);
        } else {
          remainingUnconfirmedRefs.push(tracked.rawRef);
        }
      }

      if (remainingUnconfirmedRefs.length === 0) {
        localIdsToErase.push(rec.id);
      } else {
        summary.failedCount++;
        if (confirmedRefs.length > 0) {
          this.repo.replaceMemoryRecordRemoteRefs(rec.id, remainingUnconfirmedRefs);
        }
      }
    }

    if (localIdsToErase.length > 0) {
      this.repo.markMemoryRecordsErased(localIdsToErase);
      summary.erasedLocalCount = localIdsToErase.length;
    }

    return summary;
  }

  private collectAllStores(): Set<MemoryStore> {
    const stores = new Set<MemoryStore>();
    if (this.memoryStore) stores.add(this.memoryStore);
    for (const store of this.providerStores.values()) {
      stores.add(store);
    }
    for (const store of this.fallbackStores.values()) {
      stores.add(store);
    }
    return stores;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.disposed = true;
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort();
    }
    for (const key of [...this.timers.keys()]) {
      this.clearUserTimer(key);
    }

    for (const store of this.collectAllStores()) {
      try {
        store.beginShutdown?.();
      } catch {
        // Ignore store beginShutdown errors on shutdown
      }
    }

    const closeAllStores = () => {
      for (const store of this.collectAllStores()) {
        if (this.closedStores.has(store)) continue;
        this.closedStores.add(store);
        try {
          store.close?.();
        } catch {
          // Ignore store cleanup errors on shutdown
        }
      }
    };

    const snapshot = [...this.inflightTasks, ...this.userLocks.values()];
    if (snapshot.length === 0) {
      closeAllStores();
      this.disposePromise = Promise.resolve();
      return this.disposePromise;
    }

    this.disposePromise = (async () => {
      while (this.inflightTasks.size > 0 || this.userLocks.size > 0) {
        await Promise.allSettled([...this.inflightTasks, ...this.userLocks.values()]);
      }
      closeAllStores();
    })();

    return this.disposePromise;
  }

  private clearUserTimer(canonicalUserId: string): void {
    const timer = this.timers.get(canonicalUserId);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(canonicalUserId);
  }

  private runWithUserLock<T>(canonicalUserId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.userLocks.get(canonicalUserId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.inflightTasks.add(tail);
    this.userLocks.set(canonicalUserId, tail);
    void tail.finally(() => {
      this.inflightTasks.delete(tail);
      if (this.userLocks.get(canonicalUserId) === tail) {
        this.userLocks.delete(canonicalUserId);
      }
    });
    return next;
  }

  private async retainUpTo(
    canonicalUserId: string,
    opts: { maxCreatedAt?: number; maxMsgId?: string; includeDeniedRetries: boolean },
  ): Promise<RetainRunSummary> {
    const summary = emptySummary();
    if (this.disposed) {
      return summary;
    }
    const activeStore = this.memoryStore;
    if (!activeStore || !activeStore.isConfigured()) {
      return summary;
    }

    const retried = await this.retrySyncRecordsInternal(canonicalUserId, opts.includeDeniedRetries);
    summary.retriedCount = retried.retriedCount;
    summary.syncedCount += retried.syncedCount;
    summary.degradedCount += retried.degradedCount;
    summary.deniedCount += retried.deniedCount;
    summary.errorCount += retried.errorCount;
    summary.lastErrorCode = retried.lastErrorCode;
    summary.lastErrorMessage = retried.lastErrorMessage;

    if (this.disposed) {
      return summary;
    }

    const cfg = this.getCuratorConfig();
    let pending = this.repo.listMessagesPendingRetain(canonicalUserId, 200);
    if (opts.maxCreatedAt !== undefined && opts.maxMsgId !== undefined) {
      pending = pending.filter(
        (m) =>
          m.createdAt < opts.maxCreatedAt! ||
          (m.createdAt === opts.maxCreatedAt! && m.id <= opts.maxMsgId!),
      );
    }
    if (pending.length === 0) return summary;

    const chunkSize = Math.max(2, cfg.maxBatchMessages);
    for (let i = 0; i < pending.length; i += chunkSize) {
      if (this.disposed) break;
      const chunk = pending.slice(i, i + chunkSize);
      const lastMsg = chunk[chunk.length - 1]!;
      const hasUserOrEvent = chunk.some(
        (m) => (m.role === "user" || m.role === "executed_event") && m.content.trim().length > 0,
      );

      if (!hasUserOrEvent) {
        this.repo.markRetainedUntil(canonicalUserId, lastMsg.id);
        summary.processedMessages += chunk.length;
        continue;
      }

      let extracted: CuratorExtractionOutput;
      try {
        extracted = await this.extractMemoriesWithCuratorLlm(canonicalUserId, chunk);
      } catch (err) {
        if (this.disposed) break;
        const msg = err instanceof Error ? err.message : String(err);
        logWarn("CURATOR", `extraction LLM call failed for ${canonicalUserId}: ${msg}`);
        summary.errorCount++;
        summary.lastErrorMessage = msg;
        break;
      }

      if (this.disposed) break;

      const sourceMsgIds = chunk.map((m) => m.id);
      const fallbackStamp = formatFullDateTime(lastMsg.createdAt, this.getEffectiveTimezone(canonicalUserId));
      let stoppedByDispose = false;

      const persistBankItems = async (bank: MemorySyncBank, items: CuratorFactItem[]) => {
        for (const item of items) {
          if (this.disposed) {
            stoppedByDispose = true;
            break;
          }
          const formatted = formatDistilledMemory(item, fallbackStamp);

          const storeForItem = activeStore;
          const retainEndpointKey = storeForItem.endpointKey ?? null;
          const res = await storeForItem.retain(canonicalUserId, {
            bank,
            role: "user",
            content: formatted,
          });

          if (this.disposed && !res.ok && !res.externalMemoryId) {
            stoppedByDispose = true;
            break;
          }

          summary.extractedCount++;

          this.repo.insertMemorySyncRecord({
            canonicalUserId,
            provider: storeForItem.providerName,
            bank,
            vaultId: res.vaultId ?? null,
            sourceMsgIds,
            content: formatted,
            externalMemoryId: res.externalMemoryId ?? null,
            status: res.status,
            errorCode: res.errorCode ?? null,
            errorMessage: res.errorMessage ?? null,
            endpointKey: retainEndpointKey,
          });

          if (res.status === "synced") summary.syncedCount++;
          else if (res.status === "degraded") summary.degradedCount++;
          else if (res.status === "denied") summary.deniedCount++;
          else summary.errorCount++;

          if (res.errorCode) summary.lastErrorCode = res.errorCode;
          if (res.errorMessage) summary.lastErrorMessage = res.errorMessage;
        }
      };

      await persistBankItems("persona", extracted.persona);
      if (!stoppedByDispose) {
        await persistBankItems("tech", extracted.tech);
      }

      if (stoppedByDispose) {
        break;
      }

      if (extracted.openLoops && extracted.openLoops.length > 0) {
        const tz = this.getEffectiveTimezone(canonicalUserId);
        const recentTickets = this.repo.listTickets(canonicalUserId, 20);
        const existingPending = new Set(
          this.repo
            .listOpenLoops(canonicalUserId, 50)
            .filter((l) => l.status === "pending")
            .map((l) => l.content.trim().toLowerCase()),
        );
        const staleCutoff = Date.now() - 12 * 3600 * 1000;
        for (const loop of extracted.openLoops) {
          if (!loop.dueAt) continue;
          if (isBackgroundTicketOpenLoop(loop.content, recentTickets)) continue;
          const dueMs = parseLocalDateTimeToEpochMs(loop.dueAt, tz, 9, 30);
          if (dueMs === null || dueMs < staleCutoff) continue;
          const key = loop.content.trim().toLowerCase();
          if (!key || existingPending.has(key)) continue;
          existingPending.add(key);
          this.repo.createOpenLoop({
            canonicalUserId,
            content: loop.content,
            dueAt: dueMs,
            notifyChannel: "default",
            sourceMsgId: lastMsg.id,
          });
        }
      }

      this.repo.markRetainedUntil(canonicalUserId, lastMsg.id);
      summary.processedMessages += chunk.length;
    }

    if (summary.processedMessages > 0 || summary.extractedCount > 0) {
      logInfo(
        "CURATOR",
        `retained ${summary.processedMessages} msgs -> extracted=${summary.extractedCount}, synced=${summary.syncedCount}, degraded=${summary.degradedCount}, denied=${summary.deniedCount}`,
      );
    }

    return summary;
  }

  private async retrySyncRecordsInternal(
    canonicalUserId: string,
    includeDenied: boolean,
  ): Promise<Pick<RetainRunSummary, "retriedCount" | "syncedCount" | "degradedCount" | "deniedCount" | "errorCount" | "lastErrorCode" | "lastErrorMessage">> {
    const out = {
      retriedCount: 0,
      syncedCount: 0,
      degradedCount: 0,
      deniedCount: 0,
      errorCount: 0,
      lastErrorCode: undefined as string | undefined,
      lastErrorMessage: undefined as string | undefined,
    };

    if (this.disposed) {
      return out;
    }

    const maxRetries = 40;
    const pageSize = 40;
    let cursor: { createdAt: number; id: string } | undefined =
      this.repo.getMemoryRetryCursor(canonicalUserId) ?? undefined;
    let wrappedAround = cursor === undefined;
    let lastVisitedCursor: { createdAt: number; id: string } | null = null;
    const visitedIds = new Set<string>();

    while (out.retriedCount < maxRetries) {
      if (this.disposed) {
        if (lastVisitedCursor) {
          this.repo.setMemoryRetryCursor(canonicalUserId, lastVisitedCursor);
        }
        break;
      }

      const retryables = this.repo.listRetryableMemorySyncRecords(canonicalUserId, {
        includeDenied,
        limit: pageSize,
        cursor,
      });
      if (retryables.length === 0) {
        if (cursor !== undefined && !wrappedAround) {
          wrappedAround = true;
          cursor = undefined;
          this.repo.setMemoryRetryCursor(canonicalUserId, null);
          continue;
        }
        this.repo.setMemoryRetryCursor(canonicalUserId, null);
        break;
      }

      let hitVisited = false;
      let stoppedByDispose = false;
      for (const rec of retryables) {
        if (this.disposed) {
          stoppedByDispose = true;
          break;
        }
        if (out.retriedCount >= maxRetries) break;
        if (visitedIds.has(rec.id)) {
          hitVisited = true;
          break;
        }
        visitedIds.add(rec.id);

        const expectedEndpoint = this.repo.getMemoryRecordEndpoint(rec.id);
        const selection = this.selectStoreForRecord({
          provider: rec.provider,
          endpointKey: expectedEndpoint,
          externalMemoryId: rec.externalMemoryId,
        });
        if (selection.status !== "matched") {
          lastVisitedCursor = { createdAt: rec.createdAt, id: rec.id };
          continue;
        }

        const targetStore = selection.store;
        const rawTargetEndpoint = targetStore.endpointKey;
        const res = await targetStore.retain(canonicalUserId, {
          bank: rec.bank,
          role: "user",
          content: rec.content,
          vaultId: rec.vaultId ?? undefined,
        });

        if (this.disposed && !res.ok && !res.externalMemoryId) {
          stoppedByDispose = true;
          break;
        }

        out.retriedCount++;
        lastVisitedCursor = { createdAt: rec.createdAt, id: rec.id };

        const hadExternalId = Boolean(rec.externalMemoryId?.trim());
        const expectedKey = normalizeMemoryEndpointKey(expectedEndpoint);
        const targetEndpointKey = normalizeMemoryEndpointKey(rawTargetEndpoint);
        const canUpdateRemoteBinding =
          !hadExternalId ||
          (selection.verifiedOriginalEndpoint &&
            Boolean(expectedKey) &&
            expectedKey === targetEndpointKey);

        this.repo.updateMemorySyncRecord(rec.id, {
          vaultId: res.vaultId ?? rec.vaultId,
          externalMemoryId: canUpdateRemoteBinding
            ? (res.externalMemoryId ?? rec.externalMemoryId)
            : rec.externalMemoryId,
          status: res.status,
          errorCode: res.errorCode ?? null,
          errorMessage: res.errorMessage ?? null,
          ...(canUpdateRemoteBinding ? { endpointKey: rawTargetEndpoint ?? null } : {}),
        });

        if (res.status === "synced") out.syncedCount++;
        else if (res.status === "degraded") out.degradedCount++;
        else if (res.status === "denied") out.deniedCount++;
        else out.errorCount++;

        if (res.errorCode) out.lastErrorCode = res.errorCode;
        if (res.errorMessage) out.lastErrorMessage = res.errorMessage;
      }

      if (stoppedByDispose) {
        if (lastVisitedCursor) {
          this.repo.setMemoryRetryCursor(canonicalUserId, lastVisitedCursor);
        }
        break;
      }

      if (hitVisited) {
        this.repo.setMemoryRetryCursor(
          canonicalUserId,
          out.retriedCount >= maxRetries ? lastVisitedCursor : null,
        );
        break;
      }
      if (out.retriedCount >= maxRetries) {
        this.repo.setMemoryRetryCursor(canonicalUserId, lastVisitedCursor);
        break;
      }
      if (retryables.length < pageSize) {
        if (out.retriedCount === 0 && cursor !== undefined && !wrappedAround) {
          wrappedAround = true;
          cursor = undefined;
          this.repo.setMemoryRetryCursor(canonicalUserId, null);
          continue;
        }
        this.repo.setMemoryRetryCursor(canonicalUserId, null);
        break;
      }
      const last = retryables[retryables.length - 1]!;
      cursor = { createdAt: last.createdAt, id: last.id };
    }

    return out;
  }

  private async extractMemoriesWithCuratorLlm(
    canonicalUserId: string,
    messages: readonly RawMessageRecord[],
  ): Promise<CuratorExtractionOutput> {
    const resolved = this.modelRegistry.resolveSlot("curator");
    const tz = this.getEffectiveTimezone(canonicalUserId);

    const transcriptLines = messages
      .map((msg) => {
        const stamp = formatFullDateTime(msg.createdAt, tz);
        const roleTag =
          msg.role === "user"
            ? "USER"
            : msg.role === "assistant"
              ? "CHAT_RELAY"
              : "EVENT";

        let replyPrefix = "";
        if (msg.replyToId) {
          const ref = this.repo.findMessageByPlatformId(msg.channel, msg.replyToId);
          if (ref) {
            const preview = stripErrorInterruptionNotices(ref.content)
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 100);
            if (preview) {
              replyPrefix = `[引用 ${ref.role === "assistant" ? "CHAT_RELAY" : "USER"}: "${preview}"] `;
            }
          }
        }

        const attachmentNotes = msg.attachments
          .map((att) =>
            att.summary
              ? `[附件 ${att.kind}: ${att.summary}]`
              : `[附件 ${att.kind}${att.filename ? `: ${att.filename}` : ""}]`,
          )
          .join(" ");

        const cleanedContent =
          msg.role === "assistant" ? stripErrorInterruptionNotices(msg.content) : msg.content.trim();

        const body = [replyPrefix, cleanedContent, attachmentNotes]
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();

        if (!body) {
          return null;
        }
        return `[${stamp}] [${roleTag}] ${body}`;
      })
      .filter((line): line is string => line !== null);

    const llmMessages: Message[] = [
      {
        role: "user",
        content: `请根据以下对话日志提取长期记忆并分流：\n\n${transcriptLines.join("\n")}`,
        timestamp: Date.now(),
      },
    ];

    const apiKey = this.modelRegistry.resolveApiKeyForProvider(resolved.providerSlug);
    const scopedFetch = this.proxyRouter.createScopedFetch(`llm-calling.${resolved.providerSlug}`);

    const callStartPerf = performance.now();
    let firstDeltaPerf: number | null = null;
    const thinkingLevel = this.modelRegistry.resolveSlotThinkingLevel("curator");
    const baseCuratorSnapshot = [
      `curator_messages: ${messages.length}`,
      `timezone: ${tz}`,
      "",
      "--- 待提炼对话日志 ---",
      ...transcriptLines,
    ].join("\n");

    let result;
    try {
      result = await this.proxyRouter.runWithScope(`llm-calling.${resolved.providerSlug}`, async () => {
        const stream = streamSimpleWithRetry(
          () =>
            this.modelRegistry.models.streamSimple(
              resolved.model,
              { systemPrompt: this.curatorPrompt, messages: llmMessages },
              {
                apiKey,
                sessionId: `${canonicalUserId}:curator`,
                disableContinuation: true,
                signal: this.disposeController.signal,
                ...(supportsCustomFetchOption(resolved.model.api) ? { fetch: scopedFetch } : {}),
                reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
              },
            ),
          {
            model: resolved.model,
            slot: "CURATOR",
            signal: this.disposeController.signal,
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
      if (!this.disposed) {
        const latencyMs = Math.max(1, Math.round(performance.now() - callStartPerf));
        try {
          this.repo.insertTurnTrace({
            canonicalUserId,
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
            userPreview: `[记忆提炼] 分析 ${messages.length} 条日志`,
            recalledIds: [],
            timeCardText: `${baseCuratorSnapshot}\n[error] ${summarizeError(err)}`,
            toolCalls: [],
            steps: buildFailedTraceSteps([], err),
            latencyMs,
          });
        } catch {
          // Ignore trace DB error
        }
      }
      throw err;
    }

    if (this.disposed) {
      throw new Error("MemoryCurator 已关闭");
    }

    const nowPerf = performance.now();
    const latencyMs = Math.max(1, Math.round(nowPerf - callStartPerf));
    const ttftMs =
      firstDeltaPerf !== null ? Math.max(0, Math.round(firstDeltaPerf - callStartPerf)) : latencyMs;
    const decodeMs =
      firstDeltaPerf !== null ? Math.max(1, nowPerf - firstDeltaPerf) : undefined;

    console.log(
      formatLlmTelemetryLog({
        slot: "curator",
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
        const errMsg = result.errorMessage || "Curator extraction LLM failed";
        try {
          this.repo.insertTurnTrace({
            canonicalUserId,
            slot: "curator",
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
            userPreview: `[记忆提炼] 分析 ${messages.length} 条日志`,
            recalledIds: [],
            timeCardText: `${baseCuratorSnapshot}\n[error] ${summarizeError(errMsg)}`,
            toolCalls: [],
            steps: buildFailedTraceSteps([result], errMsg),
            latencyMs,
          });
        } catch {
          // Ignore trace DB error
        }
      }
      throw new Error(result.errorMessage || "Curator extraction LLM failed");
    }

    this.repo.insertTurnTrace({
      canonicalUserId,
      slot: "curator",
      provider: resolved.providerSlug,
      modelId: result.model,
      api: String(result.api),
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      cacheReadTokens: result.usage.cacheRead,
      cacheWriteTokens: result.usage.cacheWrite,
      cacheHitRate: metrics.cacheHitRate,
      ttftMs,
      tps: metrics.decodeTps,
      userPreview: `[记忆提炼] 分析 ${messages.length} 条日志`,
      recalledIds: [],
      timeCardText: baseCuratorSnapshot,
      toolCalls: [],
      steps: extractTraceSteps([result]),
      latencyMs,
    });

    const rawText = result.content
      .filter((b): b is Extract<(typeof result.content)[number], { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();

    return parseCuratorExtractionJson(rawText);
  }

  private getEffectiveTimezone(canonicalUserId: string): string {
    const override = this.repo.getActiveScheduleOverride(canonicalUserId, Date.now());
    return override?.tempTimezone || this.hatoConfig.owner.timezone;
  }
}

export function parseCuratorExtractionJson(rawText: string): CuratorExtractionOutput {
  const cleaned = stripCodeFence(rawText.trim());
  const jsonText = extractFirstJsonObject(cleaned);
  if (!jsonText) {
    throw new Error("Curator 输出未包含合法 JSON 对象");
  }

  const parsed = JSON.parse(jsonText) as {
    persona?: unknown;
    tech?: unknown;
    open_loops?: unknown;
  };

  return {
    persona: normalizeFactList(parsed.persona),
    tech: normalizeFactList(parsed.tech),
    openLoops: normalizeOpenLoopList(parsed.open_loops),
  };
}

function normalizeOpenLoopList(raw: unknown): CuratorOpenLoopItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CuratorOpenLoopItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { content?: unknown; due_at?: unknown };
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    const dueAt = typeof rec.due_at === "string" ? rec.due_at.trim() : "";
    if (!content || !dueAt) continue;
    const key = content.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ content, dueAt });
  }
  return out;
}

function normalizeFactList(raw: unknown): CuratorFactItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CuratorFactItem[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    let fact = "";
    let occurredAt: string | undefined;

    if (typeof item === "string") {
      fact = item.trim();
    } else if (item && typeof item === "object") {
      const rec = item as { fact?: unknown; content?: unknown; occurred_at?: unknown };
      if (typeof rec.fact === "string") fact = rec.fact.trim();
      else if (typeof rec.content === "string") fact = rec.content.trim();
      if (typeof rec.occurred_at === "string" && rec.occurred_at.trim()) {
        occurredAt = rec.occurred_at.trim();
      }
    }

    if (!fact) continue;
    const dedupeKey = fact.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ fact, occurredAt });
  }

  return out;
}

function formatDistilledMemory(item: CuratorFactItem, fallbackStamp: string): string {
  const stamp = item.occurredAt || fallbackStamp;
  if (/^\[\d{4}-\d{2}-\d{2}/.test(item.fact)) {
    return item.fact;
  }
  return `[${stamp}] ${item.fact}`;
}

function formatFullDateTime(tsMs: number, timeZone: string): string {
  const local = formatLocalDateTime(tsMs, timeZone);
  return `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")} ${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
}

function stripCodeFence(text: string): string {
  const match = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1]!.trim() : text;
}

function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

function emptySummary(): RetainRunSummary {
  return {
    processedMessages: 0,
    extractedCount: 0,
    syncedCount: 0,
    degradedCount: 0,
    deniedCount: 0,
    errorCount: 0,
    retriedCount: 0,
  };
}

function emptyForgetSummary(): ForgetRunSummary {
  return {
    matchedCount: 0,
    erasedLocalCount: 0,
    erasedRemoteCount: 0,
    alreadyErasedCount: 0,
    missingRemoteCount: 0,
    unmappedCount: 0,
    failedCount: 0,
    errors: [],
    matchedContents: [],
  };
}
