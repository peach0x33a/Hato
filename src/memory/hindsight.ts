import { toConfigGetter, type ResolvedHindsightConfig } from "../config/app.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { getOptionalSecret } from "../config/secrets.js";
import type { HatoRepository, MemorySyncBank } from "../db/repo.js";
import { logWarn } from "../utils/logger.js";
import {
  normalizeMemoryEndpointKey,
  type MemoryEraseResult,
  type MemoryRecallItem,
  type MemoryRecallResult,
  type MemoryRetainInput,
  type MemoryRetainResult,
  type MemoryStore,
  type MemoryVaultInfo,
} from "./store.js";

const HINDSIGHT_PROXY_SCOPE = "memory.hindsight";

function sanitizeBankSegment(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]+/g, "_") || "default";
}

/**
 * Hindsight REST API (`http://127.0.0.1:8888`) `MemoryStore` implementation.
 * Uses `/v1/default/banks/{bank_id}/memories` for retain/erase and `/memories/recall`
 * for semantic retrieval, with graceful SQLite fallback when the service is unreachable.
 */
export class HindsightStore implements MemoryStore {
  readonly providerName = "hindsight";
  private readonly ensuredBanks = new Set<string>();
  private readonly getConfig: () => ResolvedHindsightConfig;
  private readonly pinnedEndpointKey: string | undefined;
  private pinnedConfig: ResolvedHindsightConfig;
  private boundApiKey: string | undefined;

  get endpointKey(): string | undefined {
    return this.pinnedEndpointKey;
  }

  constructor(
    configOrGetter: ResolvedHindsightConfig | (() => ResolvedHindsightConfig),
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    private readonly apiKeyOverride?: string,
  ) {
    this.getConfig = toConfigGetter(configOrGetter);
    const initial = this.getConfig();
    this.pinnedConfig = initial;
    this.pinnedEndpointKey = normalizeMemoryEndpointKey(initial.baseUrl);
    this.boundApiKey = this.resolveApiKey(initial);
  }

  private get config(): ResolvedHindsightConfig {
    const latest = this.getConfig();
    return normalizeMemoryEndpointKey(latest.baseUrl) === this.pinnedEndpointKey
      ? latest
      : this.pinnedConfig;
  }

  onConfigReloaded(): void {
    const latest = this.getConfig();
    if (normalizeMemoryEndpointKey(latest.baseUrl) === this.pinnedEndpointKey) {
      this.pinnedConfig = latest;
      this.boundApiKey = this.resolveApiKey(latest);
      this.ensuredBanks.clear();
    }
  }

  private resolveApiKey(cfg: ResolvedHindsightConfig): string | undefined {
    if (this.apiKeyOverride?.trim()) return this.apiKeyOverride.trim();
    return getOptionalSecret(cfg.apiKeyEnv);
  }

  private captureRequestTarget(): { baseUrl: string; apiKey: string | undefined; timeoutMs: number } {
    const cfg = this.config;
    return {
      baseUrl: cfg.baseUrl.trim().replace(/\/+$/, ""),
      apiKey: this.boundApiKey,
      timeoutMs: cfg.timeoutMs,
    };
  }

  isConfigured(): boolean {
    return this.config.enabled && Boolean(this.config.baseUrl.trim());
  }

  async resolveVaultId(
    canonicalUserId: string,
    bank: MemorySyncBank,
    opts?: { createIfMissing?: boolean },
  ): Promise<string | null> {
    if (!this.isConfigured()) return null;
    const target = this.captureRequestTarget();
    const baseBank = sanitizeBankSegment(this.config.banks[bank] || bank);
    const userSeg = sanitizeBankSegment(canonicalUserId);
    const bankId = `${baseBank}_${userSeg}`;

    if (opts?.createIfMissing && !this.ensuredBanks.has(bankId)) {
      const ok = await this.ensureBankExists(bankId, bank, target);
      if (ok) {
        this.ensuredBanks.add(bankId);
      }
    }
    return bankId;
  }

  async retain(canonicalUserId: string, input: MemoryRetainInput): Promise<MemoryRetainResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        status: "error",
        errorMessage: "Hindsight 记忆后端未启用",
      };
    }

    const target = this.captureRequestTarget();
    const bankId =
      input.vaultId?.trim() ||
      (await this.resolveVaultId(canonicalUserId, input.bank, { createIfMissing: true }));
    if (!bankId) {
      return {
        ok: false,
        status: "error",
        errorMessage: "无法解析 Hindsight bank_id",
      };
    }

    if (!this.ensuredBanks.has(bankId)) {
      const ok = await this.ensureBankExists(bankId, input.bank, target);
      if (ok) {
        this.ensuredBanks.add(bankId);
      }
    }

    const res = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(bankId)}/memories`,
      {
        items: [
          {
            content: input.content,
            metadata: {
              role: input.role,
              bank: input.bank,
              canonical_user_id: canonicalUserId,
            },
          },
        ],
        async: false,
      },
      target,
    );

    if (!res.ok) {
      return {
        ok: false,
        vaultId: bankId,
        status: res.status === 401 || res.status === 403 ? "denied" : "degraded",
        errorCode: `HTTP_${res.status || "NETWORK"}`,
        errorMessage: res.errorMessage ?? "Hindsight retain failed",
      };
    }

    const data = res.data ?? {};
    const externalId = extractRetainedMemoryId(data);
    return {
      ok: true,
      vaultId: bankId,
      externalMemoryId: externalId ?? undefined,
      status: "synced",
    };
  }

  async recall(
    canonicalUserId: string,
    params: { bank: MemorySyncBank; query: string; limit?: number; signal?: AbortSignal },
  ): Promise<MemoryRecallResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        fallbackMessages: this.buildLocalFallback(canonicalUserId, params.bank, params.query, params.limit ?? 6),
        errorMessage: "Hindsight 未启用",
      };
    }

    const target = this.captureRequestTarget();
    const bankId = await this.resolveVaultId(canonicalUserId, params.bank, { createIfMissing: false });
    if (!bankId) {
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        fallbackMessages: this.buildLocalFallback(canonicalUserId, params.bank, params.query, params.limit ?? 6),
      };
    }

    const limit = Math.max(1, params.limit ?? 6);
    const res = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/v1/default/banks/${encodeURIComponent(bankId)}/memories/recall`,
      {
        query: params.query,
        budget: "mid",
        max_tokens: limit * 256,
        top_k: limit,
      },
      target,
      params.signal,
    );

    if (!res.ok) {
      logWarn("HINDSIGHT", `recall degraded (${params.bank}): ${res.errorMessage ?? res.status}`);
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        fallbackMessages: this.buildLocalFallback(canonicalUserId, params.bank, params.query, limit),
        errorCode: `HTTP_${res.status || "NETWORK"}`,
        errorMessage: res.errorMessage,
      };
    }

    const rawResults = Array.isArray(res.data?.results)
      ? res.data.results
      : Array.isArray(res.data?.items)
        ? res.data.items
        : [];
    const items: MemoryRecallItem[] = [];
    for (const raw of rawResults) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const content =
        typeof rec.text === "string"
          ? rec.text.trim()
          : typeof rec.content === "string"
            ? rec.content.trim()
            : "";
      if (!content) continue;
      const id = typeof rec.id === "string" && rec.id ? rec.id : `hs_${items.length}`;
      const score =
        typeof rec.score === "number"
          ? rec.score
          : typeof rec.weight === "number"
            ? rec.weight
            : undefined;
      const createdAt =
        typeof rec.occurred_start === "string"
          ? rec.occurred_start
          : typeof rec.created_at === "string"
            ? rec.created_at
            : undefined;
      const metadata =
        rec.metadata && typeof rec.metadata === "object"
          ? (rec.metadata as Record<string, unknown>)
          : null;
      items.push({
        id,
        bank: params.bank,
        content,
        role: typeof metadata?.role === "string" ? metadata.role : undefined,
        score,
        createdAt,
        metadata,
      });
      if (items.length >= limit) break;
    }

    return {
      ok: true,
      bank: params.bank,
      items,
      degraded: false,
    };
  }

  async erase(
    canonicalUserId: string,
    params: { bank: MemorySyncBank; memoryIds: string[]; vaultId?: string | null },
  ): Promise<MemoryEraseResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: params.memoryIds,
        derivedCleanupFailed: false,
        errorMessage: "Hindsight 未启用",
      };
    }

    const target = this.captureRequestTarget();
    const bankId =
      params.vaultId?.trim() ||
      (await this.resolveVaultId(canonicalUserId, params.bank, { createIfMissing: false }));
    if (!bankId) {
      return {
        ok: false,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: params.memoryIds,
        derivedCleanupFailed: false,
        errorMessage: "Hindsight bank_id 解析失败",
      };
    }

    const erased: string[] = [];
    const alreadyErased: string[] = [];
    const missing: string[] = [];
    const unmapped: string[] = [];

    for (const id of params.memoryIds) {
      const res = await this.requestJson<Record<string, unknown>>(
        "DELETE",
        `/v1/default/banks/${encodeURIComponent(bankId)}/memories/${encodeURIComponent(id)}`,
        undefined,
        target,
      );
      if (res.ok) {
        erased.push(id);
      } else if (res.status === 404) {
        alreadyErased.push(id);
      } else {
        unmapped.push(id);
      }
    }

    return {
      ok: unmapped.length === 0,
      erased,
      alreadyErased,
      missing,
      unmapped,
      derivedCleanupFailed: false,
      ...(unmapped.length > 0 ? { errorMessage: "部分 Hindsight 记忆删除失败" } : {}),
    };
  }

  async listVaults(): Promise<MemoryVaultInfo[]> {
    if (!this.isConfigured()) return [];
    const target = this.captureRequestTarget();
    const res = await this.requestJson<Record<string, unknown>>(
      "GET",
      "/v1/default/banks",
      undefined,
      target,
    );
    if (!res.ok || !res.data) return [];
    const banks = Array.isArray(res.data.banks)
      ? res.data.banks
      : Array.isArray(res.data)
        ? (res.data as unknown[])
        : [];
    return banks
      .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
      .map((b) => ({
        id: String(b.bank_id ?? b.id ?? ""),
        name: String(b.name ?? b.bank_id ?? ""),
        description: typeof b.mission === "string" ? b.mission : null,
        vaultType: "hindsight",
        memoryCount: Number(b.memory_count ?? 0),
        storageBytes: 0,
        createdAt: typeof b.created_at === "string" ? b.created_at : "",
        updatedAt: typeof b.updated_at === "string" ? b.updated_at : "",
      }))
      .filter((v) => v.id);
  }

  private async ensureBankExists(
    bankId: string,
    bank: MemorySyncBank,
    target: { baseUrl: string; apiKey: string | undefined; timeoutMs: number },
  ): Promise<boolean> {
    const res = await this.requestJson<Record<string, unknown>>(
      "PUT",
      `/v1/default/banks/${encodeURIComponent(bankId)}`,
      {
        name: `hato-${bank}`,
        mission:
          bank === "persona"
            ? "Personal companion facts, preferences, and life events."
            : bank === "tech"
              ? "Technical environment, workflows, and engineering preferences."
              : "Index of Hato's notebook entries (reusable notes and images) with entry IDs, titles, summaries, and reasons for saving.",
      },
      target,
    );
    return res.ok;
  }

  private buildLocalFallback(
    canonicalUserId: string,
    bank: MemorySyncBank,
    query: string,
    limit: number,
  ): MemoryRecallItem[] {
    const tokens = tokenizeFallbackQuery(query);
    const rows = this.repo.listMemorySyncRecords(canonicalUserId, {
      bank,
      includeErased: false,
      limit: 60,
    });
    const scored = rows
      .map((r) => {
        const lower = r.content.toLowerCase();
        const hits = tokens.reduce((acc, tok) => (lower.includes(tok) ? acc + 1 : acc), 0);
        return { row: r, hits };
      })
      .filter((x) => tokens.length === 0 || x.hits > 0)
      .sort((a, b) => b.hits - a.hits || b.row.createdAt - a.row.createdAt)
      .slice(0, limit);

    return scored.map(({ row }) => ({
      id: row.externalMemoryId || row.id,
      bank,
      content: row.content,
      createdAt: new Date(row.createdAt).toISOString(),
    }));
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    target?: { baseUrl: string; apiKey: string | undefined; timeoutMs: number },
    externalSignal?: AbortSignal,
  ): Promise<{ ok: boolean; status: number; data?: T; errorMessage?: string }> {
    const snapshot = target ?? this.captureRequestTarget();
    const url = `${snapshot.baseUrl}${path}`;
    const apiKey = snapshot.apiKey;
    const scopedFetch = this.proxyRouter.createScopedFetch(HINDSIGHT_PROXY_SCOPE);

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), snapshot.timeoutMs);
      const signal = externalSignal
        ? AbortSignal.any([controller.signal, externalSignal])
        : controller.signal;
      try {
        const res = await this.proxyRouter.runWithScope(HINDSIGHT_PROXY_SCOPE, () =>
          scopedFetch(url, {
            method,
            headers: {
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
              ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal,
          }),
        );
        const text = await res.text();
        let data: T | undefined;
        try {
          data = text ? (JSON.parse(text) as T) : undefined;
        } catch {
          data = undefined;
        }
        if (!res.ok) {
          const errObj = data as Record<string, unknown> | undefined;
          const msg =
            (typeof errObj?.detail === "string" && errObj.detail) ||
            (typeof errObj?.error === "string" && errObj.error) ||
            text.slice(0, 200) ||
            `HTTP ${res.status}`;
          return { ok: false, status: res.status, data, errorMessage: msg };
        }
        return { ok: true, status: res.status, data };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

function tokenizeFallbackQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (!normalized) return [];
  const out = new Set<string>();
  for (const part of normalized.split(/[\s,，。！？!?、;；:：()（）\[\]【】"'`]+/)) {
    if (part.length >= 2) {
      out.add(part);
    }
    const cjkRuns = part.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i++) {
        out.add(run.slice(i, i + 2));
      }
    }
  }
  return [...out];
}

function extractRetainedMemoryId(data: Record<string, unknown>): string | null {
  if (typeof data.memory_id === "string" && data.memory_id) return data.memory_id;
  if (typeof data.id === "string" && data.id) return data.id;
  if (Array.isArray(data.ids) && typeof data.ids[0] === "string") return data.ids[0];
  if (Array.isArray(data.results) && data.results[0] && typeof data.results[0] === "object") {
    const first = data.results[0] as Record<string, unknown>;
    if (typeof first.id === "string" && first.id) return first.id;
  }
  if (typeof data.operation_id === "string" && data.operation_id) return data.operation_id;
  return null;
}
