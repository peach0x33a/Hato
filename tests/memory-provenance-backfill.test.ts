import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { backfillMemoryEndpoints } from "../scripts/backfill-memory-endpoints.js";
import { loadHatoConfig, resolveMemoryEchoConfig } from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { MemoryCurator } from "../src/memory/curator.js";
import { MemoryEchoStore } from "../src/memory/memoryecho.js";
import type {
  MemoryEraseResult,
  MemoryRecallResult,
  MemoryRetainInput,
  MemoryRetainResult,
  MemoryStore,
} from "../src/memory/store.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function setupCuratorTestEnv(opts?: { fileDbName?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "hato-prov-"));
  const hatoTomlPath = join(dir, "hato.toml");
  const modelsTomlPath = join(dir, "models.toml");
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
  const prevFauxKey = process.env.FAUX_KEY;
  process.env.FAUX_KEY = "test-key";

  const dbPath = opts?.fileDbName ? join(dir, opts.fileDbName) : ":memory:";
  const dbHandle = openDatabase(dbPath);
  const hatoConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const registry = new ModelRegistry(modelsTomlPath, repo, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);

  return {
    dir,
    dbPath,
    hatoTomlPath,
    faux,
    dbHandle,
    hatoConfig,
    repo,
    registry,
    proxyRouter,
    cleanup() {
      if (prevFauxKey === undefined) {
        delete process.env.FAUX_KEY;
      } else {
        process.env.FAUX_KEY = prevFauxKey;
      }
      dbHandle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

class MockStore implements MemoryStore {
  configured = true;
  closedCount = 0;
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

  close(): void {
    this.closedCount++;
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

  async recall(): Promise<MemoryRecallResult> {
    return { ok: true, bank: "persona", items: [], degraded: false };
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
      erased: params.memoryIds,
      alreadyErased: [],
      missing: [],
      unmapped: [],
      derivedCleanupFailed: false,
    };
  }
}

test("P1-1: pre-upgrade degraded record with externalMemoryId skips retry & /forget on new instance B, advances cursor, and works on A after backfill", async () => {
  const env = setupCuratorTestEnv({ fileDbName: "p1-sequence.db" });
  const aRetains: string[] = [];
  const aErases: string[][] = [];
  const bRetains: string[] = [];
  const bErases: string[][] = [];

  const serverA = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/v1/memory/vaults") {
        return Response.json([
          { id: "va-persona", name: "hato-owner-persona", vault_type: "normal", memory_count: 1, storage_bytes: 10 },
          { id: "va-tech", name: "hato-owner-tech", vault_type: "normal", memory_count: 0, storage_bytes: 0 },
        ]);
      }
      if (req.method === "POST" && url.pathname === "/api/v1/memory/append-user-message") {
        const body = (await req.json()) as { message?: string };
        aRetains.push(String(body.message ?? ""));
        return Response.json({ status: "ok", memory_id: "ext-a-1", pipeline: "ok" });
      }
      if (req.method === "POST" && url.pathname.includes("/messages/erase")) {
        const body = (await req.json()) as { memory_ids?: string[] };
        const ids = Array.isArray(body.memory_ids) ? body.memory_ids : [];
        aErases.push(ids);
        return Response.json({
          erased: ids,
          already_erased: [],
          missing: [],
          unmapped: [],
          derived_cleanup_failed: false,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const serverB = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/v1/memory/vaults") {
        return Response.json([
          { id: "vb-persona", name: "hato-owner-persona", vault_type: "normal", memory_count: 0, storage_bytes: 0 },
          { id: "vb-tech", name: "hato-owner-tech", vault_type: "normal", memory_count: 0, storage_bytes: 0 },
        ]);
      }
      if (req.method === "POST" && url.pathname === "/api/v1/memory/append-user-message") {
        const body = (await req.json()) as { message?: string };
        bRetains.push(String(body.message ?? ""));
        return Response.json({ status: "ok", memory_id: `ext-b-${bRetains.length}`, pipeline: "ok" });
      }
      if (req.method === "POST" && url.pathname.includes("/messages/erase")) {
        const body = (await req.json()) as { memory_ids?: string[] };
        const ids = Array.isArray(body.memory_ids) ? body.memory_ids : [];
        bErases.push(ids);
        return Response.json({
          erased: ids,
          already_erased: [],
          missing: [],
          unmapped: [],
          derived_cleanup_failed: false,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    const urlA = `http://127.0.0.1:${serverA.port}`;
    const urlB = `http://127.0.0.1:${serverB.port}`;

    // Record 1: pre-upgrade degraded record from A (has externalMemoryId, NO endpoint provenance)
    const rec1 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va-persona",
      sourceMsgIds: ["m_old"],
      content: "旧实例A的重要忌口：不吃花生",
      externalMemoryId: "ext-a-1",
      status: "degraded",
    });
    assert.equal(env.repo.getMemoryRecordEndpoint(rec1.id), null);

    // Record 2: newer degraded record belonging to B (placed after rec1)
    const rec2 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "tech",
      vaultId: "vb-tech",
      sourceMsgIds: ["m_new"],
      content: "实例B的新技术栈：Bun",
      externalMemoryId: null,
      status: "degraded",
      endpointKey: urlB,
    });

    const cfgB = {
      ...env.hatoConfig,
      memory: {
        ...env.hatoConfig.memory,
        provider: "memoryecho" as const,
        memoryecho: {
          ...env.hatoConfig.memory.memoryecho,
          enabled: true,
          base_url: urlB,
          auto_create_vaults: false,
          vaults: { persona: "vb-persona", tech: "vb-tech" },
        },
      },
    };
    const storeB = new MemoryEchoStore(resolveMemoryEchoConfig(cfgB), env.proxyRouter, env.repo, "key-b");
    const curator = new MemoryCurator(cfgB, env.registry, env.proxyRouter, env.repo, storeB);

    // 1. Run retryPendingSyncs while pointing to B -> skips rec1, retries rec2 on B
    const retryBefore = await curator.retryPendingSyncs("owner");
    assert.equal(retryBefore.retriedCount, 1);
    assert.equal(retryBefore.syncedCount, 1);
    assert.equal(bRetains.length, 1);
    assert.ok(bRetains[0]!.includes("Bun"));
    assert.equal(aRetains.length, 0);

    // 2. Also run automatic memory flow (retainPending) -> still must NOT touch rec1 on B
    env.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "最近在写 Rust 服务",
      createdAt: Date.now(),
    });
    env.faux.setResponses([
      () =>
        fauxAssistantMessage(
          JSON.stringify({
            persona: [],
            tech: [{ fact: "用户最近在写 Rust 服务。", occurred_at: "2026-11-29 10:00" }],
          }),
        ),
    ]);
    const autoRetain = await curator.retainPending("owner");
    assert.equal(autoRetain.retriedCount, 0);
    assert.equal(autoRetain.extractedCount, 1);
    assert.equal(bRetains.filter((m) => m.includes("不吃花生")).length, 0);

    // 3. /forget on rec1 before backfill -> refused, 0 erase calls to B
    const forgetBefore = await curator.forgetByQuery("owner", "不吃花生");
    assert.equal(forgetBefore.failedCount, 1);
    assert.equal(forgetBefore.erasedLocalCount, 0);
    assert.ok(forgetBefore.errors.some((e) => e.includes("backfill-memory-endpoints.ts")));
    assert.equal(bErases.length, 0);

    // Verify rec1 ledger remained completely untouched
    const rec1ViewBefore = env.repo.getMemorySyncRecordsByIds("owner", [rec1.id])[0]!;
    assert.equal(rec1ViewBefore.externalMemoryId, "ext-a-1");
    assert.equal(rec1ViewBefore.status, "degraded");
    assert.equal(rec1ViewBefore.content, "旧实例A的重要忌口：不吃花生");
    assert.equal(env.repo.getMemoryRecordEndpoint(rec1.id), null);

    // Verify rec2 succeeded on B
    const rec2View = env.repo.getMemorySyncRecordsByIds("owner", [rec2.id])[0]!;
    assert.equal(rec2View.status, "synced");

    // 4. Backfill rec1 to instance A
    const backfillRes = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "memoryecho",
      endpoint: urlA,
      ids: [rec1.id],
    });
    assert.equal(backfillRes.backfilled, 1);
    assert.equal(env.repo.getMemoryRecordEndpoint(rec1.id), urlA);

    // 5. While curator still only knows about B, retry and /forget still must NOT touch B
    const bRetainCountAtBackfill = bRetains.length;
    const retryStillB = await curator.retryPendingSyncs("owner");
    assert.equal(retryStillB.retriedCount, 0);
    assert.equal(bRetains.length, bRetainCountAtBackfill);

    const forgetStillB = await curator.forgetByQuery("owner", "不吃花生");
    assert.equal(forgetStillB.failedCount, 1);
    assert.equal(bErases.length, 0);

    // 6. Register / restore instance A -> retry succeeds on A only, then /forget erases on A only
    const cfgA = {
      ...env.hatoConfig,
      memory: {
        ...env.hatoConfig.memory,
        provider: "memoryecho" as const,
        memoryecho: {
          ...env.hatoConfig.memory.memoryecho,
          enabled: true,
          base_url: urlA,
          auto_create_vaults: false,
          vaults: { persona: "va-persona", tech: "va-tech" },
        },
      },
    };
    const storeA = new MemoryEchoStore(resolveMemoryEchoConfig(cfgA), env.proxyRouter, env.repo, "key-a");
    curator.registerProviderStore(storeA);

    const retryOnA = await curator.retryPendingSyncs("owner");
    assert.equal(retryOnA.retriedCount, 1);
    assert.equal(retryOnA.syncedCount, 1);
    assert.equal(aRetains.length, 1);
    assert.ok(aRetains[0]!.includes("不吃花生"));
    assert.equal(bRetains.length, bRetainCountAtBackfill);

    const rec1Synced = env.repo.getMemorySyncRecordsByIds("owner", [rec1.id])[0]!;
    assert.equal(rec1Synced.status, "synced");
    assert.equal(rec1Synced.externalMemoryId, "ext-a-1");

    const forgetOnA = await curator.forgetByQuery("owner", "不吃花生");
    assert.equal(forgetOnA.failedCount, 0);
    assert.equal(forgetOnA.erasedRemoteCount, 1);
    assert.equal(forgetOnA.erasedLocalCount, 1);
    assert.deepEqual(aErases, [["ext-a-1"]]);
    assert.equal(bErases.length, 0);

    curator.dispose();
  } finally {
    serverA.stop(true);
    serverB.stop(true);
    env.cleanup();
  }
});

test("P1-1 cursor & safety: skips >40 missing_provenance records, wraps around once from mid-cursor, avoids infinite loops, and disposes stores", async () => {
  const env = setupCuratorTestEnv();
  try {
    const urlB = "http://127.0.0.1:19999";
    const storeB = new MockStore("memoryecho", "vb", urlB);
    const sharedMock = storeB;
    const extraStore = new MockStore("hindsight", "hs-1", "http://127.0.0.1:19998");
    const curator = new MemoryCurator(env.hatoConfig, env.registry, env.proxyRouter, env.repo, sharedMock, [
      extraStore,
    ]);

    // Insert 42 missing_provenance records (older) + 1 healthy record (newer)
    for (let i = 0; i < 42; i++) {
      env.repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: "va",
        sourceMsgIds: [`m_${i}`],
        content: `unknown-${i}`,
        externalMemoryId: `ext_unknown_${i}`,
        status: "degraded",
      });
    }
    const healthyTail = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "tech",
      vaultId: "vb",
      sourceMsgIds: ["m_tail"],
      content: "healthy-tail",
      externalMemoryId: null,
      status: "degraded",
      endpointKey: urlB,
    });

    // Run retry: must paginate past the first 40 skipped items and retry #43
    const res1 = await curator.retryPendingSyncs("owner");
    assert.equal(res1.retriedCount, 1);
    assert.equal(res1.syncedCount, 1);
    assert.equal(storeB.retainCalls.length, 1);
    assert.equal(storeB.retainCalls[0]!.input.content, "healthy-tail");
    assert.equal(env.repo.getMemorySyncRecordsByIds("owner", [healthyTail.id])[0]?.status, "synced");
    assert.equal(env.repo.getMemoryRetryCursor("owner"), null);

    // Now test wrap-around when starting cursor is mid-table:
    // Put a healthy record BEFORE cursor, and a skipped record AFTER cursor
    const allRemaining = env.repo.listRetryableMemorySyncRecords("owner", { limit: 100 });
    assert.equal(allRemaining.length, 42);
    const firstSkipped = allRemaining[0]!;
    const midCursorRec = allRemaining[39]!;
    // Give firstSkipped provenance on B so it becomes retryable at position 0 (before midCursorRec)
    env.repo.setMemoryRecordEndpoint(firstSkipped.id, urlB);
    env.repo.setMemoryRetryCursor("owner", { createdAt: midCursorRec.createdAt, id: midCursorRec.id });

    const resWrap = await curator.retryPendingSyncs("owner");
    assert.equal(resWrap.retriedCount, 1);
    assert.equal(resWrap.syncedCount, 1);
    assert.equal(storeB.retainCalls.length, 2);
    assert.equal(storeB.retainCalls[1]!.input.content, firstSkipped.content);
    // And since expectedEndpoint matched urlB, firstSkipped keeps/updates cleanly
    assert.equal(env.repo.getMemorySyncRecordsByIds("owner", [firstSkipped.id])[0]?.status, "synced");
    assert.equal(env.repo.getMemoryRetryCursor("owner"), null);

    // Now all 41 remaining records are missing_provenance -> calling retry terminates cleanly with 0 retries
    env.repo.setMemoryRetryCursor("owner", { createdAt: midCursorRec.createdAt, id: midCursorRec.id });
    const resAllSkipped = await curator.retryPendingSyncs("owner");
    assert.equal(resAllSkipped.retriedCount, 0);
    assert.equal(storeB.retainCalls.length, 2);
    assert.equal(env.repo.getMemoryRetryCursor("owner"), null);

    // dispose() calls optional close() on stores (at most once per unique store)
    curator.dispose();
    assert.equal(sharedMock.closedCount, 1);
    assert.equal(extraStore.closedCount, 1);
  } finally {
    env.cleanup();
  }
});

test("P1-1 remote ID update protection on endpointless stores", async () => {
  const env = setupCuratorTestEnv();
  try {
    const storeNoEndpoint = new MockStore("memoryecho", "v1");
    storeNoEndpoint.retainHandler = async () => ({
      ok: true,
      vaultId: "v1",
      externalMemoryId: "new-ext-id-should-not-overwrite",
      status: "synced",
    });
    const curator = new MemoryCurator(env.hatoConfig, env.registry, env.proxyRouter, env.repo, storeNoEndpoint);

    const existingExtRec = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "v1",
      sourceMsgIds: ["m1"],
      content: "has external id already",
      externalMemoryId: "orig-ext-id",
      status: "degraded",
    });

    const res = await curator.retryPendingSyncs("owner");
    assert.equal(res.retriedCount, 1);
    const updated = env.repo.getMemorySyncRecordsByIds("owner", [existingExtRec.id])[0]!;
    assert.equal(updated.status, "synced");
    assert.equal(updated.externalMemoryId, "orig-ext-id");
    curator.dispose();
  } finally {
    env.cleanup();
  }
});

test("P2-2: backfill-memory-endpoints supports --id/--ids, --map, Bun.TOML --config, --dry-run readonly preview, and strict validation", () => {
  const env = setupCuratorTestEnv({ fileDbName: "p2-mixed.db" });
  try {
    const recA1 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["m1"],
      content: "A1",
      externalMemoryId: "ext_a1",
      status: "degraded",
    });
    const recA2 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "tech",
      vaultId: "va-tech",
      sourceMsgIds: ["m2"],
      content: "A2",
      externalMemoryId: "ext_a2",
      status: "synced",
    });
    const recB1 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "vb",
      sourceMsgIds: ["m3"],
      content: "B1",
      externalMemoryId: "ext_b1",
      status: "degraded",
    });
    const recH1 = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "hindsight",
      bank: "persona",
      vaultId: "vh",
      sourceMsgIds: ["m4"],
      content: "H1",
      externalMemoryId: "ext_h1",
      status: "synced",
    });
    const recErased = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["m5"],
      content: "Erased",
      externalMemoryId: "ext_e1",
      status: "erased",
    });

    // 1. Dry-run preview with --ids does not modify DB and returns detailed record report
    const dryRes = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "memoryecho",
      endpoint: "https://mem-a.example.com/",
      ids: [recA1.id, recA2.id],
      dryRun: true,
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.scanned, 2);
    assert.equal(dryRes.backfilled, 2);
    assert.equal(dryRes.endpointKey, "https://mem-a.example.com");
    assert.equal(dryRes.records.length, 2);
    assert.deepEqual(
      dryRes.records.map((r) => ({ id: r.id, action: r.action, target: r.targetEndpointKey })),
      [
        { id: recA1.id, action: "backfill", target: "https://mem-a.example.com" },
        { id: recA2.id, action: "backfill", target: "https://mem-a.example.com" },
      ],
    );
    assert.equal(env.repo.getMemoryRecordEndpoint(recA1.id), null);
    assert.equal(env.repo.getMemoryRecordEndpoint(recA2.id), null);

    // 2. Apply --ids for A1 only, leaving A2 and B1 untouched
    const idsRes = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "memoryecho",
      endpoint: "https://mem-a.example.com/",
      ids: [recA1.id],
    });
    assert.equal(idsRes.backfilled, 1);
    assert.equal(env.repo.getMemoryRecordEndpoint(recA1.id), "https://mem-a.example.com");
    assert.equal(env.repo.getMemoryRecordEndpoint(recB1.id), null);

    // 3. --map file binds A2 -> A, B1 -> B, H1 -> Hindsight in one pass (skipping already-set A1 unless overwrite)
    const mapPath = join(env.dir, "endpoints-map.json");
    writeFileSync(
      mapPath,
      JSON.stringify({
        records: {
          [recA1.id]: "https://mem-a.example.com",
          [recA2.id]: "https://mem-a.example.com",
          [recB1.id]: "https://mem-b.example.com",
          [recH1.id]: "http://127.0.0.1:8888/",
        },
      }),
      "utf8",
    );
    const mapRes = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      mapPath,
    });
    assert.equal(mapRes.scanned, 4);
    assert.equal(mapRes.backfilled, 3);
    assert.equal(mapRes.skippedExisting, 1);
    assert.equal(env.repo.getMemoryRecordEndpoint(recA1.id), "https://mem-a.example.com");
    assert.equal(env.repo.getMemoryRecordEndpoint(recA2.id), "https://mem-a.example.com");
    assert.equal(env.repo.getMemoryRecordEndpoint(recB1.id), "https://mem-b.example.com");
    assert.equal(env.repo.getMemoryRecordEndpoint(recH1.id), "http://127.0.0.1:8888");

    // 4. --config parsed via Bun.TOML.parse (no smol-toml)
    const tomlCfgPath = join(env.dir, "custom.toml");
    writeFileSync(
      tomlCfgPath,
      `
[memory.hindsight]
base_url = "https://hs-prod.example.com:8443/"
`,
      "utf8",
    );
    const tomlDryRes = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "hindsight",
      configPath: tomlCfgPath,
      ids: [recH1.id],
      dryRun: true,
      overwrite: true,
    });
    assert.equal(tomlDryRes.endpointKey, "https://hs-prod.example.com:8443");
    assert.equal(tomlDryRes.records[0]?.action, "overwrite");

    // 5. Validation failures: unknown ID, erased ID, provider mismatch, invalid provider, invalid URL
    assert.throws(
      () =>
        backfillMemoryEndpoints({
          dbPath: env.dbPath,
          provider: "memoryecho",
          endpoint: "https://mem-a.example.com",
          ids: ["nonexistent_id"],
        }),
      /unknown record IDs/i,
    );
    assert.throws(
      () =>
        backfillMemoryEndpoints({
          dbPath: env.dbPath,
          provider: "memoryecho",
          endpoint: "https://mem-a.example.com",
          ids: [recErased.id],
        }),
      /erased record IDs/i,
    );
    assert.throws(
      () =>
        backfillMemoryEndpoints({
          dbPath: env.dbPath,
          provider: "memoryecho",
          endpoint: "https://mem-a.example.com",
          ids: [recH1.id],
        }),
      /provider-mismatched/i,
    );
    assert.throws(
      () =>
        backfillMemoryEndpoints({
          dbPath: env.dbPath,
          provider: "invalid_provider",
          endpoint: "https://mem-a.example.com",
        }),
      /Invalid provider/i,
    );
    for (const badUrl of ["not-a-url", "ftp://example.com", "http://", "javascript:alert(1)", ""]) {
      assert.throws(
        () =>
          backfillMemoryEndpoints({
            dbPath: env.dbPath,
            provider: "memoryecho",
            endpoint: badUrl,
          }),
        /Invalid endpoint|must not be empty|Could not resolve/i,
      );
    }

    // 5b. CLI end-to-end with --id (repeatable), --ids, and --map array JSON
    const cliDryProc = Bun.spawnSync({
      cmd: [
        "bun",
        "scripts/backfill-memory-endpoints.ts",
        "--db",
        env.dbPath,
        "--provider",
        "memoryecho",
        "--endpoint",
        "https://mem-a.example.com",
        "--id",
        recA1.id,
        "--ids",
        `${recA2.id},${recB1.id}`,
        "--dry-run",
      ],
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(cliDryProc.exitCode, 0, cliDryProc.stderr.toString());
    const cliDryJson = JSON.parse(cliDryProc.stdout.toString()) as {
      scanned: number;
      skippedExisting: number;
      records: Array<{ id: string }>;
    };
    assert.equal(cliDryJson.scanned, 3);
    assert.equal(cliDryJson.skippedExisting, 3);

    const arrayMapPath = join(env.dir, "array-map.json");
    writeFileSync(
      arrayMapPath,
      JSON.stringify([
        { id: recB1.id, endpoint: "https://mem-b2.example.com/", provider: "memoryecho" },
      ]),
      "utf8",
    );
    const cliMapProc = Bun.spawnSync({
      cmd: [
        "bun",
        "scripts/backfill-memory-endpoints.ts",
        "--db",
        env.dbPath,
        "--map",
        arrayMapPath,
        "--overwrite",
      ],
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(cliMapProc.exitCode, 0, cliMapProc.stderr.toString());
    assert.equal(env.repo.getMemoryRecordEndpoint(recB1.id), "https://mem-b2.example.com");

    // 6. Nonexistent / typo DB path fails in BOTH dryRun and normal mode WITHOUT creating a file
    const missingDb = join(env.dir, "typo-does-not-exist.db");
    for (const dryRun of [true, false]) {
      assert.throws(
        () =>
          backfillMemoryEndpoints({
            dbPath: missingDb,
            provider: "memoryecho",
            endpoint: "https://mem-a.example.com",
            dryRun,
          }),
        /not found/i,
      );
      assert.equal(existsSync(missingDb), false);
    }
  } finally {
    env.cleanup();
  }
});

test("P2-1: standalone release-layout directory without node_modules executes backfill script (--help & --dry-run)", () => {
  const stage = mkdtempSync(join(tmpdir(), "hato-release-sim-"));
  try {
    // Replicate extracted release structure with NO node_modules and NO package.json
    mkdirSync(join(stage, "scripts"), { recursive: true });
    mkdirSync(join(stage, "src", "memory"), { recursive: true });
    copyFileSync(
      resolve(process.cwd(), "scripts/backfill-memory-endpoints.ts"),
      join(stage, "scripts/backfill-memory-endpoints.ts"),
    );
    copyFileSync(
      resolve(process.cwd(), "src/memory/store.ts"),
      join(stage, "src/memory/store.ts"),
    );

    // Create a minimal legacy SQLite DB outside the release dir
    const legacyDbPath = join(stage, "legacy.db");
    const db = new Database(legacyDbPath);
    db.exec(`
      CREATE TABLE memory_sync_records (
        id TEXT PRIMARY KEY,
        canonical_user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        bank TEXT NOT NULL,
        vault_id TEXT,
        source_msg_ids_json TEXT NOT NULL,
        content TEXT NOT NULL,
        external_memory_id TEXT,
        status TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE runtime_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO memory_sync_records (
        id, canonical_user_id, provider, bank, vault_id,
        source_msg_ids_json, content, external_memory_id, status,
        created_at, updated_at
      ) VALUES (
        'mem_legacy_1', 'owner', 'memoryecho', 'persona', 'v-1',
        '[]', 'legacy fact', 'ext_legacy_1', 'degraded', 1000, 1000
      );
    `);
    db.close();

    const helpProc = Bun.spawnSync({
      cmd: ["bun", "scripts/backfill-memory-endpoints.ts", "--help"],
      cwd: stage,
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(helpProc.exitCode, 0, helpProc.stderr.toString());
    assert.ok(helpProc.stdout.toString().includes("--map"));

    const dryProc = Bun.spawnSync({
      cmd: [
        "bun",
        "scripts/backfill-memory-endpoints.ts",
        "--db",
        legacyDbPath,
        "--provider",
        "memoryecho",
        "--endpoint",
        "https://mem-a.example.com/",
        "--dry-run",
      ],
      cwd: stage,
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(dryProc.exitCode, 0, dryProc.stderr.toString());
    const parsed = JSON.parse(dryProc.stdout.toString()) as {
      dryRun: boolean;
      backfilled: number;
      endpointKey: string;
      records: Array<{ id: string; action: string }>;
    };
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.backfilled, 1);
    assert.equal(parsed.endpointKey, "https://mem-a.example.com");
    assert.equal(parsed.records[0]?.id, "mem_legacy_1");
    assert.equal(parsed.records[0]?.action, "backfill");

    // Verify readonly dry-run wrote nothing to runtime_settings
    const verifyDb = new Database(legacyDbPath, { readonly: true });
    assert.equal(verifyDb.query("SELECT * FROM runtime_settings").all().length, 0);
    verifyDb.close();
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test("Concurrency safety: BEGIN IMMEDIATE re-verifies live DB state against concurrent mapping writes and erased transitions", () => {
  const env = setupCuratorTestEnv({ fileDbName: "p2-concurrency.db" });
  try {
    const recDefault = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["c1"],
      content: "Concurrent default mode",
      externalMemoryId: "ext_c1",
      status: "degraded",
    });
    const recOverwrite = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["c2"],
      content: "Concurrent overwrite mode",
      externalMemoryId: "ext_c2",
      status: "degraded",
    });
    const recErasedDefault = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["c3"],
      content: "Concurrent erase in default mode",
      externalMemoryId: "ext_c3",
      status: "degraded",
    });
    const recErasedOverwrite = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["c4"],
      content: "Concurrent erase in overwrite mode",
      externalMemoryId: "ext_c4",
      status: "degraded",
    });
    const recRuntimeRefsDefault = env.repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      vaultId: "va",
      sourceMsgIds: ["c5"],
      content: "Concurrent write over remoteRefs-only entry",
      externalMemoryId: "ext_c5",
      status: "degraded",
    });

    // Simulate true pre-upgrade legacy records for recDefault..recErasedOverwrite (no runtime_settings row at all)
    env.repo.deleteMemoryRecordEndpoints([
      recDefault.id,
      recOverwrite.id,
      recErasedDefault.id,
      recErasedOverwrite.id,
    ]);

    // 1a. Default mode (no --overwrite) on pre-upgrade record (no runtime_settings row initially):
    //     Connection 2 inserts mapping B after Connection 1 pre-reads.
    //     Connection 1 must NOT overwrite B with A, and must report backfilled=0, skippedExisting=1.
    let hook1Fired = false;
    const resDefault = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "memoryecho",
      endpoint: "https://mem-a.example.com",
      ids: [recDefault.id],
      beforeWriteTransaction: () => {
        hook1Fired = true;
        const conn2 = new Database(env.dbPath, { readwrite: true, create: false });
        try {
          conn2
            .prepare(
              "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
            )
            .run(
              `memory_record_endpoint:${recDefault.id}`,
              JSON.stringify({
                endpointKey: "https://mem-b.example.com",
                remoteRefs: [
                  {
                    endpointKey: "https://mem-b.example.com",
                    vaultId: "vb",
                    externalMemoryId: "ext_live_b1",
                  },
                ],
              }),
              Date.now(),
            );
        } finally {
          conn2.close();
        }
      },
    });
    assert.equal(hook1Fired, true);
    assert.equal(resDefault.scanned, 1);
    assert.equal(resDefault.backfilled, 0);
    assert.equal(resDefault.overwritten, 0);
    assert.equal(resDefault.skippedExisting, 1);
    assert.equal(resDefault.skippedErased, 0);
    assert.equal(resDefault.records[0]?.action, "skip_existing");
    assert.equal(resDefault.records[0]?.currentEndpointKey, "https://mem-b.example.com");
    assert.equal(env.repo.getMemoryRecordEndpoint(recDefault.id), "https://mem-b.example.com");

    // 1b. Default mode on a remoteRefs-only record (endpointKey=null at pre-read) concurrently updated to B:
    const resRuntimeRefs = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "memoryecho",
      endpoint: "https://mem-a.example.com",
      ids: [recRuntimeRefsDefault.id],
      beforeWriteTransaction: () => {
        const conn2 = new Database(env.dbPath, { readwrite: true, create: false });
        try {
          conn2
            .prepare(
              "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            )
            .run(
              `memory_record_endpoint:${recRuntimeRefsDefault.id}`,
              JSON.stringify({ endpointKey: "https://mem-b.example.com" }),
              Date.now(),
            );
        } finally {
          conn2.close();
        }
      },
    });
    assert.equal(resRuntimeRefs.backfilled, 0);
    assert.equal(resRuntimeRefs.skippedExisting, 1);
    assert.equal(env.repo.getMemoryRecordEndpoint(recRuntimeRefsDefault.id), "https://mem-b.example.com");

    // 2. Explicit --overwrite mode: Connection 2 writes mapping B (with remoteRefs) after pre-read.
    //    Connection 1 overwrites endpointKey to A, reports overwritten=1, and preserves remoteRefs.
    let hook2Fired = false;
    const resOverwrite = backfillMemoryEndpoints({
      dbPath: env.dbPath,
      provider: "memoryecho",
      endpoint: "https://mem-a.example.com",
      ids: [recOverwrite.id],
      overwrite: true,
      beforeWriteTransaction: () => {
        hook2Fired = true;
        const conn2 = new Database(env.dbPath, { readwrite: true, create: false });
        try {
          conn2
            .prepare(
              "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
            )
            .run(
              `memory_record_endpoint:${recOverwrite.id}`,
              JSON.stringify({
                endpointKey: "https://mem-b.example.com",
                remoteRefs: [
                  {
                    endpointKey: "https://mem-b.example.com",
                    vaultId: "vb",
                    externalMemoryId: "ext_live_b2",
                  },
                ],
              }),
              Date.now(),
            );
        } finally {
          conn2.close();
        }
      },
    });
    assert.equal(hook2Fired, true);
    assert.equal(resOverwrite.scanned, 1);
    assert.equal(resOverwrite.backfilled, 0);
    assert.equal(resOverwrite.overwritten, 1);
    assert.equal(resOverwrite.skippedExisting, 0);
    assert.equal(resOverwrite.skippedErased, 0);
    assert.equal(resOverwrite.records[0]?.action, "overwrite");
    assert.equal(resOverwrite.records[0]?.currentEndpointKey, "https://mem-b.example.com");
    assert.equal(env.repo.getMemoryRecordEndpoint(recOverwrite.id), "https://mem-a.example.com");

    const preservedRefs = env.repo.getMemoryRecordRemoteRefs(recOverwrite.id);
    assert.ok(
      preservedRefs.some(
        (r) =>
          r.externalMemoryId === "ext_live_b2" &&
          r.endpointKey === "https://mem-b.example.com" &&
          r.vaultId === "vb",
      ),
      `Expected remoteRefs from concurrent runtime write to be preserved, got ${JSON.stringify(preservedRefs)}`,
    );

    // 3. Concurrent status='erased' after pre-read: re-verification inside BEGIN IMMEDIATE skips write
    for (const [rec, overwriteFlag] of [
      [recErasedDefault, false],
      [recErasedOverwrite, true],
    ] as const) {
      const resErased = backfillMemoryEndpoints({
        dbPath: env.dbPath,
        provider: "memoryecho",
        endpoint: "https://mem-a.example.com",
        ids: [rec.id],
        overwrite: overwriteFlag,
        beforeWriteTransaction: () => {
          const conn2 = new Database(env.dbPath, { readwrite: true, create: false });
          try {
            conn2
              .prepare("UPDATE memory_sync_records SET status = 'erased', updated_at = ? WHERE id = ?")
              .run(Date.now(), rec.id);
          } finally {
            conn2.close();
          }
        },
      });
      assert.equal(resErased.scanned, 1);
      assert.equal(resErased.backfilled, 0);
      assert.equal(resErased.overwritten, 0);
      assert.equal(resErased.skippedExisting, 0);
      assert.equal(resErased.skippedErased, 1);
      assert.equal(resErased.records[0]?.action, "skip_erased");
      assert.equal(env.repo.getMemoryRecordEndpoint(rec.id), null);
    }
  } finally {
    env.cleanup();
  }
});

function extractReleaseVerifyStepScript(workflowYaml: string): string {
  const lines = workflowYaml.split(/\r?\n/);
  const stepIdx = lines.findIndex((line) =>
    line.includes("- name: Verify extracted release archive and sidecar backfill script"),
  );
  assert.notEqual(stepIdx, -1, "Could not locate release verification step in release.yml");

  let runIdx = -1;
  let stepIndent = 0;
  for (let i = stepIdx; i < lines.length; i++) {
    if (i === stepIdx) {
      stepIndent = lines[i]!.search(/\S/);
      continue;
    }
    const nonSpace = lines[i]!.search(/\S/);
    if (nonSpace !== -1 && nonSpace <= stepIndent && lines[i]!.trimStart().startsWith("- ")) {
      break;
    }
    if (/^\s*run:\s*\|\s*$/.test(lines[i]!)) {
      runIdx = i;
      break;
    }
  }
  assert.notEqual(runIdx, -1, "Could not locate 'run: |' block in release verification step");

  const blockLines: string[] = [];
  let blockIndent = -1;
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") {
      blockLines.push("");
      continue;
    }
    const indent = line.search(/\S/);
    if (blockIndent === -1) {
      blockIndent = indent;
    }
    if (indent < blockIndent) {
      break;
    }
    blockLines.push(line.slice(blockIndent));
  }
  const script = blockLines.join("\n").trim();
  assert.ok(script.length > 0, "Extracted release verification script must not be empty");
  return script;
}

test("Release workflow verification step: enforces sidecar script when present in source and allows legacy tags without it", () => {
  const workflowPath = resolve(process.cwd(), ".github/workflows/release.yml");
  const verifyScript = extractReleaseVerifyStepScript(readFileSync(workflowPath, "utf8"));

  const buildArchiveWorkspace = (opts: {
    tag: string;
    sourceHasBackfill: boolean;
    archiveHasBackfill: boolean;
    entrypointLayout?: "bun-src" | "node-dist";
    omitWebIndex?: boolean;
  }) => {
    const ws = mkdtempSync(join(tmpdir(), "hato-rel-wf-"));
    const stageRoot = mkdtempSync(join(tmpdir(), "hato-rel-stage-"));
    try {
      if (opts.sourceHasBackfill) {
        mkdirSync(join(ws, "scripts"), { recursive: true });
        copyFileSync(
          resolve(process.cwd(), "scripts/backfill-memory-endpoints.ts"),
          join(ws, "scripts/backfill-memory-endpoints.ts"),
        );
      }

      const pkgDir = join(stageRoot, `hato-${opts.tag}`);
      mkdirSync(join(pkgDir, "scripts"), { recursive: true });
      mkdirSync(join(pkgDir, "web", "dist"), { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "hato", version: "0.1.9" }), "utf8");
      writeFileSync(join(pkgDir, "scripts", "install.sh"), "#!/usr/bin/env bash\necho ok\n", "utf8");
      if (!opts.omitWebIndex) {
        writeFileSync(join(pkgDir, "web", "dist", "index.html"), "<!doctype html><html></html>\n", "utf8");
      }

      if ((opts.entrypointLayout ?? "bun-src") === "bun-src") {
        mkdirSync(join(pkgDir, "src", "memory"), { recursive: true });
        writeFileSync(join(pkgDir, "src", "main.ts"), "console.log('hato');\n", "utf8");
        copyFileSync(
          resolve(process.cwd(), "src/memory/store.ts"),
          join(pkgDir, "src/memory/store.ts"),
        );
      } else {
        mkdirSync(join(pkgDir, "dist"), { recursive: true });
        writeFileSync(join(pkgDir, "dist", "main.js"), "console.log('legacy hato');\n", "utf8");
      }

      if (opts.archiveHasBackfill) {
        copyFileSync(
          resolve(process.cwd(), "scripts/backfill-memory-endpoints.ts"),
          join(pkgDir, "scripts/backfill-memory-endpoints.ts"),
        );
      }

      mkdirSync(join(ws, "release"), { recursive: true });
      const tarProc = Bun.spawnSync({
        cmd: ["tar", "-czf", join(ws, "release", `hato-${opts.tag}.tar.gz`), "-C", stageRoot, `hato-${opts.tag}`],
        stdout: "pipe",
        stderr: "pipe",
      });
      assert.equal(tarProc.exitCode, 0, tarProc.stderr.toString());

      const runProc = Bun.spawnSync({
        cmd: ["bash", "-c", verifyScript],
        cwd: ws,
        env: { ...process.env, TAG: opts.tag },
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: runProc.exitCode,
        stdout: runProc.stdout.toString(),
        stderr: runProc.stderr.toString(),
      };
    } finally {
      rmSync(stageRoot, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  };

  // Case 1: Checked-out source HAS backfill script, but extracted archive is missing it -> MUST fail
  const missingBackfill = buildArchiveWorkspace({
    tag: "v0.2.0",
    sourceHasBackfill: true,
    archiveHasBackfill: false,
  });
  assert.notEqual(missingBackfill.exitCode, 0, "Expected failure when backfill script is missing from archive");
  assert.match(missingBackfill.stderr, /backfill-memory-endpoints\.ts/);

  // Case 2: Checked-out source HAS backfill script, and extracted archive is complete -> MUST pass
  const completeModern = buildArchiveWorkspace({
    tag: "v0.2.0",
    sourceHasBackfill: true,
    archiveHasBackfill: true,
  });
  assert.equal(completeModern.exitCode, 0, completeModern.stderr);
  const previewOut = JSON.parse(completeModern.stdout.trim()) as {
    dryRun: boolean;
    backfilled: number;
    overwritten: number;
    skippedExisting: number;
  };
  assert.equal(previewOut.dryRun, true);
  assert.equal(previewOut.backfilled, 1);
  assert.equal(previewOut.overwritten, 0);
  assert.equal(previewOut.skippedExisting, 0);

  // Case 3a: Legacy Bun-era tag (e.g. v0.1.9) without backfill script in source -> passes core verification
  const legacyBunTag = buildArchiveWorkspace({
    tag: "v0.1.9",
    sourceHasBackfill: false,
    archiveHasBackfill: false,
    entrypointLayout: "bun-src",
  });
  assert.equal(legacyBunTag.exitCode, 0, legacyBunTag.stderr);
  assert.match(legacyBunTag.stdout, /Skipping backfill-memory-endpoints verification/);

  // Case 3b: Legacy Node-era tag (e.g. v0.1.0 with dist/main.js) without backfill script -> passes core verification
  const legacyNodeTag = buildArchiveWorkspace({
    tag: "v0.1.0",
    sourceHasBackfill: false,
    archiveHasBackfill: false,
    entrypointLayout: "node-dist",
  });
  assert.equal(legacyNodeTag.exitCode, 0, legacyNodeTag.stderr);

  // Case 3c: Legacy tag with broken archive (missing web/dist/index.html) -> still fails core verification
  const brokenLegacyTag = buildArchiveWorkspace({
    tag: "v0.1.9",
    sourceHasBackfill: false,
    archiveHasBackfill: false,
    omitWebIndex: true,
  });
  assert.notEqual(brokenLegacyTag.exitCode, 0, "Expected failure when core web/dist/index.html is missing");
  assert.match(brokenLegacyTag.stderr, /web\/dist\/index\.html/);
});
