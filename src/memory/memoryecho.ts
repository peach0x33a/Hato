import { createHash } from "node:crypto";
import { toConfigGetter, type ResolvedMemoryEchoConfig } from "../config/app.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { getOptionalSecret } from "../config/secrets.js";
import type { HatoRepository, MemorySyncBank } from "../db/repo.js";
import { logInfo, logWarn } from "../utils/logger.js";
import {
  normalizeMemoryEndpointKey,
  type MemoryEraseResult,
  type MemoryRecallItem,
  type MemoryRecallResult,
  type MemoryRetainInput,
  type MemoryRetainResult,
  type MemoryStore,
  type MemoryUsageSummary,
  type MemoryVaultInfo,
} from "./store.js";

const MEMORYECHO_PROXY_SCOPE = "memory.memoryecho";
const MAX_ERASE_BATCH = 50;

interface MemoryEchoErrorPayload {
  error?: unknown;
  error_code?: unknown;
  memory_id?: unknown;
  pipeline?: unknown;
  detail?: unknown;
}

interface RawVaultPayload {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  vault_type?: unknown;
  memory_count?: unknown;
  storage_bytes?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

interface InflightVaultDiscovery {
  controller: AbortController;
  waiters: Set<symbol>;
  promise: Promise<string | null>;
}

/**
 * MemoryEcho (https://docs.artific.social/MemoryEcho/) REST API provider.
 * Uses `query-readonly` for non-polluting semantic recall, `append-*-message`
 * for retention, and `/messages/erase` for cascading deletion.
 */
export class MemoryEchoStore implements MemoryStore {
  readonly providerName = "memoryecho";
  private readonly vaultResolveLocks = new Map<string, InflightVaultDiscovery>();
  private shuttingDown = false;
  private closed = false;
  private readonly discoveryCloseController = new AbortController();
  private readonly closeController = new AbortController();
  private readonly getConfig: () => ResolvedMemoryEchoConfig;
  private readonly pinnedEndpointKey: string | undefined;
  private pinnedConfig: ResolvedMemoryEchoConfig;
  private boundApiKey: string | undefined;

  private get isStopping(): boolean {
    return this.shuttingDown || this.closed;
  }

  get endpointKey(): string | undefined {
    return this.pinnedEndpointKey;
  }

  constructor(
    configOrGetter: ResolvedMemoryEchoConfig | (() => ResolvedMemoryEchoConfig),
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

  private get config(): ResolvedMemoryEchoConfig {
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
    }
  }

  beginShutdown(): void {
    if (!this.shuttingDown) {
      this.shuttingDown = true;
    }
    if (!this.discoveryCloseController.signal.aborted) {
      this.discoveryCloseController.abort();
    }
    for (const [lockKey, entry] of this.vaultResolveLocks.entries()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort();
      }
      this.vaultResolveLocks.delete(lockKey);
    }
  }

  close(): void {
    this.beginShutdown();
    if (this.closed) return;
    this.closed = true;
    if (!this.closeController.signal.aborted) {
      this.closeController.abort();
    }
  }

  private resolveApiKey(cfg: ResolvedMemoryEchoConfig): string | undefined {
    const clean = this.apiKeyOverride?.trim();
    if (clean) return clean;
    return getOptionalSecret(cfg.apiKeyEnv);
  }

  private captureRequestTarget(): {
    baseUrl: string;
    endpointKey: string | undefined;
    apiKey: string | undefined;
    timeoutMs: number;
  } {
    const cfg = this.config;
    return {
      baseUrl: cfg.baseUrl.replace(/\/+$/, ""),
      endpointKey: this.pinnedEndpointKey,
      apiKey: this.boundApiKey,
      timeoutMs: cfg.timeoutMs,
    };
  }

  isConfigured(): boolean {
    return this.config.enabled && Boolean(this.boundApiKey);
  }

  async resolveVaultId(
    canonicalUserId: string,
    bank: MemorySyncBank,
    opts?: { createIfMissing?: boolean; signal?: AbortSignal },
  ): Promise<string | null> {
    const target = this.captureRequestTarget();
    return this.resolveVaultIdWithTarget(canonicalUserId, bank, target, opts);
  }

  private async resolveVaultIdWithTarget(
    canonicalUserId: string,
    bank: MemorySyncBank,
    target: { baseUrl: string; endpointKey: string | undefined; apiKey: string | undefined; timeoutMs: number },
    opts?: { createIfMissing?: boolean; signal?: AbortSignal },
  ): Promise<string | null> {
    if (this.isStopping || opts?.signal?.aborted) {
      return null;
    }

    const configured = this.config.vaults[bank]?.trim();
    if (configured) return configured;

    const settingKey = vaultSettingKey(target.endpointKey, canonicalUserId, bank);
    const cached = this.repo.getRuntimeSetting<{ vaultId?: string }>(settingKey);
    if (cached?.vaultId && typeof cached.vaultId === "string" && cached.vaultId.trim()) {
      return cached.vaultId.trim();
    }

    const createIfMissing = opts?.createIfMissing ?? false;
    const lockKey = `${target.endpointKey ?? "default"}:${canonicalUserId}:${bank}:${createIfMissing ? "create" : "lookup"}`;
    let entry = this.vaultResolveLocks.get(lockKey);
    if (entry && entry.controller.signal.aborted) {
      entry = undefined;
    }

    if (!entry) {
      const controller = new AbortController();
      const waiters = new Set<symbol>();
      const createdEntry: InflightVaultDiscovery = {
        controller,
        waiters,
        promise: Promise.resolve(null),
      };
      createdEntry.promise = this.discoverOrCreateVault(
        canonicalUserId,
        bank,
        settingKey,
        createIfMissing,
        target,
        controller.signal,
      ).finally(() => {
        if (this.vaultResolveLocks.get(lockKey) === createdEntry) {
          this.vaultResolveLocks.delete(lockKey);
        }
      });
      entry = createdEntry;
      this.vaultResolveLocks.set(lockKey, entry);
    }

    const waiterId = Symbol("vault-waiter");
    const activeEntry = entry;
    activeEntry.waiters.add(waiterId);

    return await new Promise<string | null>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        opts?.signal?.removeEventListener("abort", onCallerAbort);
        this.discoveryCloseController.signal.removeEventListener("abort", onStoreClose);
        activeEntry.waiters.delete(waiterId);
      };
      const abortIfUnreferenced = (forceAbort: boolean) => {
        if (forceAbort || activeEntry.waiters.size === 0 || this.isStopping) {
          if (!activeEntry.controller.signal.aborted) {
            activeEntry.controller.abort();
          }
          if (this.vaultResolveLocks.get(lockKey) === activeEntry) {
            this.vaultResolveLocks.delete(lockKey);
          }
        }
      };
      const onCallerAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        abortIfUnreferenced(false);
        resolve(null);
      };
      const onStoreClose = () => {
        if (done) return;
        done = true;
        cleanup();
        abortIfUnreferenced(true);
        resolve(null);
      };

      if (this.isStopping) {
        onStoreClose();
        return;
      }
      if (opts?.signal?.aborted) {
        onCallerAbort();
        return;
      }

      opts?.signal?.addEventListener("abort", onCallerAbort, { once: true });
      this.discoveryCloseController.signal.addEventListener("abort", onStoreClose, { once: true });

      activeEntry.promise.then(
        (val) => {
          if (done) return;
          done = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  async retain(canonicalUserId: string, input: MemoryRetainInput): Promise<MemoryRetainResult> {
    if (this.isStopping) {
      return { ok: false, status: "error", errorMessage: "MemoryEcho 已关闭" };
    }
    const target = this.captureRequestTarget();
    const apiKey = target.apiKey;
    if (!this.config.enabled || !apiKey) {
      return {
        ok: false,
        status: "error",
        errorMessage: `MemoryEcho 未启用或缺少密钥环境变量 ${this.config.apiKeyEnv}`,
      };
    }

    const text = input.content.trim();
    if (!text) {
      return { ok: false, status: "error", errorMessage: "写入内容不能为空" };
    }

    let vaultId: string | null = input.vaultId?.trim() || null;
    if (!vaultId) {
      try {
        vaultId = await this.resolveVaultIdWithTarget(canonicalUserId, input.bank, target, {
          createIfMissing: this.config.autoCreateVaults,
        });
      } catch (err) {
        if (err instanceof MemoryEchoBillingError) {
          return {
            ok: false,
            status: "denied",
            errorCode: err.errorCode,
            errorMessage: err.message,
          };
        }
        return {
          ok: false,
          status: "error",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (this.isStopping) {
      return { ok: false, status: "error", errorMessage: "MemoryEcho 已关闭" };
    }

    if (!vaultId) {
      return {
        ok: false,
        status: "error",
        errorMessage: `未找到或未配置 MemoryEcho ${input.bank} 记忆库（Vault）`,
      };
    }

    const path =
      input.role === "assistant"
        ? "/api/v1/memory/append-assistant-message"
        : "/api/v1/memory/append-user-message";

    const res = await this.requestJson<{
      status?: unknown;
      memory_id?: unknown;
      pipeline?: unknown;
    }>(path, {
      method: "POST",
      body: { library_id: vaultId, message: text },
      apiKey,
      baseUrl: target.baseUrl,
      timeoutMs: target.timeoutMs,
    });

    if (res.statusCode === 402) {
      const errorCode = readString(res.data?.error_code) ?? "BILLING_DENIED";
      const errMsg = readString(res.data?.error) ?? `MemoryEcho 配额受限 (${errorCode})`;
      const externalMemoryId = readString(res.data?.memory_id) ?? undefined;
      logWarn("MEMORY", `MemoryEcho retain denied (${errorCode}): ${errMsg}`);
      return {
        ok: false,
        vaultId,
        externalMemoryId,
        status: "denied",
        errorCode,
        errorMessage: errMsg,
      };
    }

    if (!res.ok) {
      logWarn("MEMORY", `MemoryEcho retain failed (HTTP ${res.statusCode}): ${res.errorMessage}`);
      return {
        ok: false,
        vaultId,
        status: "error",
        errorMessage: res.errorMessage ?? `HTTP ${res.statusCode}`,
      };
    }

    const externalMemoryId = readString(res.data?.memory_id) ?? undefined;
    const pipeline = readString(res.data?.pipeline) ?? "ok";
    if (pipeline === "degraded") {
      logWarn(
        "MEMORY",
        `MemoryEcho retain returned pipeline=degraded (bank=${input.bank}, memory_id=${externalMemoryId ?? "-"})`,
      );
      return {
        ok: false,
        vaultId,
        externalMemoryId,
        status: "degraded",
        errorMessage: "记忆引擎暂时降级，消息未进入语义管线",
      };
    }

    return {
      ok: true,
      vaultId,
      externalMemoryId,
      status: "synced",
    };
  }

  async recall(
    canonicalUserId: string,
    params: { bank: MemorySyncBank; query: string; limit?: number; signal?: AbortSignal },
  ): Promise<MemoryRecallResult> {
    if (this.isStopping || params.signal?.aborted) {
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        errorMessage: this.isStopping ? "MemoryEcho 已关闭" : "请求已取消",
      };
    }

    const target = this.captureRequestTarget();
    const apiKey = target.apiKey;
    if (!this.config.enabled || !apiKey) {
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: false,
        errorMessage: `MemoryEcho 未启用或缺少密钥 ${this.config.apiKeyEnv}`,
      };
    }

    const query = params.query.trim();
    if (!query) {
      return { ok: true, bank: params.bank, items: [], degraded: false };
    }

    let vaultId: string | null;
    try {
      vaultId = await this.resolveVaultIdWithTarget(canonicalUserId, params.bank, target, {
        createIfMissing: false,
        signal: params.signal,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      logWarn("MEMORY", `MemoryEcho recall vault lookup failed: ${errorMessage}`);
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        ...(err instanceof MemoryEchoBillingError ? { errorCode: err.errorCode } : {}),
        errorMessage,
      };
    }

    if (this.isStopping || params.signal?.aborted) {
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        errorMessage: this.isStopping ? "MemoryEcho 已关闭" : "请求已取消",
      };
    }
    if (!vaultId) {
      return { ok: true, bank: params.bank, items: [], degraded: false };
    }

    const res = await this.requestJson<{
      results?: unknown;
      messages?: unknown;
      degraded?: unknown;
    }>("/api/v1/memory/query-readonly", {
      method: "POST",
      body: { library_id: vaultId, message: query },
      apiKey,
      baseUrl: target.baseUrl,
      timeoutMs: target.timeoutMs,
      signal: params.signal,
      abortOnShutdown: true,
    });

    if (res.statusCode === 402) {
      const errorCode = readString(res.data?.error_code) ?? "BILLING_DENIED";
      const errMsg = readString(res.data?.error) ?? `MemoryEcho 查询配额受限 (${errorCode})`;
      logWarn("MEMORY", `MemoryEcho recall denied (${errorCode}): ${errMsg}`);
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: false,
        errorCode,
        errorMessage: errMsg,
      };
    }

    if (!res.ok) {
      logWarn("MEMORY", `MemoryEcho recall failed (HTTP ${res.statusCode}): ${res.errorMessage}`);
      return {
        ok: false,
        bank: params.bank,
        items: [],
        degraded: true,
        errorMessage: res.errorMessage ?? `HTTP ${res.statusCode}`,
      };
    }

    const limit = Math.max(1, Math.min(20, params.limit ?? 6));
    const degraded = res.data?.degraded === true;
    const items = normalizeRecallEntries(res.data?.results, params.bank, query).slice(0, limit);
    const fallbackMessages = normalizeRecallEntries(res.data?.messages, params.bank, query).slice(0, limit);

    return {
      ok: true,
      bank: params.bank,
      items,
      degraded,
      ...(fallbackMessages.length > 0 ? { fallbackMessages } : {}),
    };
  }

  async erase(
    canonicalUserId: string,
    params: { bank: MemorySyncBank; memoryIds: string[]; vaultId?: string | null },
  ): Promise<MemoryEraseResult> {
    if (this.isStopping) {
      return {
        ok: false,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
        errorMessage: "MemoryEcho 已关闭",
      };
    }
    const cleanIds = [...new Set(params.memoryIds.map((id) => id.trim()).filter(Boolean))];
    if (cleanIds.length === 0) {
      return {
        ok: true,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
      };
    }

    const target = this.captureRequestTarget();
    const apiKey = target.apiKey;
    if (!this.config.enabled || !apiKey) {
      return {
        ok: false,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
        errorMessage: `MemoryEcho 未启用或缺少密钥 ${this.config.apiKeyEnv}`,
      };
    }

    let vaultId: string | null = params.vaultId?.trim() || null;
    if (!vaultId) {
      try {
        vaultId = await this.resolveVaultIdWithTarget(canonicalUserId, params.bank, target, {
          createIfMissing: false,
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logWarn("MEMORY", `MemoryEcho erase vault lookup failed: ${errorMessage}`);
        return {
          ok: false,
          erased: [],
          alreadyErased: [],
          missing: [],
          unmapped: [],
          derivedCleanupFailed: false,
          errorMessage,
        };
      }
    }

    if (this.isStopping) {
      return {
        ok: false,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
        errorMessage: "MemoryEcho 已关闭",
      };
    }
    if (!vaultId) {
      return {
        ok: false,
        erased: [],
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
        errorMessage: `未找到 ${params.bank} 记忆库（Vault）`,
      };
    }

    const agg: MemoryEraseResult = {
      ok: true,
      erased: [],
      alreadyErased: [],
      missing: [],
      unmapped: [],
      derivedCleanupFailed: false,
    };

    const mergeEraseData = (data: {
      erased?: unknown;
      already_erased?: unknown;
      missing?: unknown;
      unmapped?: unknown;
      derived_cleanup_failed?: unknown;
      derivedCleanupFailed?: unknown;
    } | null) => {
      agg.erased.push(...readStringArray(data?.erased));
      agg.alreadyErased.push(...readStringArray(data?.already_erased));
      agg.missing.push(...readStringArray(data?.missing));
      agg.unmapped.push(...readStringArray(data?.unmapped));
      if (data?.derived_cleanup_failed === true || data?.derivedCleanupFailed === true) {
        agg.derivedCleanupFailed = true;
      }
    };

    const erasePath = `/api/v1/memory/vaults/${encodeURIComponent(vaultId)}/messages/erase`;
    let hadFailure = false;

    for (let i = 0; i < cleanIds.length; i += MAX_ERASE_BATCH) {
      if (this.isStopping) {
        hadFailure = true;
        agg.errorMessage = agg.errorMessage ?? "MemoryEcho 已关闭";
        break;
      }

      const chunk = cleanIds.slice(i, i + MAX_ERASE_BATCH);
      const res = await this.requestJson<{
        erased?: unknown;
        already_erased?: unknown;
        missing?: unknown;
        unmapped?: unknown;
        derived_cleanup_failed?: unknown;
        derivedCleanupFailed?: unknown;
      }>(erasePath, {
        method: "POST",
        body: { memory_ids: chunk },
        apiKey,
        baseUrl: target.baseUrl,
        timeoutMs: target.timeoutMs,
      });

      if (res.ok) {
        mergeEraseData(res.data);
        continue;
      }

      if (!this.isStopping && chunk.length > 1) {
        for (const singleId of chunk) {
          if (this.isStopping) {
            hadFailure = true;
            agg.errorMessage = agg.errorMessage ?? "MemoryEcho 已关闭";
            break;
          }
          const singleRes = await this.requestJson<{
            erased?: unknown;
            already_erased?: unknown;
            missing?: unknown;
            unmapped?: unknown;
            derived_cleanup_failed?: unknown;
            derivedCleanupFailed?: unknown;
          }>(erasePath, {
            method: "POST",
            body: { memory_ids: [singleId] },
            apiKey,
            baseUrl: target.baseUrl,
            timeoutMs: target.timeoutMs,
          });
          if (singleRes.ok) {
            mergeEraseData(singleRes.data);
          } else {
            hadFailure = true;
            agg.errorMessage =
              agg.errorMessage ?? (singleRes.errorMessage ?? `HTTP ${singleRes.statusCode}`);
          }
        }
      } else {
        hadFailure = true;
        agg.errorMessage = agg.errorMessage ?? (res.errorMessage ?? `HTTP ${res.statusCode}`);
      }
    }

    if (hadFailure) {
      agg.ok = false;
    }

    return agg;
  }

  async listVaults(): Promise<MemoryVaultInfo[]> {
    const target = this.captureRequestTarget();
    const apiKey = target.apiKey;
    if (!apiKey) return [];

    const res = await this.requestJson<RawVaultPayload[]>("/api/v1/memory/vaults", {
      method: "GET",
      apiKey,
      baseUrl: target.baseUrl,
      timeoutMs: target.timeoutMs,
      abortOnShutdown: true,
    });
    if (!res.ok || !Array.isArray(res.data)) {
      throw new Error(res.errorMessage ?? `列出记忆库失败 (HTTP ${res.statusCode})`);
    }
    return res.data.map(normalizeVault).filter((v): v is MemoryVaultInfo => v !== null);
  }

  async getUsage(): Promise<MemoryUsageSummary | null> {
    const target = this.captureRequestTarget();
    const apiKey = target.apiKey;
    if (!apiKey) return null;

    const res = await this.requestJson<{
      vault_count?: unknown;
      period?: { kind?: unknown; start?: unknown; end?: unknown };
      units_per_credit?: unknown;
      memory_create?: { units?: unknown; user_paid_units?: unknown; count?: unknown };
      memory_query?: { units?: unknown; user_paid_units?: unknown; count?: unknown };
    }>("/api/v1/memory/usage", {
      method: "GET",
      apiKey,
      baseUrl: target.baseUrl,
      timeoutMs: target.timeoutMs,
      abortOnShutdown: true,
    });

    if (!res.ok || !res.data) return null;
    const unitsPerCredit = Math.max(1, Number(res.data.units_per_credit ?? 100_000_000));
    const createUnits = Number(res.data.memory_create?.units ?? 0);
    const queryUnits = Number(res.data.memory_query?.units ?? 0);
    const userPaidUnits =
      Number(res.data.memory_create?.user_paid_units ?? 0) +
      Number(res.data.memory_query?.user_paid_units ?? 0);

    return {
      vaultCount: Number(res.data.vault_count ?? 0),
      periodKind: readString(res.data.period?.kind) ?? "calendar_month",
      periodStart: readString(res.data.period?.start) ?? "",
      periodEnd: readString(res.data.period?.end) ?? "",
      unitsPerCredit,
      createCredits: createUnits / unitsPerCredit,
      createCount: Number(res.data.memory_create?.count ?? 0),
      queryCredits: queryUnits / unitsPerCredit,
      queryCount: Number(res.data.memory_query?.count ?? 0),
      userPaidCredits: userPaidUnits / unitsPerCredit,
    };
  }

  private async discoverOrCreateVault(
    canonicalUserId: string,
    bank: MemorySyncBank,
    settingKey: string,
    createIfMissing: boolean,
    target: { baseUrl: string; apiKey: string | undefined; timeoutMs: number },
    discoverySignal: AbortSignal,
  ): Promise<string | null> {
    if (this.isStopping || discoverySignal.aborted) return null;
    const apiKey = target.apiKey;
    if (!apiKey) return null;

    const targetName = canonicalVaultName(canonicalUserId, bank);
    const existingListRes = await this.requestJson<RawVaultPayload[]>("/api/v1/memory/vaults", {
      method: "GET",
      apiKey,
      baseUrl: target.baseUrl,
      timeoutMs: target.timeoutMs,
      signal: discoverySignal,
      abortOnShutdown: true,
    });

    if (this.isStopping || discoverySignal.aborted) {
      return null;
    }

    if (existingListRes.statusCode === 402) {
      const code = readString(existingListRes.data?.error_code) ?? "BILLING_DENIED";
      const msg = readString(existingListRes.data?.error) ?? `查询 MemoryEcho Vault 被拒 (${code})`;
      throw new MemoryEchoBillingError(code, msg);
    }

    if (!existingListRes.ok || !Array.isArray(existingListRes.data)) {
      throw new Error(
        existingListRes.errorMessage ?? `查询记忆库失败 (HTTP ${existingListRes.statusCode})`,
      );
    }

    const matched = existingListRes.data
      .map(normalizeVault)
      .find((v) => v && v.name === targetName);
    if (matched) {
      if (this.isStopping || discoverySignal.aborted) {
        return null;
      }
      this.repo.setRuntimeSetting(settingKey, {
        vaultId: matched.id,
        name: matched.name,
        updatedAt: Date.now(),
      });
      return matched.id;
    }

    if (!createIfMissing || this.isStopping || discoverySignal.aborted) {
      return null;
    }

    const description =
      bank === "persona"
        ? `Hato persona companion memory vault for ${canonicalUserId}`
        : bank === "tech"
          ? `Hato technical environment memory vault for ${canonicalUserId}`
          : `Hato notebook index vault for ${canonicalUserId}`;

    const createRes = await this.requestJson<RawVaultPayload>("/api/v1/memory/vaults", {
      method: "POST",
      body: {
        name: targetName,
        description,
        vault_type: "normal",
      },
      apiKey,
      baseUrl: target.baseUrl,
      timeoutMs: target.timeoutMs,
      signal: discoverySignal,
      abortOnShutdown: true,
    });

    if (this.isStopping || discoverySignal.aborted) {
      return null;
    }

    if (createRes.statusCode === 402) {
      const code = readString(createRes.data?.error_code) ?? "BILLING_DENIED";
      const msg = readString(createRes.data?.error) ?? `创建 MemoryEcho Vault 被拒 (${code})`;
      throw new MemoryEchoBillingError(code, msg);
    }

    if (!createRes.ok) {
      throw new Error(createRes.errorMessage ?? `创建记忆库失败 (HTTP ${createRes.statusCode})`);
    }

    const created = normalizeVault(createRes.data);
    if (!created) {
      throw new Error("MemoryEcho 创建记忆库响应缺少 id");
    }

    if (this.isStopping || discoverySignal.aborted) {
      return null;
    }

    this.repo.setRuntimeSetting(settingKey, {
      vaultId: created.id,
      name: created.name,
      updatedAt: Date.now(),
    });
    logInfo("MEMORY", `created MemoryEcho vault "${created.name}" (${created.id}) for ${bank}`);
    return created.id;
  }

  private async requestJson<T>(
    path: string,
    opts: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      body?: unknown;
      apiKey: string;
      baseUrl: string;
      timeoutMs: number;
      signal?: AbortSignal;
      abortOnShutdown?: boolean;
    },
  ): Promise<{
    ok: boolean;
    statusCode: number;
    data: (T & MemoryEchoErrorPayload) | null;
    errorMessage?: string;
  }> {
    if (this.isStopping || opts.signal?.aborted) {
      return {
        ok: false,
        statusCode: 0,
        data: null,
        errorMessage: this.isStopping ? "MemoryEcho 已关闭" : "请求已取消",
      };
    }

    const url = `${opts.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.apiKey}`,
    };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    try {
      const signals: AbortSignal[] = [
        AbortSignal.timeout(opts.timeoutMs),
        this.closeController.signal,
      ];
      if (opts.abortOnShutdown) {
        signals.push(this.discoveryCloseController.signal);
      }
      if (opts.signal) {
        signals.push(opts.signal);
      }
      const signal = AbortSignal.any(signals);
      const response = await this.proxyRouter.runWithScope(MEMORYECHO_PROXY_SCOPE, () =>
        this.proxyRouter.scopedFetch(
          url,
          {
            method: opts.method,
            headers,
            ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
            signal,
          },
          MEMORYECHO_PROXY_SCOPE,
        ),
      );

      const rawText = await response.text();
      let parsed: (T & MemoryEchoErrorPayload) | null = null;
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText) as T & MemoryEchoErrorPayload;
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const errDetail =
          readString(parsed?.error) ??
          readString((parsed?.detail as { message?: unknown } | undefined)?.message) ??
          (rawText.trim().slice(0, 240) || `HTTP ${response.status}`);
        return {
          ok: false,
          statusCode: response.status,
          data: parsed,
          errorMessage: errDetail,
        };
      }

      return {
        ok: true,
        statusCode: response.status,
        data: parsed,
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 0,
        data: null,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

class MemoryEchoBillingError extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
  }
}

function vaultSettingKey(
  endpointKey: string | undefined,
  canonicalUserId: string,
  bank: MemorySyncBank,
): string {
  const scope = endpointKey?.trim() || "default";
  return `memoryecho_vault:${scope}:${canonicalUserId}:${bank}`;
}

function canonicalVaultName(canonicalUserId: string, bank: MemorySyncBank): string {
  const safeUser = canonicalUserId.replace(/[^A-Za-z0-9._-]+/g, "-");
  return `hato-${safeUser}-${bank}`;
}

function normalizeVault(raw: RawVaultPayload | null | undefined): MemoryVaultInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const id = readString(raw.id);
  const name = readString(raw.name);
  if (!id || !name) return null;
  return {
    id,
    name,
    description: readString(raw.description),
    vaultType: readString(raw.vault_type) ?? "normal",
    memoryCount: Number(raw.memory_count ?? 0),
    storageBytes: Number(raw.storage_bytes ?? 0),
    createdAt: readString(raw.created_at) ?? "",
    updatedAt: readString(raw.updated_at) ?? "",
  };
}

export function normalizeRecallEntries(
  raw: unknown,
  bank: MemorySyncBank,
  query?: string,
): MemoryRecallItem[] {
  if (!Array.isArray(raw)) return [];
  const items: MemoryRecallItem[] = [];
  const normalizedQuery = query?.trim() ?? "";

  for (const entry of raw) {
    if (typeof entry === "string") {
      const content = entry.trim();
      if (!content || isSyntheticRecallWrapper(content, normalizedQuery)) continue;
      items.push({
        id: shortContentHash(content),
        bank,
        content,
      });
      continue;
    }

    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;

    const nestedMsg =
      rec.message && typeof rec.message === "object"
        ? (rec.message as Record<string, unknown>)
        : null;

    const rawContent =
      extractTextContent(rec.content) ??
      readString(rec.text) ??
      readString(rec.memory) ??
      readString(rec.summary) ??
      readString(rec.fact) ??
      (nestedMsg ? extractTextContent(nestedMsg.content) : null) ??
      "";

    const content = sanitizeRecallContent(rawContent);
    if (!content || isSyntheticRecallWrapper(content, normalizedQuery)) continue;

    const id =
      readString(rec.id) ??
      readString(rec.memory_id) ??
      readString(rec.source_id) ??
      (nestedMsg ? readString(nestedMsg.id) : null) ??
      shortContentHash(content);

    items.push({
      id,
      bank,
      content,
      role: readString(rec.role) ?? (nestedMsg ? readString(nestedMsg.role) : null) ?? undefined,
      score: typeof rec.score === "number" ? rec.score : undefined,
      createdAt:
        readString(rec.created_at) ??
        readString(rec.timestamp) ??
        (nestedMsg ? readString(nestedMsg.iso_time) : null) ??
        undefined,
      metadata:
        rec.metadata && typeof rec.metadata === "object"
          ? (rec.metadata as Record<string, unknown>)
          : null,
    });
  }

  return items;
}

function extractTextContent(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const block of raw) {
      if (typeof block === "string") {
        if (block.trim()) parts.push(block.trim());
        continue;
      }
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      const text = readString(b.text) ?? readString(b.content);
      if (text) parts.push(text);
    }
    const joined = parts.join("\n").trim();
    return joined.length > 0 ? joined : null;
  }
  return null;
}

function sanitizeRecallContent(content: string): string {
  return content
    .replace(
      /^请你把以下信息在回答用户的消息后附加到本轮你输出的结尾[:：]\s*/u,
      "近期提醒线索:\n",
    )
    .trim();
}

function isSyntheticRecallWrapper(content: string, normalizedQuery: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (normalizedQuery && trimmed === normalizedQuery) return true;
  if (
    trimmed.includes("以上为Prompt与用户记忆和提示有关内容") &&
    trimmed.includes("以下为用户本轮消息")
  ) {
    return true;
  }
  // Header-only empty blocks emitted by litemem (e.g. "与用户对话的长期记忆:\n")
  if (/^(?:与用户对话的长期记忆|与用户近期的对话记忆|用户的长期指令)\s*[:：]\s*$/u.test(trimmed)) {
    return true;
  }
  return false;
}

function shortContentHash(text: string): string {
  return `rec_${createHash("sha256").update(text).digest("hex").slice(0, 10)}`;
}

function readString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function readStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean);
}
