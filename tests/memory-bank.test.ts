import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HatoConfig } from "../src/config/app.js";
import type { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { NotebookStore } from "../src/notebook/store.js";
import { HatoRepository } from "../src/db/repo.js";
import { MemoryCurator } from "../src/memory/curator.js";
import type { MemoryStore } from "../src/memory/store.js";

test("getMemorySyncRecordsByIds and forgetByRecordIds erase remote and local records", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-memory-bank-"));
  const dbPath = join(tempDir, "test.db");
  const handle = openDatabase(dbPath);

  try {
    const repo = new HatoRepository(handle.db);
    const uid = "owner_1";

    const r1 = repo.insertMemorySyncRecord({
      canonicalUserId: uid,
      provider: "memoryecho",
      bank: "persona",
      vaultId: "v_1",
      sourceMsgIds: ["m1"],
      content: "用户喜欢喝冰美式",
      externalMemoryId: "ext_1",
      status: "synced",
    });

    const r2 = repo.insertMemorySyncRecord({
      canonicalUserId: uid,
      provider: "memoryecho",
      bank: "persona",
      vaultId: "v_1",
      sourceMsgIds: ["m2"],
      content: "用户养了一只橘猫",
      externalMemoryId: "ext_2",
      status: "synced",
    });

    const fetched = repo.getMemorySyncRecordsByIds(uid, [r1.id, "non_existent"]);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0]?.id, r1.id);

    const erasedCalls: Array<{ bank: string; memoryIds: string[] }> = [];
    const mockStore: MemoryStore = {
      providerName: "memoryecho",
      isConfigured: () => true,
      resolveVaultId: async () => "v_1",
      retain: async () => ({ ok: true, status: "synced" }),
      recall: async (_u, p) => ({ ok: true, bank: p.bank, items: [], degraded: false }),
      erase: async (_u, p) => {
        erasedCalls.push({ bank: p.bank, memoryIds: p.memoryIds });
        return {
          ok: true,
          erased: p.memoryIds,
          alreadyErased: [],
          missing: [],
          unmapped: [],
          derivedCleanupFailed: false,
        };
      },
    };

    const minimalConfig = {
      owner: { canonical_user_id: uid, timezone: "Asia/Shanghai" },
      paths: { prompts_dir: tempDir },
    } as unknown as HatoConfig;

    const curator = new MemoryCurator(
      minimalConfig,
      {} as ModelRegistry,
      new ScopedProxyRouter([]),
      repo,
      mockStore,
    );

    const summary = await curator.forgetByRecordIds(uid, [r1.id]);
    assert.equal(summary.matchedCount, 1);
    assert.equal(summary.erasedRemoteCount, 1);
    assert.equal(summary.erasedLocalCount, 1);
    assert.equal(summary.failedCount, 0);
    assert.deepEqual(erasedCalls, [{ bank: "persona", memoryIds: ["ext_1"] }]);

    // r1 should now be erased and excluded from getMemorySyncRecordsByIds, while r2 remains active
    assert.equal(repo.getMemorySyncRecordsByIds(uid, [r1.id]).length, 0);
    const remaining = repo.listMemorySyncRecords(uid);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.id, r2.id);

    const erased = repo.listMemorySyncRecords(uid, { includeErased: true }).find((row) => row.id === r1.id)!;
    assert.equal(erased.content, "");
    assert.deepEqual(erased.sourceMsgIds, []);
    assert.equal(remaining[0]?.content, "用户养了一只橘猫");

    await curator.dispose();
  } finally {
    handle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("memory maintenance scrubs only forgotten rows and explicitly binds an old notebook index once", () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-memory-upgrade-"));
  const path = join(dir, "old.db");
  const handle = openDatabase(path);
  try {
    const repo = new HatoRepository(handle.db);
    const fields = { canonicalUserId: "owner", provider: "memoryecho", bank: "persona" as const,
      content: "old contents", sourceMsgIds: ["old_source"] };
    repo.insertMemorySyncRecord({ ...fields, status: "erased" });
    repo.insertMemorySyncRecord({ ...fields, status: "synced" });
    const notebook = new NotebookStore(handle.db);
    const note = notebook.create({ canonicalUserId: "owner", summary: "old index", reason: "upgrade",
      memoryProvider: "memoryecho", memoryVaultId: "original-vault", externalMemoryId: "old-index-id" });
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file",
      new URL("../scripts/memory-maintenance.ts", import.meta.url).pathname,
      ...args, "--db", path]);
    const oldBody = () => handle.sqlite.query("SELECT content, source_msg_ids_json ids FROM memory_sync_records WHERE status = 'erased'").get();
    const publicTombstone = repo.listMemorySyncRecords("owner", { status: "erased", includeErased: true })[0]!;
    assert.equal(publicTombstone.content, "");
    assert.deepEqual(publicTombstone.sourceMsgIds, []);
    assert.equal(run("scrub-erased", "--dry-run").exitCode, 0);
    assert.deepEqual(oldBody(), { content: "old contents", ids: '["old_source"]' });
    assert.equal(run("scrub-erased").exitCode, 0);
    assert.deepEqual(oldBody(), { content: "", ids: "[]" });
    assert.equal(repo.listMemorySyncRecords("owner")[0]?.content, "old contents");
    assert.equal(JSON.parse(run("scrub-erased").stdout.toString()).affected, 0);
    const bind = ["bind-notebook", "--id", note.id, "--provider", "memoryecho", "--endpoint"];
    assert.equal(run(...bind, "https://example.test", "--dry-run").exitCode, 0);
    assert.equal(notebook.getIndexEndpoint(note.id), null);
    assert.equal(run(...bind, "https://example.test/").exitCode, 0);
    assert.equal(notebook.getIndexEndpoint(note.id), "https://example.test");
    assert.equal(JSON.parse(run(...bind, "https://example.test").stdout.toString()).affected, 0);
    assert.notEqual(run(...bind, "https://other.test").exitCode, 0);
    assert.equal(notebook.getIndexEndpoint(note.id), "https://example.test");
    const incomplete = notebook.create({ canonicalUserId: "owner", summary: "unknown ID", reason: "upgrade",
      memoryProvider: "memoryecho", indexStatus: "synced" });
    const repair = ["bind-notebook", "--provider", "memoryecho", "--endpoint", "https://example.test", "--id", incomplete.id];
    assert.notEqual(run(...repair).exitCode, 0);
    assert.equal(run(...repair, "--remote-id", "confirmed-id", "--vault", "confirmed-vault").exitCode, 0);
    assert.equal(notebook.getById("owner", incomplete.id)?.externalMemoryId, "confirmed-id");
    assert.equal(notebook.getById("owner", incomplete.id)?.memoryVaultId, "confirmed-vault");
  } finally {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
