import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { writeHatoConfig } from "../src/config/store.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { MemoryCurator } from "../src/memory/curator.js";
import { MemoryEchoStore } from "../src/memory/memoryecho.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function createTestEnv(tempDir: string, baseUrl: string, sqliteFile?: string) {
  const faux = fauxProvider({
    api: "hato-faux-memory-test",
    provider: "faux-mem",
    models: [{ id: "faux-curator-1", name: "Faux Curator" }],
    tokensPerSecond: 20_000,
  });

  const promptsDir = join(tempDir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  const modelsTomlPath = join(tempDir, "models.toml");
  writeFileSync(
    modelsTomlPath,
    `
[slots]
persona = "faux-mem/faux-curator-1"
router = "faux-mem/faux-curator-1"
curator = "faux-mem/faux-curator-1"
worker = "faux-mem/faux-curator-1"
hindsight_llm = "faux-mem/faux-curator-1"

[providers]
`,
    "utf8",
  );

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.memory.provider = "memoryecho";
  if (!cfg.memory.curator) throw new Error("Expected curator defaults");
  cfg.memory.curator.enabled = true;
  cfg.memory.memoryecho = {
    enabled: true,
    base_url: baseUrl,
    api_key_env: "MEMORYECHO_API_KEY",
    timeout_ms: 10_000,
    auto_create_vaults: true,
    vaults: { persona: "", tech: "" },
  };

  const dbPath = sqliteFile ?? join(tempDir, "hato.db");
  const dbHandle = openDatabase(dbPath);
  const repo = new HatoRepository(dbHandle.db);
  const proxyRouter = new ScopedProxyRouter([]);
  const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
    extraProviders: [faux.provider],
  });

  const makeStore = () =>
    new MemoryEchoStore(
      {
        enabled: true,
        baseUrl,
        apiKeyEnv: "MEMORYECHO_API_KEY",
        timeoutMs: 10_000,
        autoCreateVaults: true,
        vaults: { persona: "", tech: "" },
      },
      proxyRouter,
      repo,
      "as_test_secret",
    );

  return {
    faux,
    cfg,
    dbPath,
    dbHandle,
    repo,
    proxyRouter,
    modelRegistry,
    makeStore,
  };
}

function readReqJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}

describe("Fix 1: /forget never erases local ledger when vault lookup fails or is cancelled", () => {
  test("(a) vault GET returning HTTP 503 keeps local record intact (0 erase requests) and recall degrades safely; subsequent recovery erases cleanly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-forget-503-"));
    let vaultMode: "503" | "200" = "503";
    let vaultGetCount = 0;
    const eraseRequests: Array<{ vaultId: string; memoryIds: string[] }> = [];

    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/memory/vaults") {
        vaultGetCount += 1;
        if (vaultMode === "503") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Vault service temporarily unavailable" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "vault-persona-live",
              name: "hato-owner-persona",
              description: "persona vault",
              vault_type: "normal",
              memory_count: 1,
              storage_bytes: 128,
            },
          ]),
        );
        return;
      }

      if (req.method === "POST" && req.url?.includes("/messages/erase")) {
        const body = await readReqJson(req);
        const match = req.url.match(/\/vaults\/([^/]+)\/messages\/erase/);
        const vaultId = match ? decodeURIComponent(match[1]!) : "";
        const ids = Array.isArray(body.memory_ids) ? (body.memory_ids as string[]) : [];
        eraseRequests.push({ vaultId, memoryIds: ids });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            erased: ids,
            already_erased: [],
            missing: [],
            unmapped: [],
            derived_cleanup_failed: false,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = createTestEnv(tempDir, baseUrl);

    try {
      const store = env.makeStore();
      const curator = new MemoryCurator(
        env.cfg,
        env.modelRegistry,
        env.proxyRouter,
        env.repo,
        store,
      );

      // Record without cached vaultId so /forget must resolve vault via GET /api/v1/memory/vaults
      const rec = env.repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: null,
        sourceMsgIds: ["m_1"],
        content: "[2026-11-30 10:00] 用户偏爱手冲耶加雪菲咖啡",
        externalMemoryId: "ext_coffee_1",
        status: "synced",
        endpointKey: store.endpointKey ?? null,
      });

      // Also verify recall() catches 503 vault lookup failure cleanly without throwing
      const recallRes = await store.recall("owner", {
        bank: "persona",
        query: "咖啡",
      });
      expect(recallRes.ok).toBe(false);
      expect(recallRes.degraded).toBe(true);
      expect(recallRes.items).toEqual([]);

      // Run /forget while vault endpoint returns HTTP 503
      const forget503 = await curator.forgetByQuery("owner", "耶加雪菲");
      expect(eraseRequests.length).toBe(0);
      expect(forget503.matchedCount).toBe(1);
      expect(forget503.erasedLocalCount).toBe(0);
      expect(forget503.failedCount).toBe(1);
      expect(forget503.missingRemoteCount).toBe(0);
      expect(forget503.errors.length).toBeGreaterThan(0);

      const afterFailed = env.repo.getMemorySyncRecordsByIds("owner", [rec.id]);
      expect(afterFailed.length).toBe(1);
      expect(afterFailed[0]!.status).toBe("synced");

      // Recover vault endpoint and retry /forget on the exact same record
      vaultMode = "200";
      const forgetRecovered = await curator.forgetByQuery("owner", "耶加雪菲");
      expect(vaultGetCount).toBeGreaterThanOrEqual(3);
      expect(eraseRequests.length).toBe(1);
      expect(eraseRequests[0]).toEqual({
        vaultId: "vault-persona-live",
        memoryIds: ["ext_coffee_1"],
      });
      expect(forgetRecovered.erasedLocalCount).toBe(1);
      expect(forgetRecovered.erasedRemoteCount).toBe(1);
      expect(forgetRecovered.failedCount).toBe(0);

      const afterErased = env.repo.listMemorySyncRecords("owner", { includeErased: true });
      expect(afterErased.find((r) => r.id === rec.id)?.status).toBe("erased");

      await curator.dispose();
    } finally {
      env.dbHandle.close();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("(b) closing store or disposing curator while vault lookup is in-flight performs 0 erase calls, keeps local record, and succeeds after recovery", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-forget-inflight-close-"));
    let gateVaultLookup = true;
    let vaultGetEnteredCount = 0;
    const pendingVaultResponses: Array<() => void> = [];
    const eraseRequests: Array<{ vaultId: string; memoryIds: string[] }> = [];

    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/memory/vaults") {
        vaultGetEnteredCount += 1;
        const respond = () => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: "vault-persona-inflight",
                name: "hato-owner-persona",
                description: "persona vault",
                vault_type: "normal",
                memory_count: 1,
                storage_bytes: 128,
              },
            ]),
          );
        };
        if (gateVaultLookup) {
          pendingVaultResponses.push(respond);
          req.on("close", () => {
            const idx = pendingVaultResponses.indexOf(respond);
            if (idx >= 0) pendingVaultResponses.splice(idx, 1);
          });
          return;
        }
        respond();
        return;
      }

      if (req.method === "POST" && req.url?.includes("/messages/erase")) {
        const body = await readReqJson(req);
        const match = req.url.match(/\/vaults\/([^/]+)\/messages\/erase/);
        const vaultId = match ? decodeURIComponent(match[1]!) : "";
        const ids = Array.isArray(body.memory_ids) ? (body.memory_ids as string[]) : [];
        eraseRequests.push({ vaultId, memoryIds: ids });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            erased: ids,
            already_erased: [],
            missing: [],
            unmapped: [],
            derived_cleanup_failed: false,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = createTestEnv(tempDir, baseUrl);

    const waitForVaultGet = async (target: number) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (vaultGetEnteredCount >= target) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for vaultGetEnteredCount >= ${target}`);
    };

    try {
      const store1 = env.makeStore();
      const curator1 = new MemoryCurator(
        env.cfg,
        env.modelRegistry,
        env.proxyRouter,
        env.repo,
        store1,
      );

      const rec = env.repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: null,
        sourceMsgIds: ["m_2"],
        content: "[2026-11-30 11:00] 用户养了一只叫团子的英短蓝猫",
        externalMemoryId: "ext_cat_1",
        status: "synced",
        endpointKey: store1.endpointKey ?? null,
      });

      // Subcase 1: store.close() while vault lookup is in-flight
      const forgetDuringStoreClosePromise = curator1.forgetByRecordIds("owner", [rec.id]);
      await waitForVaultGet(1);
      store1.close();
      for (const fn of pendingVaultResponses.splice(0)) fn();

      const resStoreClose = await forgetDuringStoreClosePromise;
      expect(eraseRequests.length).toBe(0);
      expect(resStoreClose.erasedLocalCount).toBe(0);
      expect(resStoreClose.failedCount).toBe(1);
      expect(resStoreClose.missingRemoteCount).toBe(0);
      expect(env.repo.getMemorySyncRecordsByIds("owner", [rec.id])[0]?.status).toBe("synced");
      await curator1.dispose();

      // Subcase 2: curator.dispose() while vault lookup is in-flight (also must not cache vault)
      const store2 = env.makeStore();
      const curator2 = new MemoryCurator(
        env.cfg,
        env.modelRegistry,
        env.proxyRouter,
        env.repo,
        store2,
      );
      const forgetDuringCuratorDisposePromise = curator2.forgetByRecordIds("owner", [rec.id]);
      await waitForVaultGet(2);
      const disposePromise = curator2.dispose();
      for (const fn of pendingVaultResponses.splice(0)) fn();

      const resCuratorDispose = await forgetDuringCuratorDisposePromise;
      await disposePromise;
      expect(eraseRequests.length).toBe(0);
      expect(resCuratorDispose.erasedLocalCount).toBe(0);
      expect(resCuratorDispose.failedCount).toBe(1);
      expect(resCuratorDispose.missingRemoteCount).toBe(0);
      expect(env.repo.getMemorySyncRecordsByIds("owner", [rec.id])[0]?.status).toBe("synced");

      // Subcase 3: Recover service and re-run /forget -> deletes remotely and erases locally
      gateVaultLookup = false;
      const store3 = env.makeStore();
      const curator3 = new MemoryCurator(
        env.cfg,
        env.modelRegistry,
        env.proxyRouter,
        env.repo,
        store3,
      );
      const resRecovered = await curator3.forgetByRecordIds("owner", [rec.id]);
      expect(eraseRequests.length).toBe(1);
      expect(eraseRequests[0]).toEqual({
        vaultId: "vault-persona-inflight",
        memoryIds: ["ext_cat_1"],
      });
      expect(resRecovered.erasedLocalCount).toBe(1);
      expect(resRecovered.erasedRemoteCount).toBe(1);
      expect(resRecovered.failedCount).toBe(0);
      expect(
        env.repo.listMemorySyncRecords("owner", { includeErased: true }).find((r) => r.id === rec.id)
          ?.status,
      ).toBe("erased");
      await curator3.dispose();
    } finally {
      for (const fn of pendingVaultResponses.splice(0)) fn();
      env.dbHandle.close();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Fix 2: Same-instance retry accumulates all remote IDs and partial /forget persists remaining unconfirmed IDs across restart", () => {
  test("degraded id1 + synced retry id2 -> partial /forget keeps only failed id2 in SQLite -> restarted curator retries only id2 and completes local erase", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-multi-remote-id-"));
    const sqliteFile = join(tempDir, "persist.db");

    let appendAttempt = 0;
    let failId2Erase = true;
    const remoteStoredIds = new Set<string>();
    const erasePayloads: string[][] = [];

    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/memory/vaults") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "vault-tech-1",
              name: "hato-owner-tech",
              description: "tech vault",
              vault_type: "normal",
              memory_count: remoteStoredIds.size,
              storage_bytes: 256,
            },
          ]),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/api/v1/memory/append-user-message") {
        await readReqJson(req);
        appendAttempt += 1;
        if (appendAttempt === 1) {
          remoteStoredIds.add("id1");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              memory_id: "id1",
              pipeline: "degraded",
            }),
          );
          return;
        }
        remoteStoredIds.add("id2");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            memory_id: "id2",
            pipeline: "ok",
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url?.includes("/messages/erase")) {
        const body = await readReqJson(req);
        const ids = Array.isArray(body.memory_ids) ? (body.memory_ids as string[]) : [];
        erasePayloads.push(ids);

        if (failId2Erase && ids.includes("id2")) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Transient backend failure while erasing id2" }));
          return;
        }

        for (const id of ids) {
          remoteStoredIds.delete(id);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            erased: ids,
            already_erased: [],
            missing: [],
            unmapped: [],
            derived_cleanup_failed: false,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Phase 1: Initial degraded write (id1) -> retry synced write (id2) -> partial /forget (id1 deleted, id2 fails)
    const env1 = createTestEnv(tempDir, baseUrl, sqliteFile);
    let recordId = "";
    try {
      env1.faux.setResponses([
        fauxAssistantMessage(
          JSON.stringify({
            persona: [],
            tech: [{ fact: "用户主力开发环境使用 Bun 与 SQLite WAL 模式", occurred_at: "2026-11-30 12:00" }],
            open_loops: [],
          }),
        ),
      ]);

      env1.repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "web",
        role: "user",
        content: "我平时主力用 Bun 和 SQLite WAL 模式开发",
      });

      const store1 = env1.makeStore();
      const curator1 = new MemoryCurator(
        env1.cfg,
        env1.modelRegistry,
        env1.proxyRouter,
        env1.repo,
        store1,
      );

      const firstRetain = await curator1.retainPending("owner");
      expect(firstRetain.extractedCount).toBe(1);
      expect(firstRetain.degradedCount).toBe(1);

      const recordsAfterFirst = env1.repo.listMemorySyncRecords("owner");
      expect(recordsAfterFirst.length).toBe(1);
      recordId = recordsAfterFirst[0]!.id;
      expect(recordsAfterFirst[0]!.status).toBe("degraded");
      expect(recordsAfterFirst[0]!.externalMemoryId).toBe("id1");

      // Retry produces id2 while preserving id1 in remoteRefs
      const retrySummary = await curator1.retryPendingSyncs("owner");
      expect(retrySummary.retriedCount).toBe(1);
      expect(retrySummary.syncedCount).toBe(1);

      const refsBeforeForget = env1.repo.getMemoryRecordRemoteRefs(recordId);
      expect(refsBeforeForget.map((r) => r.externalMemoryId)).toEqual(["id1", "id2"]);
      expect([...remoteStoredIds].sort()).toEqual(["id1", "id2"]);

      // First /forget: batch ["id1", "id2"] fails with 500 -> per-ID fallback deletes "id1" and fails "id2"
      const firstForget = await curator1.forgetByRecordIds("owner", [recordId]);
      expect(firstForget.matchedCount).toBe(1);
      expect(firstForget.erasedLocalCount).toBe(0);
      expect(firstForget.failedCount).toBe(1);
      expect(firstForget.erasedRemoteCount).toBe(1);
      expect(firstForget.errors.length).toBeGreaterThan(0);

      // Remote "id1" was deleted, "id2" still exists remotely, and local record remains un-erased with only "id2" left
      expect([...remoteStoredIds]).toEqual(["id2"]);
      const recStillPresent = env1.repo.getMemorySyncRecordsByIds("owner", [recordId]);
      expect(recStillPresent.length).toBe(1);
      expect(recStillPresent[0]!.status).toBe("synced");
      expect(recStillPresent[0]!.externalMemoryId).toBe("id2");
      expect(env1.repo.getMemoryRecordRemoteRefs(recordId).map((r) => r.externalMemoryId)).toEqual([
        "id2",
      ]);

      await curator1.dispose();
    } finally {
      env1.dbHandle.close();
    }

    // Phase 2: Reopen same SQLite file (simulate restart), allow id2 erase, verify only ["id2"] is retried and erased
    erasePayloads.length = 0;
    failId2Erase = false;
    const env2 = createTestEnv(tempDir, baseUrl, sqliteFile);
    try {
      expect(env2.repo.getMemoryRecordRemoteRefs(recordId).map((r) => r.externalMemoryId)).toEqual([
        "id2",
      ]);

      const store2 = env2.makeStore();
      const curator2 = new MemoryCurator(
        env2.cfg,
        env2.modelRegistry,
        env2.proxyRouter,
        env2.repo,
        store2,
      );

      const secondForget = await curator2.forgetByRecordIds("owner", [recordId]);
      expect(erasePayloads).toEqual([["id2"]]);
      expect(secondForget.matchedCount).toBe(1);
      expect(secondForget.erasedLocalCount).toBe(1);
      expect(secondForget.erasedRemoteCount).toBe(1);
      expect(secondForget.failedCount).toBe(0);
      expect(remoteStoredIds.size).toBe(0);

      const finalRow = env2.repo
        .listMemorySyncRecords("owner", { includeErased: true })
        .find((r) => r.id === recordId);
      expect(finalRow?.status).toBe("erased");
      expect(env2.repo.getMemoryRecordRemoteRefs(recordId)).toEqual([]);

      await curator2.dispose();
    } finally {
      env2.dbHandle.close();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Fix 3: Curator.dispose() awaits in-flight remote writes to persist SQLite ledger before closing", () => {
  test("pausing after remote receives append-user-message, calling dispose(), releasing memory_id, awaiting dispose() then closing DB never throws and persists memory_id", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-curator-dispose-gate-"));
    const sqliteFile = join(tempDir, "shutdown.db");

    let appendReceivedCount = 0;
    const appendReceived = Promise.withResolvers<void>();
    const gateResponse = Promise.withResolvers<void>();

    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/v1/memory/vaults") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "vault-persona-shutdown",
              name: "hato-owner-persona",
              description: "persona vault",
              vault_type: "normal",
              memory_count: 0,
              storage_bytes: 0,
            },
          ]),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/api/v1/memory/append-user-message") {
        await readReqJson(req);
        appendReceivedCount += 1;
        appendReceived.resolve();
        await gateResponse.promise;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            memory_id: "mem_saved_before_db_close",
            pipeline: "ok",
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const env = createTestEnv(tempDir, baseUrl, sqliteFile);
    let reopenHandle: ReturnType<typeof openDatabase> | null = null;

    try {
      // Extract 2 persona facts so we also verify that once dispose() begins, the 2nd fact does NOT send a new append-user-message!
      env.faux.setResponses([
        fauxAssistantMessage(
          JSON.stringify({
            persona: [
              { fact: "用户每周三晚上去打羽毛球", occurred_at: "2026-11-30 20:00" },
              { fact: "用户周末喜欢去植物园散步", occurred_at: "2026-11-30 20:01" },
            ],
            tech: [],
            open_loops: [],
          }),
        ),
      ]);

      env.repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "web",
        role: "user",
        content: "我每周三晚上去打羽毛球，周末喜欢去植物园散步。",
      });

      const store = env.makeStore();
      const curator = new MemoryCurator(
        env.cfg,
        env.modelRegistry,
        env.proxyRouter,
        env.repo,
        store,
      );

      const retainTask = curator.retainPending("owner");

      // Pause point: remote has received POST /append-user-message, local SQLite has NOT written memory_sync_records yet
      await appendReceived.promise;
      expect(appendReceivedCount).toBe(1);
      expect(env.repo.listMemorySyncRecords("owner").length).toBe(0);

      let disposeSettled = false;
      const disposePromise = curator.dispose().then(() => {
        disposeSettled = true;
      });

      // Give microtasks a tick: disposePromise must still be waiting on the in-flight append
      await new Promise((r) => setTimeout(r, 20));
      expect(disposeSettled).toBe(false);

      // Release remote response returning memory_id, await dispose(), then immediately close SQLite!
      gateResponse.resolve();
      await disposePromise;
      expect(disposeSettled).toBe(true);
      env.dbHandle.close();

      // Ensure retainTask also settled without throwing "Cannot use a closed database"
      const retainSummary = await retainTask;
      expect(retainSummary.syncedCount).toBe(1);
      // Only 1 append request was sent (the 2nd extracted item was prevented after dispose() started)
      expect(appendReceivedCount).toBe(1);

      // Reopen SQLite file and verify the returned memory_id and provenance are safely persisted
      reopenHandle = openDatabase(sqliteFile);
      const verifyRepo = new HatoRepository(reopenHandle.db);
      const savedRecords = verifyRepo.listMemorySyncRecords("owner");
      expect(savedRecords.length).toBe(1);
      expect(savedRecords[0]!.externalMemoryId).toBe("mem_saved_before_db_close");
      expect(savedRecords[0]!.status).toBe("synced");
      expect(savedRecords[0]!.vaultId).toBe("vault-persona-shutdown");
      expect(verifyRepo.getMemoryRecordRemoteRefs(savedRecords[0]!.id)).toEqual([
        {
          endpointKey: store.endpointKey ?? null,
          vaultId: "vault-persona-shutdown",
          externalMemoryId: "mem_saved_before_db_close",
        },
      ]);
    } finally {
      gateResponse.resolve();
      try {
        env.dbHandle.close();
      } catch {
        // already closed
      }
      reopenHandle?.close();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

test("SIGTERM drains a remote memory append through the running application before SQLite closes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-main-shutdown-"));
  const received = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  let completions = 0;
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith("/chat/completions")) {
        const content = ++completions === 1 ? "收到" : JSON.stringify({ persona: [{ fact: "测试用记忆" }], tech: [] });
        const chunk = { id: "test", model: "test", object: "chat.completion.chunk", created: 1,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (new URL(req.url).pathname !== "/api/v1/memory/append-user-message") {
        return new Response("unexpected request", { status: 404 });
      }
      await req.text();
      received.resolve();
      await respond.promise;
      return Response.json({ status: "ok", memory_id: "saved-on-sigterm", pipeline: "ok" });
    },
  });
  const database = join(dir, "ledger.db");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const config = createDefaultHatoConfig();
    config.gateway.telegram.enabled = false;
    config.gateway.qq.enabled = false;
    config.web!.console = { enabled: true, host: "127.0.0.1", port: 0 };
    config.paths.sqlite = database;
    config.paths.prompts_dir = dir;
    config.memory.provider = "memoryecho";
    if (!config.memory.curator) throw new Error("Expected curator defaults");
    config.memory.curator.enabled = true;
    config.memory.curator.batch_message_threshold = 2;
    config.memory.recall!.mode = "off";
    config.memory.memoryecho = { enabled: true, base_url: remote.url.origin, api_key_env: "TEST_MEMORY_KEY",
      timeout_ms: 10_000, auto_create_vaults: false, vaults: { persona: "test-vault", tech: "" } };
    writeHatoConfig(join(dir, "hato.toml"), config);
    writeFileSync(join(dir, "models.toml"), `[slots]
persona = "local/test"
router = "local/test"
worker = "local/test"
curator = "local/test"
hindsight_llm = "local/test"
[providers.local]
api = "openai-completions"
base_url = "${remote.url.origin}"
[[providers.local.models]]
id = "test"
name = "test"
`);
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data/models-dev-cache.json"), JSON.stringify({version: 1, fetchedAtMs: Date.now(), catalog: {}}));
    const app = Bun.spawn([process.execPath, "--no-env-file", new URL("../src/main.ts", import.meta.url).pathname], {
      cwd: dir, env: { HOME: dir, HATO_HOME: dir, PATH: dir, TEST_MEMORY_KEY: "local-test", LOCAL_API_KEY: "local-test" },
      stdout: "pipe", stderr: "pipe",
    });
    child = app;
    const listening = Promise.withResolvers<string>();
    const collect = async (stream: ReadableStream<Uint8Array>) => {
      let output = "";
      for await (const chunk of stream) {
        output += new TextDecoder().decode(chunk);

        const match = output.match(/console listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) listening.resolve(match[1]!);
      }
      return output;
    };
    const logs = Promise.all([collect(app.stdout), collect(app.stderr)]);
    const prematureExit = app.exited.then(async (code) => { throw new Error(`Hato exited ${code}: ${(await logs).join("\n")}`); });
    void prematureExit.catch(() => {});
    const deadline = AbortSignal.timeout(6_000);
    const timedOut = new Promise<never>((_, reject) => deadline.addEventListener("abort",
      () => reject(new Error("timed out waiting for the isolated Hato instance")), { once: true }));
    const url = await Promise.race([listening.promise, prematureExit, timedOut]);
    const chat = await fetch(url + "/api/chat/send", { method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify({ text: "记下测试偏好" }), signal: deadline });
    const transcript = await chat.text();
    if (!chat.ok || !transcript.includes('"done"')) throw new Error(transcript);
    await Promise.race([received.promise, prematureExit, timedOut]);
    app.kill("SIGTERM");
    // The completed chat left a background append outstanding when the signal arrived.
    await Promise.race([Bun.sleep(150), prematureExit]);
    respond.resolve();
    expect(await Promise.race([app.exited, timedOut])).toBe(0);
    const after = openDatabase(database, { readonly: true });
    try {
      const [ledger] = new HatoRepository(after.db).listMemorySyncRecords(config.owner.canonical_user_id);
      expect(ledger?.externalMemoryId).toBe("saved-on-sigterm");
    } finally { after.close(); }
  } finally {
    respond.resolve();
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    await remote.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);
