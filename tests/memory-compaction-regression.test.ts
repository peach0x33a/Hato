import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { loadHatoConfig } from "../src/config/app.js";
import { writeHatoConfig } from "../src/config/store.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { memorySyncRecords } from "../src/db/schema.js";
import { WebChatGateway } from "../src/gateway/web.js";
import { ActorLock } from "../src/bus/actor-bus.js";
import { CompactionManager } from "../src/memory/compaction.js";
import { MemoryCurator } from "../src/memory/curator.js";
import { HindsightStore } from "../src/memory/hindsight.js";
import { MemoryEchoStore } from "../src/memory/memoryecho.js";
import type {
  MemoryEraseResult,
  MemoryRecallResult,
  MemoryRetainInput,
  MemoryRetainResult,
  MemoryStore,
} from "../src/memory/store.js";
import { hydrateTranscriptFromDb } from "../src/persona/context.js";

function setupCuratorTestEnv() {
  const dir = mkdtempSync(join(tmpdir(), "hato-reg-"));
  const hatoTomlPath = join(dir, "hato.toml");
  const modelsTomlPath = join(dir, "models.toml");
  const promptsDir = join(dir, "prompts");
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-model-1", name: "Faux Model" }],
    tokensPerSecond: 10000,
  });

  const modelsToml = `
[slots]
persona = "faux-provider/faux-model-1"
router = "faux-provider/faux-model-1"
curator = "faux-provider/faux-model-1"
worker = "faux-provider/faux-model-1"

[providers]
`;
  const baseCfg = createDefaultHatoConfig(dir);
  baseCfg.memory.provider = "memoryecho";
  baseCfg.memory.curator.enabled = true;
  writeHatoConfig(hatoTomlPath, baseCfg);
  writeFileSync(modelsTomlPath, modelsToml, "utf8");
  process.env.FAUX_KEY = "test-key";

  const dbHandle = openDatabase(":memory:");
  const hatoConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const registry = new ModelRegistry(modelsTomlPath, repo, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);

  return {
    dir,
    hatoTomlPath,
    faux,
    dbHandle,
    hatoConfig,
    repo,
    registry,
    proxyRouter,
    cleanup() {
      dbHandle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

class MockMemoryStore implements MemoryStore {
  configured = true;
  retainCalls: Array<{ uid: string; input: MemoryRetainInput }> = [];
  eraseCalls: Array<{
    uid: string;
    params: { bank: "persona" | "tech" | "notebook"; memoryIds: string[]; vaultId?: string | null };
  }> = [];
  retainHandler?: (uid: string, input: MemoryRetainInput) => Promise<MemoryRetainResult>;
  eraseHandler?: (
    uid: string,
    params: { bank: "persona" | "tech" | "notebook"; memoryIds: string[]; vaultId?: string | null },
  ) => Promise<MemoryEraseResult>;

  constructor(
    readonly providerName: string,
    private readonly defaultVaultId: string,
    readonly endpointKey?: string,
  ) {}

  isConfigured(): boolean {
    return this.configured;
  }

  async resolveVaultId(): Promise<string | null> {
    return this.defaultVaultId;
  }

  async retain(canonicalUserId: string, input: MemoryRetainInput): Promise<MemoryRetainResult> {
    this.retainCalls.push({ uid: canonicalUserId, input });
    if (this.retainHandler) {
      return this.retainHandler(canonicalUserId, input);
    }
    return {
      ok: true,
      vaultId: input.vaultId?.trim() || this.defaultVaultId,
      externalMemoryId: `ext_${this.retainCalls.length}`,
      status: "synced",
    };
  }

  async recall(
    _canonicalUserId: string,
    params: { bank: "persona" | "tech" | "notebook"; query: string; limit?: number },
  ): Promise<MemoryRecallResult> {
    return { ok: true, bank: params.bank, items: [], degraded: false };
  }

  async erase(
    canonicalUserId: string,
    params: { bank: "persona" | "tech" | "notebook"; memoryIds: string[]; vaultId?: string | null },
  ): Promise<MemoryEraseResult> {
    this.eraseCalls.push({ uid: canonicalUserId, params });
    if (this.eraseHandler) {
      return this.eraseHandler(canonicalUserId, params);
    }
    return {
      ok: true,
      erased: [...params.memoryIds],
      alreadyErased: [],
      missing: [],
      unmapped: [],
      derivedCleanupFailed: false,
    };
  }
}

test("Issue 1a: /forget dispatches to original provider & vaultId after switching active provider", async () => {
  const env = setupCuratorTestEnv();
  try {
    const meStore = new MockMemoryStore("memoryecho", "me-vault-persona");
    const hsStore = new MockMemoryStore("hindsight", "hs-bank-persona");
    const curator = new MemoryCurator(env.hatoConfig, env.registry, env.proxyRouter, env.repo, meStore);

    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "me-vault-persona",
      sourceMsgIds: ["m1"],
      content: "用户喜欢喝乌龙茶",
      externalMemoryId: "shared_id_1",
      status: "synced",
    });

    // Switch active provider from MemoryEcho to Hindsight
    const nextConfig = {
      ...env.hatoConfig,
      memory: { ...env.hatoConfig.memory, provider: "hindsight" as const },
    };
    curator.updateConfig(nextConfig, hsStore);

    const forgetRes = await curator.forgetByQuery("owner", "乌龙茶");
    assert.equal(forgetRes.matchedCount, 1);
    assert.equal(forgetRes.erasedRemoteCount, 1);
    assert.equal(forgetRes.erasedLocalCount, 1);
    assert.equal(forgetRes.failedCount, 0);

    // Only MemoryEcho was called with its original vaultId; Hindsight was NOT called
    assert.equal(meStore.eraseCalls.length, 1);
    assert.equal(meStore.eraseCalls[0]!.params.vaultId, "me-vault-persona");
    assert.deepEqual(meStore.eraseCalls[0]!.params.memoryIds, ["shared_id_1"]);
    assert.equal(hsStore.eraseCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test("Issue 1b: /forget keeps local record retryable when original provider is unavailable", async () => {
  const env = setupCuratorTestEnv();
  try {
    const hsStore = new MockMemoryStore("hindsight", "hs-bank-persona");
    const nextConfig = {
      ...env.hatoConfig,
      memory: {
        ...env.hatoConfig.memory,
        provider: "hindsight" as const,
        memoryecho: { ...env.hatoConfig.memory.memoryecho, enabled: false },
      },
    };
    const curator = new MemoryCurator(nextConfig, env.registry, env.proxyRouter, env.repo, hsStore);

    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "me-vault-1",
      sourceMsgIds: ["m1"],
      content: "不可用提供商的记忆",
      externalMemoryId: "me_only_1",
      status: "synced",
    });

    const forgetRes = await curator.forgetByQuery("owner", "不可用提供商");
    assert.equal(forgetRes.matchedCount, 1);
    assert.equal(forgetRes.erasedLocalCount, 0);
    assert.equal(forgetRes.failedCount, 1);
    assert.equal(hsStore.eraseCalls.length, 0);
    assert.ok(forgetRes.errors[0]?.includes("memoryecho"));
    assert.ok(forgetRes.errors[0]?.includes("恢复原配置"));

    // Local record must remain retryable (not erased)
    const remaining = env.repo.searchMemorySyncRecords("owner", "不可用提供商", 10);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.status, "synced");
  } finally {
    env.cleanup();
  }
});

test("Issue 1c: partial batch erase only marks succeeded items erased", async () => {
  const env = setupCuratorTestEnv();
  try {
    const meStore = new MockMemoryStore("memoryecho", "me-vault-persona");
    meStore.eraseHandler = async () => ({
      ok: false,
      erased: ["ext_ok"],
      alreadyErased: [],
      missing: [],
      unmapped: ["ext_fail"],
      derivedCleanupFailed: false,
      errorMessage: "partial erase error",
    });

    const curator = new MemoryCurator(env.hatoConfig, env.registry, env.proxyRouter, env.repo, meStore);

    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "me-vault-persona",
      sourceMsgIds: ["m1"],
      content: "批量测试 成功项",
      externalMemoryId: "ext_ok",
      status: "synced",
    });
    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "me-vault-persona",
      sourceMsgIds: ["m2"],
      content: "批量测试 失败项",
      externalMemoryId: "ext_fail",
      status: "synced",
    });

    const res = await curator.forgetByQuery("owner", "批量测试");
    assert.equal(res.matchedCount, 2);
    assert.equal(res.erasedLocalCount, 1);
    assert.equal(res.erasedRemoteCount, 1);
    assert.equal(res.failedCount, 1);

    const remaining = env.repo.searchMemorySyncRecords("owner", "批量测试", 10);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.externalMemoryId, "ext_fail");
  } finally {
    env.cleanup();
  }
});

test("Issue 1d: provider switch during in-flight retain() records original store providerName", async () => {
  const env = setupCuratorTestEnv();
  try {
    const meStore = new MockMemoryStore("memoryecho", "me-vault-persona");
    const hsStore = new MockMemoryStore("hindsight", "hs-bank-persona");

    let resolveRetain!: (val: MemoryRetainResult) => void;
    meStore.retainHandler = () =>
      new Promise<MemoryRetainResult>((resolve) => {
        resolveRetain = resolve;
      });

    const curator = new MemoryCurator(env.hatoConfig, env.registry, env.proxyRouter, env.repo, meStore);

    env.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "我住在杭州",
      createdAt: 1_795_000_000_000,
    });
    env.faux.setResponses([
      () =>
        fauxAssistantMessage(
          JSON.stringify({
            persona: [{ fact: "用户住在杭州。", occurred_at: "2026-11-29 10:00" }],
            tech: [],
          }),
        ),
    ]);

    const retainPromise = curator.retainPending("owner");

    // Wait until meStore.retain has been invoked and is in-flight
    while (meStore.retainCalls.length === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Hot-reload / switch provider mid-retain
    const nextConfig = {
      ...env.hatoConfig,
      memory: { ...env.hatoConfig.memory, provider: "hindsight" as const },
    };
    curator.updateConfig(nextConfig, hsStore);

    resolveRetain({
      ok: true,
      vaultId: "me-vault-persona",
      externalMemoryId: "me_inflight_1",
      status: "synced",
    });

    const retainSummary = await retainPromise;
    assert.equal(retainSummary.syncedCount, 1);

    const records = env.repo.searchMemorySyncRecords("owner", "杭州", 10);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.provider, "memoryecho");
    assert.equal(records[0]!.vaultId, "me-vault-persona");
  } finally {
    env.cleanup();
  }
});

test("Issue 1e: retry respects recorded provider/vaultId and synced record without externalMemoryId is reported", async () => {
  const env = setupCuratorTestEnv();
  try {
    const meStore = new MockMemoryStore("memoryecho", "me-vault-default");
    const hsStore = new MockMemoryStore("hindsight", "hs-bank-default");
    const curator = new MemoryCurator(
      env.hatoConfig,
      env.registry,
      env.proxyRouter,
      env.repo,
      hsStore,
      [meStore, hsStore],
    );

    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "tech",
      vaultId: "me-recorded-vault",
      sourceMsgIds: ["m1"],
      content: "重试目标测试",
      externalMemoryId: null,
      status: "degraded",
    });

    const retryRes = await curator.retryPendingSyncs("owner");
    assert.equal(retryRes.retriedCount, 1);
    assert.equal(retryRes.syncedCount, 1);
    assert.equal(meStore.retainCalls.length, 1);
    assert.equal(meStore.retainCalls[0]!.input.vaultId, "me-recorded-vault");
    assert.equal(hsStore.retainCalls.length, 0);

    // Synced record without externalMemoryId
    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "me-vault",
      sourceMsgIds: ["m2"],
      content: "缺少外部ID的已同步记忆",
      externalMemoryId: null,
      status: "synced",
    });
    const forgetRes = await curator.forgetByQuery("owner", "缺少外部ID");
    assert.equal(forgetRes.unmappedCount, 1);
    assert.ok(forgetRes.errors.some((e) => e.includes("externalMemoryId")));
  } finally {
    env.cleanup();
  }
});

test("Issue 2: searchMemorySyncRecords finds 501+ items, preserves literal %/_, and paginates tied createdAt cleanly", () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const now = 1_795_000_000_000;

    // Insert 3 oldest records (#508, #509, #510)
    dbHandle.db
      .insert(memorySyncRecords)
      .values([
        {
          id: "old_1",
          canonicalUserId: "owner",
          provider: "memoryecho",
          bank: "persona",
          vaultId: "v1",
          sourceMsgIdsJson: JSON.stringify(["src_old_unique_510"]),
          content: "普通早期记录",
          externalMemoryId: "ext_old_1",
          status: "synced",
          createdAt: now - 1000,
          updatedAt: now - 1000,
        },
        {
          id: "old_2",
          canonicalUserId: "owner",
          provider: "memoryecho",
          bank: "persona",
          vaultId: "v1",
          sourceMsgIdsJson: JSON.stringify(["src_2"]),
          content: "另一条早期记录",
          externalMemoryId: "ext_509_unique_id",
          status: "synced",
          createdAt: now - 900,
          updatedAt: now - 900,
        },
        {
          id: "old_3",
          canonicalUserId: "owner",
          provider: "memoryecho",
          bank: "tech",
          vaultId: "v2",
          sourceMsgIdsJson: JSON.stringify(["src_3"]),
          content: "覆盖率 100%_literal_match",
          externalMemoryId: "ext_old_3",
          status: "synced",
          createdAt: now - 800,
          updatedAt: now - 800,
        },
      ])
      .run();

    // Insert 505 newer records
    const newerBatch = Array.from({ length: 505 }, (_, i) => ({
      id: `new_${String(i).padStart(4, "0")}`,
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona" as const,
      vaultId: "v1",
      sourceMsgIdsJson: JSON.stringify([`src_new_${i}`]),
      content: `常规记忆条目 ${i}`,
      externalMemoryId: `ext_new_${i}`,
      status: "synced" as const,
      createdAt: now + i,
      updatedAt: now + i,
    }));
    dbHandle.db.insert(memorySyncRecords).values(newerBatch).run();

    // All three old records beyond 500 must be found
    const byContent = repo.searchMemorySyncRecords("owner", "100%_literal", 10);
    assert.equal(byContent.length, 1);
    assert.equal(byContent[0]!.id, "old_3");

    const byExtId = repo.searchMemorySyncRecords("owner", "ext_509_unique_id", 10);
    assert.equal(byExtId.length, 1);
    assert.equal(byExtId[0]!.id, "old_2");

    const bySrcId = repo.searchMemorySyncRecords("owner", "src_old_unique_510", 10);
    assert.equal(bySrcId.length, 1);
    assert.equal(bySrcId[0]!.id, "old_1");

    // Literal '%' must NOT act as SQL wildcard
    const percentOnly = repo.searchMemorySyncRecords("owner", "%", 50);
    assert.equal(percentOnly.length, 1);
    assert.equal(percentOnly[0]!.id, "old_3");

    // Tied createdAt across page boundaries (450 rows at exact same timestamp, batchSize=200)
    const tiedTs = now + 10_000;
    const tiedBatch = Array.from({ length: 450 }, (_, i) => ({
      id: `tied_${String(i).padStart(4, "0")}`,
      canonicalUserId: "tied-user",
      provider: "memoryecho",
      bank: "persona" as const,
      vaultId: "v1",
      sourceMsgIdsJson: JSON.stringify([`src_tied_${i}`]),
      content: `same_ts_record_${i}`,
      externalMemoryId: `ext_tied_${i}`,
      status: "synced" as const,
      createdAt: tiedTs,
      updatedAt: tiedTs,
    }));
    dbHandle.db.insert(memorySyncRecords).values(tiedBatch).run();

    const tiedHits = repo.searchMemorySyncRecords("tied-user", "same_ts_record_", 500);
    assert.equal(tiedHits.length, 450);
    assert.equal(new Set(tiedHits.map((r) => r.id)).size, 450);
  } finally {
    dbHandle.close();
  }
});

test("Issue 3a: same-millisecond compaction boundary preserves hot messages across all callers", async () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const actorLock = new ActorLock();
    const summarizedIds: string[] = [];

    const compaction = new CompactionManager(
      {
        hotMessagesHighWatermark: 60,
        hotMessagesKeepAfterCompact: 2,
        minMessagesToCompact: 4,
        preCompactAfterMinutes: 50,
        idleCommitAfterMinutes: 60,
      },
      repo,
      actorLock,
      {
        summarizeBlock: async ({ messagesToSummarize }) => {
          summarizedIds.push(...messagesToSummarize.map((m) => m.id));
          return "压缩摘要";
        },
      },
    );

    const a = repo.appendRawMessage({
      id: "msg_1_a",
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "a@1000",
      createdAt: 1000,
    });
    const b = repo.appendRawMessage({
      id: "msg_2_b",
      canonicalUserId: "owner",
      channel: "web",
      role: "assistant",
      content: "b@2000",
      createdAt: 2000,
    });
    const c = repo.appendRawMessage({
      id: "msg_3_c",
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "c@2000",
      createdAt: 2000,
    });
    const d = repo.appendRawMessage({
      id: "msg_4_d",
      canonicalUserId: "owner",
      channel: "web",
      role: "assistant",
      content: "d@3000",
      createdAt: 3000,
    });

    const committed = await compaction.runIdleCommit("owner");
    assert.equal(committed, true);
    assert.deepEqual(summarizedIds, [a.id, b.id]);

    const wm = repo.getWorkingMemory("owner");
    assert.equal(wm.compactedUntilTs, 2000);
    assert.equal(wm.compactedUntilMsgId, b.id);

    // repo.getHotMessages
    const hot = repo.getHotMessages("owner", wm.compactedUntilTs, wm.compactedUntilMsgId);
    assert.deepEqual(
      hot.map((m) => m.id),
      [c.id, d.id],
    );

    // repo.getOverviewStats hotCount
    const stats = repo.getOverviewStats("owner");
    assert.equal(stats.messages.hotCount, 2);

    // hydrateTranscriptFromDb
    const hydrated = hydrateTranscriptFromDb(repo, "owner");
    assert.equal(hydrated.length, 3);
    assert.equal(hydrated[0]!.role, "hato_compaction_summary");
    assert.equal((hydrated[1] as { id?: string }).id, c.id);
    assert.equal((hydrated[2] as { id?: string }).id, d.id);

    // WebGateway.handleHistory
    let sentPayload: Record<string, unknown> | null = null;
    const webGateway = new WebChatGateway({
      getRepo: () => repo,
      getOwnerUserId: () => "owner",
      getBubbleConfig: () => ({ enabled: false, maxPerTurn: 1, delimiter: "\n" }),
      isPendingTakeover: () => false,
      getSlotViews: () => [],
      getAvailableModels: () => [],
      splitBubbles: (text) => [text],
      readJsonBody: async () => ({}),
      sendJson: (_res, _status, data) => {
        sentPayload = data as Record<string, unknown>;
      },
      onUserMessage: async () => {},
      onCommand: async () => null,
    });

    await webGateway.handleHistory(new URL("http://localhost/api/history"), {} as never);
    const webMsgs = (sentPayload as { messages: Array<{ id: string }> } | null)?.messages ?? [];
    assert.deepEqual(
      webMsgs.map((m) => m.id),
      [c.id, d.id],
    );
  } finally {
    dbHandle.close();
  }
});

test("Issue 3b: /new reset excludes all messages at or before cutoff timestamp (even same-ms)", () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);

    repo.appendRawMessage({
      id: "msg_1_reset",
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "old 1",
      createdAt: 5000,
    });
    repo.appendRawMessage({
      id: "msg_2_reset",
      canonicalUserId: "owner",
      channel: "web",
      role: "assistant",
      content: "old 2",
      createdAt: 5000,
    });

    const resetRes = repo.resetWorkingContext("owner", 5000);
    assert.equal(resetRes.clearedHotMessages, 2);

    const wm = repo.getWorkingMemory("owner");
    assert.equal(wm.compactedUntilTs, 5000);
    assert.equal(wm.compactedUntilMsgId, null);

    // Neither msg_1_reset nor msg_2_reset should reappear
    const hotAfterReset = repo.getHotMessages("owner", wm.compactedUntilTs, wm.compactedUntilMsgId);
    assert.equal(hotAfterReset.length, 0);

    // A newer message after cutoffTs appears normally
    const newer = repo.appendRawMessage({
      id: "msg_3_new",
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "new 1",
      createdAt: 5001,
    });
    const hotAfterNew = repo.getHotMessages("owner", wm.compactedUntilTs, wm.compactedUntilMsgId);
    assert.deepEqual(
      hotAfterNew.map((m) => m.id),
      [newer.id],
    );
  } finally {
    dbHandle.close();
  }
});

test("Issue 3c: existing /new reset boundary with non-null compactedUntilMsgId still excludes same-ms archived messages", () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);

    const a = repo.appendRawMessage({
      id: "msg_1_legacy",
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "archived 1",
      createdAt: 6000,
    });
    repo.appendRawMessage({
      id: "msg_2_legacy",
      canonicalUserId: "owner",
      channel: "web",
      role: "assistant",
      content: "archived 2",
      createdAt: 6000,
    });

    // Simulate pre-existing DB state created by an earlier /new where compactedUntilMsgId was non-null
    repo.commitCompaction({
      canonicalUserId: "owner",
      summaryText: "",
      compactedUntilMsgId: a.id,
      compactedUntilTs: 6000,
    });
    repo.setRuntimeSetting("session_reset_at:owner", { resetAt: 6000 });

    const wm = repo.getWorkingMemory("owner");
    const hot = repo.getHotMessages("owner", wm.compactedUntilTs, wm.compactedUntilMsgId);
    assert.equal(hot.length, 0);
  } finally {
    dbHandle.close();
  }
});

test("Issue 4a: /forget rejects mismatched endpoint for same provider after restart and routes to original instance on hot-switch", async () => {
  const env = setupCuratorTestEnv();
  try {
    env.hatoConfig.memory.provider = "hindsight";
    env.hatoConfig.memory.hindsight = {
      enabled: true,
      base_url: "http://hindsight-a:8888",
      api_key_env: "HINDSIGHT_API_KEY",
      recall_budget: "mid",
      banks: { persona: "persona", tech: "tech" },
    };

    const storeA = new MockMemoryStore("hindsight", "shared_bank", "http://hindsight-a:8888");
    storeA.retainHandler = async () => ({
      ok: true,
      vaultId: "shared_bank",
      externalMemoryId: "shared_ext_1",
      status: "synced",
    });

    const curator1 = new MemoryCurator(
      env.hatoConfig,
      env.registry,
      env.proxyRouter,
      env.repo,
      storeA,
    );

    env.repo.appendRawMessage({
      id: "msg_ep_1",
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "我在实例 A 存了一条记忆",
      createdAt: 10_000,
    });
    env.faux.setResponses([
      () =>
        fauxAssistantMessage(
          JSON.stringify({
            persona: [{ fact: "用户在实例 A 存了一条记忆。", occurred_at: "2026-11-29 10:00" }],
            tech: [],
          }),
        ),
    ]);
    const retainRes = await curator1.retainPending("owner");
    assert.equal(retainRes.syncedCount, 1);

    // 1) Simulate restart configured ONLY with instance B (different URL, same provider & vaultId & externalMemoryId)
    const cfgB = structuredClone(env.hatoConfig);
    cfgB.memory.hindsight!.base_url = "http://hindsight-b:8888";
    const storeB = new MockMemoryStore("hindsight", "shared_bank", "http://hindsight-b:8888");
    const curatorRestarted = new MemoryCurator(
      cfgB,
      env.registry,
      env.proxyRouter,
      env.repo,
      storeB,
    );

    const forgetMismatch = await curatorRestarted.forgetByQuery("owner", "实例 A");
    assert.equal(storeB.eraseCalls.length, 0);
    assert.equal(forgetMismatch.erasedLocalCount, 0);
    assert.equal(forgetMismatch.failedCount, 1);
    assert.ok(forgetMismatch.errors[0]?.includes("http://hindsight-a:8888"));
    assert.equal(env.repo.searchMemorySyncRecords("owner", "实例 A", 10).length, 1);

    // 2) Hot-switch curator1 via updateConfig to instance B while A is still registered -> routes ONLY to A
    curator1.updateConfig(cfgB, storeB);
    storeA.eraseHandler = async () => ({
      ok: false,
      erased: [],
      alreadyErased: [],
      missing: [],
      unmapped: [],
      derivedCleanupFailed: false,
      errorMessage: "instance A unreachable",
    });
    const forgetHotFailed = await curator1.forgetByQuery("owner", "实例 A");
    assert.equal(storeB.eraseCalls.length, 0);
    assert.equal(storeA.eraseCalls.length, 1);
    assert.equal(forgetHotFailed.failedCount, 1);
    assert.equal(forgetHotFailed.erasedLocalCount, 0);
    assert.equal(env.repo.searchMemorySyncRecords("owner", "实例 A", 10).length, 1);

    // Once A recovers, /forget succeeds and cleans up endpoint metadata
    storeA.eraseHandler = undefined;
    const forgetHotOk = await curator1.forgetByQuery("owner", "实例 A");
    assert.equal(storeB.eraseCalls.length, 0);
    assert.equal(storeA.eraseCalls.length, 2);
    assert.equal(forgetHotOk.erasedLocalCount, 1);
    assert.equal(forgetHotOk.failedCount, 0);
  } finally {
    env.cleanup();
  }
});

test("Issue 4b: /forget preserves retryability on derivedCleanupFailed and synced records missing externalMemoryId", async () => {
  const env = setupCuratorTestEnv();
  let derivedFail = true;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.includes("/messages/erase")) {
        return Response.json({
          erased: ["me_ext_derived_1"],
          already_erased: [],
          missing: [],
          unmapped: [],
          derived_cleanup_failed: derivedFail,
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;
    env.hatoConfig.memory.memoryecho = {
      enabled: true,
      base_url: baseUrl,
      api_key_env: "MEMORYECHO_API_KEY",
      recall_budget: "mid",
      vaults: { persona: "v_persona", tech: "v_tech" },
    };

    const meStore = new MemoryEchoStore(
      {
        enabled: true,
        baseUrl,
        apiKeyEnv: "MEMORYECHO_API_KEY",
        vaults: { persona: "v_persona", tech: "v_tech" },
        autoCreateVaults: true,
        timeoutMs: 5000,
      },
      env.proxyRouter,
      env.repo,
      "test-api-key",
    );

    const curator = new MemoryCurator(
      env.hatoConfig,
      env.registry,
      env.proxyRouter,
      env.repo,
      meStore,
    );

    const recDerived = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "v_persona",
      sourceMsgIds: ["m_d1"],
      content: "衍生清理失败测试记忆",
      externalMemoryId: "me_ext_derived_1",
      status: "synced",
    });
    env.repo.setMemoryRecordEndpoint(recDerived.id, meStore.endpointKey);

    const forget1 = await curator.forgetByQuery("owner", "衍生清理失败");
    assert.ok(forget1.failedCount > 0);
    assert.equal(forget1.erasedLocalCount, 0);
    assert.equal(env.repo.searchMemorySyncRecords("owner", "衍生清理失败", 10).length, 1);

    // Retry succeeds once derivedCleanupFailed clears
    derivedFail = false;
    const forget2 = await curator.forgetByQuery("owner", "衍生清理失败");
    assert.equal(forget2.failedCount, 0);
    assert.equal(forget2.erasedLocalCount, 1);
    assert.equal(env.repo.searchMemorySyncRecords("owner", "衍生清理失败", 10).length, 0);

    // Synced record without externalMemoryId must stay searchable and report failedCount === 1
    env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "v_persona",
      sourceMsgIds: ["m_u1"],
      content: "无外部ID仍需保留台账",
      externalMemoryId: null,
      status: "synced",
    });
    const forgetUnmapped = await curator.forgetByQuery("owner", "无外部ID仍需保留台账");
    assert.equal(forgetUnmapped.failedCount, 1);
    assert.equal(forgetUnmapped.unmappedCount, 1);
    assert.equal(forgetUnmapped.erasedLocalCount, 0);
    assert.equal(env.repo.searchMemorySyncRecords("owner", "无外部ID仍需保留台账", 10).length, 1);
  } finally {
    server.stop(true);
    env.cleanup();
  }
});

test("Issue 4c: retryPendingSyncs paginates past unavailable provider records and Hindsight ensures bank on explicit vaultId", async () => {
  const env = setupCuratorTestEnv();
  let bankExists = false;
  let putBankCalls = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.method === "PUT" && url.pathname.startsWith("/v1/default/banks/")) {
        putBankCalls++;
        if (!bankExists) {
          return Response.json({ error: "bank create failed" }, { status: 500 });
        }
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname.endsWith("/memories")) {
        if (!bankExists) {
          return Response.json({ error: "bank not found" }, { status: 404 });
        }
        return Response.json({ results: [{ id: "hs_recovered_1" }] });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;
    env.hatoConfig.memory.provider = "hindsight";
    env.hatoConfig.memory.memoryecho = {
      enabled: false,
      base_url: "http://memoryecho-disabled:8080",
      api_key_env: "MEMORYECHO_API_KEY",
      recall_budget: "mid",
      vaults: { persona: "", tech: "" },
    };
    env.hatoConfig.memory.hindsight = {
      enabled: true,
      base_url: baseUrl,
      api_key_env: "HINDSIGHT_API_KEY",
      recall_budget: "mid",
      banks: { persona: "persona", tech: "tech" },
    };

    const hsStore = new HindsightStore(
      {
        enabled: true,
        baseUrl,
        apiKeyEnv: "HINDSIGHT_API_KEY",
        recallBudget: "mid",
        timeoutMs: 5000,
        banks: { persona: "persona", tech: "tech" },
      },
      env.proxyRouter,
      env.repo,
    );

    // Initial retain fails bank creation & returns degraded with recorded vaultId
    const initialFail = await hsStore.retain("owner", {
      bank: "tech",
      role: "user",
      content: "初始建库失败的记忆",
    });
    assert.equal(initialFail.ok, false);
    assert.equal(initialFail.status, "degraded");
    assert.ok(initialFail.vaultId);

    // Insert 40 old degraded records for disabled memoryecho
    for (let i = 0; i < 40; i++) {
      env.repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: "v_old",
        sourceMsgIds: [`m_old_${i}`],
        content: `旧不可用记录_${i}`,
        externalMemoryId: null,
        status: "degraded",
      });
    }

    // Insert 2 newer degraded records for configured hindsight (one with explicit vaultId from failed bank creation)
    const rec1 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "hindsight",
      bank: "tech",
      vaultId: initialFail.vaultId!,
      sourceMsgIds: ["m_hs_1"],
      content: "新 Hindsight 重试记录 1",
      externalMemoryId: null,
      status: "degraded",
    });
    env.repo.setMemoryRecordEndpoint(rec1.id, hsStore.endpointKey);

    const rec2 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "hindsight",
      bank: "persona",
      vaultId: "persona_owner",
      sourceMsgIds: ["m_hs_2"],
      content: "新 Hindsight 重试记录 2",
      externalMemoryId: null,
      status: "degraded",
    });
    env.repo.setMemoryRecordEndpoint(rec2.id, hsStore.endpointKey);

    // Recover bank creation endpoint and run single retryPendingSyncs pass
    bankExists = true;
    const putBeforeRetry = putBankCalls;
    const curator = new MemoryCurator(
      env.hatoConfig,
      env.registry,
      env.proxyRouter,
      env.repo,
      hsStore,
    );
    const retryRes = await curator.retryPendingSyncs("owner");
    assert.equal(retryRes.retriedCount, 2);
    assert.equal(retryRes.syncedCount, 2);
    assert.ok(putBankCalls > putBeforeRetry);
    assert.equal(env.repo.listMemorySyncRecords("owner", { status: "synced", limit: 10 }).length, 2);
  } finally {
    server.stop(true);
    env.cleanup();
  }
});
