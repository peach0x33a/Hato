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
