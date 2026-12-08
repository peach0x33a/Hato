import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createOutboundRouter } from "../src/bootstrap/outbound-router.js";
import type { HatoConfig } from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import type { QqAdapter } from "../src/gateway/qq.js";
import type { TelegramAdapter } from "../src/gateway/tg.js";
import type { ChannelAdapter } from "../src/gateway/types.js";
import { MemoryStoreFactory } from "../src/memory/factory.js";
import { persistExtractedOpenLoops } from "../src/memory/open-loop-extractor.js";
import type { MemoryStore } from "../src/memory/store.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { createEmptyPersonaToolHost } from "../src/persona/runtime-interface.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function createTestConfig(overrides?: Partial<HatoConfig>): HatoConfig {
  const base = createDefaultHatoConfig();
  return {
    ...base,
    ...overrides,
  };
}

test("MemoryStoreFactory reuses store on same endpoint, isolates credentials on endpoint switch, and disposes cleanly", async () => {
  const envVar = `HATO_TEST_FACTORY_TOKEN_${Date.now()}`;
  const prevEnv = process.env[envVar];
  const seenAuthA: string[] = [];
  const seenAuthB: string[] = [];

  const serverA = Bun.serve({
    port: 0,
    fetch(req) {
      seenAuthA.push(req.headers.get("authorization") ?? "");
      return Response.json({ erased: ["ext_a"], already_erased: [], missing: [] });
    },
  });
  const serverB = Bun.serve({
    port: 0,
    fetch(req) {
      seenAuthB.push(req.headers.get("authorization") ?? "");
      return Response.json({ erased: ["ext_b"], already_erased: [], missing: [] });
    },
  });

  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const proxyRouter = new ScopedProxyRouter([]);
    const urlA = `http://127.0.0.1:${serverA.port}`;
    const urlB = `http://127.0.0.1:${serverB.port}`;

    process.env[envVar] = "SECRET_A";
    let activeConfig = createTestConfig();
    activeConfig = {
      ...activeConfig,
      memory: {
        ...activeConfig.memory,
        provider: "memoryecho",
        memoryecho: {
          ...activeConfig.memory.memoryecho!,
          enabled: true,
          base_url: urlA,
          api_key_env: envVar,
        },
      },
    };

    const factory = new MemoryStoreFactory({
      getConfig: () => activeConfig,
      proxyRouter,
      repo,
    });

    const storeA1 = factory.syncActiveStore();
    assert.ok(storeA1);
    assert.equal(storeA1.providerName, "memoryecho");
    assert.equal(storeA1.endpointKey, urlA);

    // Same endpoint reload reuses the active instance
    const storeA2 = factory.syncActiveStore();
    assert.equal(storeA2, storeA1);

    // Switch active endpoint A -> B while rotating the shared env var to SECRET_B
    process.env[envVar] = "SECRET_B";
    activeConfig = {
      ...activeConfig,
      memory: {
        ...activeConfig.memory,
        memoryecho: {
          ...activeConfig.memory.memoryecho!,
          base_url: urlB,
        },
      },
    };
    const storeB = factory.syncActiveStore();
    assert.ok(storeB);
    assert.notEqual(storeB, storeA1);
    assert.equal(storeB.endpointKey, urlB);

    // Retired storeA1 stays resolvable for historical urlA records and keeps SECRET_A pinned
    const resolvedA = factory.resolveStoreForTarget("memoryecho", urlA);
    assert.equal(resolvedA, storeA1);
    const eraseA = await resolvedA!.erase("owner", {
      bank: "persona",
      vaultId: "v_a",
      memoryIds: ["ext_a"],
    });
    assert.equal(eraseA.ok, true);
    assert.ok(seenAuthA.includes("Bearer SECRET_A"));
    assert.equal(seenAuthA.some((h) => h.includes("SECRET_B")), false);

    // Active storeB uses SECRET_B
    const resolvedB = factory.resolveStoreForTarget("memoryecho", urlB);
    assert.equal(resolvedB, storeB);
    const eraseB = await resolvedB!.erase("owner", {
      bank: "persona",
      vaultId: "v_b",
      memoryIds: ["ext_b"],
    });
    assert.equal(eraseB.ok, true);
    assert.ok(seenAuthB.includes("Bearer SECRET_B"));

    // Custom registered store shutdown tracking
    let beginCount = 0;
    let closeCount = 0;
    const customStore: MemoryStore = {
      providerName: "hindsight",
      endpointKey: "https://hs.local",
      isConfigured: () => true,
      resolveVaultId: async () => "v_hs",
      retain: async () => ({ ok: true, status: "synced" }),
      recall: async (_u, p) => ({ ok: true, bank: p.bank, items: [], degraded: false }),
      erase: async (_u, p) => ({
        ok: true,
        erased: p.memoryIds,
        alreadyErased: [],
        missing: [],
        unmapped: [],
        derivedCleanupFailed: false,
      }),
      beginShutdown: () => {
        beginCount += 1;
      },
      close: () => {
        closeCount += 1;
      },
    };
    factory.registerStore(customStore);
    factory.beginShutdown();
    factory.closeAll();
    factory.closeAll();
    assert.equal(beginCount, 1);
    assert.equal(closeCount, 1);
  } finally {
    if (prevEnv === undefined) delete process.env[envVar];
    else process.env[envVar] = prevEnv;
    dbHandle.close();
    serverA.stop(true);
    serverB.stop(true);
  }
});

test("persistExtractedOpenLoops filters background tickets, stale entries, and duplicates", () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const nowMs = Date.UTC(2026, 5, 10, 2, 0, 0); // 10:00 Asia/Shanghai
    repo.createTicket({
      id: "t_99aabbcc",
      canonicalUserId: "owner",
      status: "running",
      backend: "builtin-pi",
      briefTitle: "deploy-worker-fix.ts 重构验证",
      originChannel: "tg",
    });
    repo.createOpenLoop({
      canonicalUserId: "owner",
      content: "提醒用户喝水",
      dueAt: nowMs + 3600_000,
      notifyChannel: "default",
    });

    const persisted = persistExtractedOpenLoops({
      repo,
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      sourceMsgId: "msg_1",
      nowMs,
      openLoops: [
        { content: "检查工单 t_99aabbcc 进度", dueAt: "2026-06-10 15:00" },
        { content: "跟进 deploy-worker-fix.ts 修复结果", dueAt: "2026-06-10 16:00" },
        { content: "上周过期提醒", dueAt: "2026-06-08 09:00" },
        { content: "  提醒用户喝水 ", dueAt: "2026-06-10 18:00" },
        { content: "关心用户下午牙科复诊情况", dueAt: "2026-06-10 17:30" },
      ],
    });

    assert.equal(persisted, 1);
    const allLoops = repo.openLoops.listOpenLoops("owner", 20);
    assert.equal(allLoops.length, 2);
    assert.ok(allLoops.some((l) => l.content === "关心用户下午牙科复诊情况" && l.notifyChannel === "default"));
  } finally {
    dbHandle.close();
  }
});

test("createEmptyPersonaToolHost and constructor-injected PersonaRuntime expose tools without two-phase wiring", async () => {
  const emptyHost = createEmptyPersonaToolHost();
  assert.equal(emptyHost.delegate, null);
  assert.equal(emptyHost.imageGen, null);
  assert.equal(emptyHost.reload, null);
  assert.equal(emptyHost.renderMarkdownImage, null);

  const root = mkdtempSync(join(tmpdir(), "hato-phase3-host-"));
  const dbHandle = openDatabase(":memory:");
  try {
    const faux = fauxProvider({ provider: "test", models: [{ id: "mock" }] });
    const modelPath = join(root, "models.toml");
    writeFileSync(
      modelPath,
      '[slots]\npersona="test/mock"\nrouter="test/mock"\nworker="test/mock"\ncurator="test/mock"\n[providers]\n',
      "utf8",
    );
    const cfg = createTestConfig();
    cfg.paths.prompts_dir = join(root, "prompts");
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelPath, { extraProviders: [faux.provider] });

    const delegatedHints: string[] = [];
    const runtime = new PersonaRuntime(
      cfg,
      registry,
      new ScopedProxyRouter([]),
      repo,
      undefined,
      null,
      join(root, "hato.toml"),
      null,
      {
        delegate: (input) => {
          delegatedHints.push(input.hint);
          return { ticketId: "t_ctor_1", status: "routing" };
        },
      },
    );

    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("delegate", { hint: "constructor host test" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("收到，我这就后台跑起来。"),
    ]);

    const out = await runtime.handleUserBatch({
      canonicalUserId: "owner",
      originChannel: "tg",
      originPlatformUserId: "123",
      platformMsgIds: ["m_ctor_1"],
      latestPlatformMsgId: "m_ctor_1",
      combinedText: "帮我查一下",
      attachments: [],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    });

    assert.deepEqual(delegatedHints, ["constructor host test"]);
    assert.deepEqual(out.bubbles, ["收到，我这就后台跑起来。"]);
  } finally {
    dbHandle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("createOutboundRouter routes strict, preferred, and fallback IM targets cleanly", () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    let cfg = createTestConfig();
    cfg = {
      ...cfg,
      owner: {
        ...cfg.owner,
        proactive_channel: "last_active",
        channels: {
          tg: { user_ids: [1001] },
          qq: { open_ids: ["qq_open_1"] },
        },
      },
      gateway: {
        ...cfg.gateway,
        qq: { ...cfg.gateway.qq, fallback_channel: "tg" },
      },
    };

    const fakeAdapter = (name: "tg" | "qq", online: boolean) => ({
      capabilities: {
        channel: name,
        supportsInlineConfirm: true,
        supportsDirectFileUpload: false,
      } satisfies ChannelAdapter["capabilities"],
      start: async () => undefined,
      stop: async () => undefined,
      getStatus: () => ({ running: online, online }),
      sendText: async () => "sent_1",
      sendBubbles: async () => ["sent_1"],
    });

    let tg: TelegramAdapter | null = fakeAdapter("tg", true) as unknown as TelegramAdapter;
    let qq: QqAdapter | null = fakeAdapter("qq", true) as unknown as QqAdapter;
    const router = createOutboundRouter({
      getConfig: () => cfg,
      getTelegramAdapter: () => tg,
      getQqAdapter: () => qq,
      repo,
    });

    assert.equal(router.resolveStrictOutboundTarget("tg")?.targetId, "1001");
    assert.equal(router.resolveStrictOutboundTarget("qq")?.targetId, "qq_open_1");

    // Last active channel is QQ -> last_active resolves QQ
    repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "qq",
      role: "user",
      content: "hi from qq",
    });
    assert.equal(router.resolveOutboundTarget("last_active")?.channel, "qq");

    // QQ goes offline -> falls back to TG
    qq = fakeAdapter("qq", false) as unknown as QqAdapter;
    assert.equal(router.resolveOutboundTarget("qq")?.channel, "tg");

    // Both offline -> returns null
    qq = null;
    tg = null;
    assert.equal(router.resolveStrictOutboundTarget("tg"), null);
    assert.equal(router.resolveOutboundTarget(), null);
  } finally {
    dbHandle.close();
  }
});

test("HatoRepository domain sub-repos share DB state identically with facade methods", () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    repo.ensureOwner({
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      proactiveChannel: "tg",
    });

    repo.settings.setRuntimeSetting("k_test", { v: 42 });
    assert.deepEqual(repo.getRuntimeSetting<{ v: number }>("k_test"), { v: 42 });

    const msg = repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "facade msg",
    });
    assert.equal(repo.messages.getLastAnyMessage("owner")?.id, msg.id);

    const ticket = repo.createTicket({
      canonicalUserId: "owner",
      status: "routing",
      backend: "builtin-pi",
      briefTitle: "facade ticket",
      originChannel: "web",
    });
    assert.equal(repo.tickets.getTicket(ticket.id)?.briefTitle, "facade ticket");

    const loop = repo.createOpenLoop({
      canonicalUserId: "owner",
      content: "facade loop",
      dueAt: Date.now() + 10_000,
      notifyChannel: "default",
    });
    assert.equal(repo.openLoops.getOpenLoop(loop.id)?.content, "facade loop");

    repo.insertMemorySyncRecord({
      canonicalUserId: "owner",
      provider: "memoryecho",
      bank: "persona",
      sourceMsgIds: [msg.id],
      content: "facade fact",
      status: "synced",
      externalMemoryId: "ext_1",
    });
    assert.equal(repo.memory.getMemorySyncStats("owner").synced, 1);

    const traceId = repo.insertTurnTrace({
      canonicalUserId: "owner",
      slot: "persona",
      provider: "test",
      modelId: "mock",
      api: "mock-api",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      recalledIds: [],
      timeCardText: "",
      toolCalls: [],
      latencyMs: 50,
    });
    assert.equal(repo.traces.getLatestTurnTrace("owner")?.id, traceId);
  } finally {
    dbHandle.close();
  }
});
