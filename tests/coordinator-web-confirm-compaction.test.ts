import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { BrowserRuntime } from "../src/browser/runtime.js";
import { ActorLock, EventBus } from "../src/bus/actor-bus.js";
import { loadHatoConfig } from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { tickets } from "../src/db/schema.js";
import { formatBulkStopMessage, TicketCoordinator } from "../src/dispatch/coordinator.js";
import type { NeutralRouter } from "../src/dispatch/router.js";
import {
  buildTicketSummaryView,
  ConfirmationService,
  EXPIRED_CONFIRM_MESSAGE,
} from "../src/gateway/confirmation.js";
import { CompactionManager } from "../src/memory/compaction.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { LiveTraceTracker } from "../src/stats/live-trace.js";
import { WebConsoleServer } from "../src/web-console/server.js";
import {
  fetchLatestTicketSummary,
  mergeTicketSummary,
  resolveConfirmToastMeta,
  resolveTicketAbortToast,
  type TicketSummary,
} from "../web/src/api.js";
import { eq } from "drizzle-orm";

function parseSseFrames(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n\n")
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith("data:"))
    .map((chunk) => JSON.parse(chunk.slice(5).trim()) as Record<string, unknown>);
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.equal(predicate(), true, `condition not met within ${timeoutMs}ms`);
}

function setupWebHarness(options?: {
  clearMode?: "idle" | "cache";
  idleCommitAfterMinutes?: number;
  clearHotZoneAndArchive?: (uid: string) => Promise<boolean>;
  onConfirmAction?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    opts?: { requireConfirmToken?: boolean },
  ) => Promise<string>;
  onConfirmActionDetailed?: WebConsoleServer["deps"] extends never
    ? never
    : ConstructorParameters<typeof WebConsoleServer>[0]["onConfirmActionDetailed"];
}) {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
    tokensPerSecond: 10000,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "hato-p2-accept-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = `HATO_TEST_TOKEN_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const secretToken = "secret-token-p2-accept";
  process.env[tokenEnvName] = secretToken;

  const defaultCfg = createDefaultHatoConfig();
  defaultCfg.paths.prompts_dir = promptsDir;
  defaultCfg.paths.workspaces_dir = join(tempDir, "workspaces");
  defaultCfg.paths.skills_dir = join(tempDir, "skills");
  defaultCfg.web = {
    ...defaultCfg.web,
    console: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      auth_token_env: tokenEnvName,
    },
  };
  writeHatoConfig(hatoTomlPath, defaultCfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `
[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const bus = new EventBus();
  const actorLock = new ActorLock();
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const liveTraceTracker = new LiveTraceTracker();
  const personaRuntime = new PersonaRuntime(currentConfig, modelRegistry, proxyRouter, repo);
  const compactionManager = new CompactionManager(
    {
      clearMode: options?.clearMode ?? "idle",
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 4,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 0.001,
      idleCommitAfterMinutes: options?.idleCommitAfterMinutes ?? 0.001,
    },
    repo,
    actorLock,
    {
      summarizeBlock: async () => "summary",
      clearHotZoneAndArchive: options?.clearHotZoneAndArchive,
    },
  );
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  const coordinator = new TicketCoordinator({
    getHatoConfig: () => currentConfig,
    repo,
    router: {} as NeutralRouter,
    dispatcher: {
      dispatch: async () => ({ status: "done", summary: "ok" }),
      abort: async () => {},
      abortAll: async () => {},
    },
    bus,
  });

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => personaRuntime,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getCompactionManager: () => compactionManager,
    getTicketCoordinator: () => coordinator,
    onConfirmAction: options?.onConfirmAction,
    onConfirmActionDetailed: options?.onConfirmActionDetailed,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    getSlashDeps: () => ({
      repo,
      listModelSlots: () => [],
      listAvailableModels: () => [],
      setModelSlot: () => ({
        slot: "persona",
        target: "faux-provider/faux-persona-1",
        api: "hato-faux-api",
        baseUrl: "",
      }),
      reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
      forceCompact: async () => ({ compacted: false, message: "" }),
      resetContext: async () => ({ deletedCount: 0 }),
    }),
    reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
  });

  return {
    faux,
    tempDir,
    tokenEnvName,
    secretToken,
    dbHandle,
    repo,
    bus,
    actorLock,
    compactionManager,
    coordinator,
    server,
    cleanup: async () => {
      await server.stop();
      compactionManager.dispose();
      dbHandle.close();
      delete process.env[tokenEnvName];
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test("P2-4: bulk abortActiveForUserDetailed stops older needs_input & pending tickets past 55 newer done tickets and preserves non_cancellable", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();

    const confirmation = new ConfirmationService({ repo, bus });
    let releaseNonCancellable!: () => void;
    const nonCancellableGate = new Promise<void>((resolve) => {
      releaseNonCancellable = resolve;
    });
    confirmation.registerHandler(
      "non_cancel_op",
      async () => {
        await nonCancellableGate;
        return { ok: true, message: "finished" };
      },
      { cancellable: false },
    );

    const abortedByDispatcher: string[] = [];
    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router: {} as NeutralRouter,
      dispatcher: {
        dispatch: async () => ({ status: "done", summary: "ok" }),
        abort: async (ticketId) => {
          abortedByDispatcher.push(ticketId);
        },
        abortAll: async () => {},
      },
      bus,
      onAbortGenericConfirm: (ticketId) => confirmation.abortTicket(ticketId),
    });

    // Older active tickets: 1 needs_input, 1 pending, 1 non_cancellable generic confirm.
    repo.createTicket({
      id: "t_old_needs_input",
      canonicalUserId: "owner",
      status: "needs_input",
      backend: "pi",
      briefTitle: "旧待补充工单",
      originChannel: "web",
      progressNote: "waiting",
    });
    repo.createTicket({
      id: "t_old_pending",
      canonicalUserId: "owner",
      status: "pending",
      backend: "pi",
      briefTitle: "旧排队工单",
      originChannel: "web",
      progressNote: "pending",
    });
    const nonCancelReq = await confirmation.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      briefTitle: "不可取消操作",
      progressNote: "awaiting",
      promptText: "请确认不可取消操作",
      kind: "non_cancel_op",
      payload: {},
    });

    // Force older updatedAt timestamps so all 3 active tickets sit strictly behind 55 newer done tickets.
    const baseOldTs = 1_700_000_000_000;
    handle.db
      .update(tickets)
      .set({ updatedAt: baseOldTs })
      .where(eq(tickets.id, "t_old_needs_input"))
      .run();
    handle.db
      .update(tickets)
      .set({ updatedAt: baseOldTs + 1 })
      .where(eq(tickets.id, "t_old_pending"))
      .run();
    handle.db
      .update(tickets)
      .set({ updatedAt: baseOldTs + 2 })
      .where(eq(tickets.id, nonCancelReq.ticketId))
      .run();

    // Start the non_cancellable execution so it transitions to `running` and remains active.
    const runningConfirmPromise = confirmation.handleConfirmActionDetailed(
      nonCancelReq.ticketId,
      true,
      nonCancelReq.confirmToken,
    );
    await waitForCondition(() => repo.getTicket(nonCancelReq.ticketId)?.status === "running");
    handle.db
      .update(tickets)
      .set({ updatedAt: baseOldTs + 3 })
      .where(eq(tickets.id, nonCancelReq.ticketId))
      .run();

    // Insert 55 newer `done` tickets.
    for (let i = 1; i <= 55; i++) {
      const id = `t_done_${String(i).padStart(2, "0")}`;
      repo.createTicket({
        id,
        canonicalUserId: "owner",
        status: "done",
        backend: "pi",
        briefTitle: `已完成工单 ${i}`,
        originChannel: "web",
        progressNote: "done",
      });
      handle.db
        .update(tickets)
        .set({ updatedAt: baseOldTs + 1000 + i })
        .where(eq(tickets.id, id))
        .run();
    }

    const bulk = await coordinator.abortActiveForUserDetailed("owner");

    const stoppedIds = bulk.stopped.map((t) => t.id).sort();
    assert.deepEqual(stoppedIds, ["t_old_needs_input", "t_old_pending"]);
    assert.equal(repo.getTicket("t_old_needs_input")?.status, "cancelled");
    assert.equal(repo.getTicket("t_old_pending")?.status, "cancelled");
    assert.deepEqual(abortedByDispatcher.sort(), ["t_old_needs_input", "t_old_pending"]);

    assert.equal(bulk.nonCancellable.length, 1);
    assert.equal(bulk.nonCancellable[0]?.id, nonCancelReq.ticketId);
    assert.equal(repo.getTicket(nonCancelReq.ticketId)?.status, "running");

    // Also verify cursor pagination across >50 active tickets with a non_cancellable ticket inside page 1.
    for (let i = 1; i <= 55; i++) {
      const id = `t_extra_pending_${String(i).padStart(2, "0")}`;
      repo.createTicket({
        id,
        canonicalUserId: "owner",
        status: "pending",
        backend: "pi",
        briefTitle: `批量排队 ${i}`,
        originChannel: "web",
        progressNote: "pending",
      });
      handle.db
        .update(tickets)
        .set({ updatedAt: baseOldTs + 5000 + i })
        .where(eq(tickets.id, id))
        .run();
    }
    const pageBulk = await coordinator.abortActiveForUserDetailed("owner");
    assert.equal(pageBulk.stopped.length, 55);
    assert.equal(pageBulk.nonCancellable.length, 1);
    assert.equal(pageBulk.nonCancellable[0]?.id, nonCancelReq.ticketId);

    releaseNonCancellable();
    const confirmResult = await runningConfirmPromise;
    assert.equal(confirmResult.outcome, "approved");
  } finally {
    handle.close();
  }
});

test("P2-5 Scenario A: cancelling a queued Web message restores idle compaction timer and executes real scheduled clear", async () => {
  let archiveCount = 0;
  const ctx = setupWebHarness({
    clearMode: "idle",
    idleCommitAfterMinutes: 0.001, // 60ms
    clearHotZoneAndArchive: async () => {
      archiveCount += 1;
      return true;
    },
  });

  try {
    const addr = await ctx.server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = {
      Authorization: `Bearer ${ctx.secretToken}`,
      "Content-Type": "application/json",
    };

    ctx.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "第一句对话",
      createdAt: Date.now() - 200,
    });
    ctx.compactionManager.recordInteraction("owner", Date.now() - 200);
    assert.equal((ctx.compactionManager as any).timers.size, 1);

    let lockEntered!: () => void;
    const lockEnteredPromise = new Promise<void>((resolve) => {
      lockEntered = resolve;
    });
    let releaseLock!: () => void;
    const holdLockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const bgLock = ctx.actorLock.run("owner", async () => {
      lockEntered();
      await holdLockPromise;
    });
    await lockEnteredPromise;

    const turnId = "turn-queued-cancel-a";
    const sendPromise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "排队中的消息", turnId }),
    });

    // Wait until the Web request registered its turn and called beginTurn (clearing timer).
    await waitForCondition(() => (ctx.compactionManager as any).timers.size === 0);

    const stopRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ turnId }),
    });
    assert.equal(stopRes.status, 200);

    const sendRes = await sendPromise;
    assert.equal(sendRes.status, 200);
    const events = parseSseFrames(await sendRes.text());
    assert.equal(events.some((e) => e.type === "aborted"), true);

    // Timer must be restored immediately after cancellation even before bgLock releases.
    assert.equal((ctx.compactionManager as any).timers.size, 1);
    assert.equal(archiveCount, 0);

    releaseLock();
    await bgLock;

    await waitForCondition(() => archiveCount === 1, 2000, 15);
    assert.equal(archiveCount, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("P2-5 Scenario B: cancelling queued turn 2 does not prematurely compact during active turn 1, and server.stop/dispose prevent timer resurrection", async () => {
  let archiveCount = 0;
  const ctx = setupWebHarness({
    clearMode: "idle",
    idleCommitAfterMinutes: 0.001, // 60ms
    clearHotZoneAndArchive: async () => {
      archiveCount += 1;
      return true;
    },
  });

  try {
    const addr = await ctx.server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = {
      Authorization: `Bearer ${ctx.secretToken}`,
      "Content-Type": "application/json",
    };

    // Seed hot messages so silent idle clear has work to archive once triggered.
    ctx.repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "旧消息",
      createdAt: Date.now() - 200,
    });

    // Hold Turn 1 inside PersonaRuntime.handleUserBatch.
    const runtimeAny = ctx.server["deps"].getPersonaRuntime() as unknown as {
      handleUserBatch: (...args: unknown[]) => Promise<unknown>;
    };
    const origHandleUserBatch = runtimeAny.handleUserBatch.bind(runtimeAny);
    let turn1Entered!: () => void;
    const turn1EnteredPromise = new Promise<void>((resolve) => {
      turn1Entered = resolve;
    });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    let callIdx = 0;
    runtimeAny.handleUserBatch = async (...args: unknown[]) => {
      callIdx += 1;
      if (callIdx === 1) {
        turn1Entered();
        await turn1Gate;
        return {
          bubbles: ["回合1回复"],
          latencyMs: 5,
          ttftMs: 2,
          cacheHitRate: 0,
          tps: 10,
          toolCalls: 0,
          abortedByStop: false,
        };
      }
      return origHandleUserBatch(...args);
    };

    ctx.faux.setResponses([() => fauxAssistantMessage("回合1回复")]);

    const turn1Promise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "回合1", turnId: "turn-active-1" }),
    });
    await turn1EnteredPromise;

    const turn2Promise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "回合2", turnId: "turn-queued-2" }),
    });
    // Wait until Turn 2 is queued inside activeWebTurns.
    await waitForCondition(() => (ctx.compactionManager as any).activeTurnCount.get("owner") === 2);

    // Cancel queued Turn 2 while Turn 1 is still active.
    const stop2Res = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ turnId: "turn-queued-2" }),
    });
    assert.equal(stop2Res.status, 200);
    const turn2Res = await turn2Promise;
    assert.equal(turn2Res.status, 200);

    // Wait longer than idleCommitAfterMinutes (60ms) while Turn 1 is STILL running.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal((ctx.compactionManager as any).timers.size, 0);
    assert.equal(archiveCount, 0);

    // Now let Turn 1 complete normally.
    releaseTurn1();
    const turn1Res = await turn1Promise;
    assert.equal(turn1Res.status, 200);
    const turn1Events = parseSseFrames(await turn1Res.text());
    assert.equal(turn1Events.some((e) => e.type === "assistant_bubbles"), true);

    assert.equal((ctx.compactionManager as any).timers.size, 1);
    await waitForCondition(() => archiveCount === 1, 2000, 15);
    assert.equal(archiveCount, 1);

    // Verify server.stop() + compaction.dispose() prevent timer resurrection on cancelled turn.
    const endTurnAfterStop = ctx.compactionManager.beginTurn("owner");
    await ctx.server.stop();
    endTurnAfterStop({ completed: false, skipReschedule: true });
    assert.equal((ctx.compactionManager as any).timers.size, 0);

    const endTurnBeforeDispose = ctx.compactionManager.beginTurn("owner");
    ctx.compactionManager.dispose();
    endTurnBeforeDispose({ completed: false });
    assert.equal((ctx.compactionManager as any).timers.size, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("P2-6: expired/finished/valid confirm outcomes across ConfirmationService, TicketCoordinator, WebConsoleServer, and frontend UI helpers", async () => {
  let confirmationService!: ConfirmationService;
  const ctx = setupWebHarness({
    onConfirmActionDetailed: (ticketId, approved, confirmToken, opts) =>
      confirmationService.handleConfirmActionDetailed(ticketId, approved, {
        confirmToken,
        requireConfirmToken: opts?.requireConfirmToken,
      }),
  });

  try {
    confirmationService = new ConfirmationService({
      repo: ctx.repo,
      bus: ctx.bus,
      onFallbackConfirmDetailed: (ticketId, approved, tokenOrOpts) =>
        ctx.coordinator.handleConfirmActionDetailed(ticketId, approved, tokenOrOpts),
    });
    confirmationService.registerHandler("test_op", async () => ({
      ok: true,
      message: "执行完成",
    }));

    const addr = await ctx.server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = {
      Authorization: `Bearer ${ctx.secretToken}`,
      "Content-Type": "application/json",
    };

    // 1. Generic ConfirmationService ticket with rotated token.
    const req = await confirmationService.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      briefTitle: "高危操作",
      progressNote: "awaiting",
      promptText: "第 1 轮确认操作",
      kind: "test_op",
      payload: { step: 1 },
    });
    const oldToken = req.confirmToken;
    const newToken = "tok_round_2";
    const oldPayload = JSON.parse(ctx.repo.getTicket(req.ticketId)!.resultJson!) as Record<string, unknown>;
    ctx.repo.updateTicket(req.ticketId, {
      resultJson: JSON.stringify({
        ...oldPayload,
        confirm_token: newToken,
        confirm_action: "第 2 轮确认操作：清理缓存",
      }),
    });

    // Old token with approved: true AND approved: false must both return outcome: "expired".
    for (const approved of [true, false]) {
      const resp = await fetch(`${baseUrl}/api/tickets/confirm`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ticketId: req.ticketId, approved, confirmToken: oldToken }),
      });
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as { ok: boolean; outcome: string; message: string };
      assert.equal(body.ok, true);
      assert.equal(body.outcome, "expired");
      assert.equal(body.message, EXPIRED_CONFIRM_MESSAGE);

      const toastMeta = resolveConfirmToastMeta(body, approved);
      assert.notEqual(toastMeta.title, "已确认执行");
      assert.notEqual(toastMeta.title, "已取消工单");
      assert.equal(toastMeta.title, "确认按钮已过期");
    }

    // Drawer refresh helper fetches latest confirmToken & confirmPrompt from /api/tickets?ticketId=...
    const refreshed = await fetchLatestTicketSummary(req.ticketId, async (id) => {
      const r = await fetch(`${baseUrl}/api/tickets?ticketId=${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${ctx.secretToken}` },
      });
      return (await r.json()) as { tickets: any[] };
    });
    assert.equal(refreshed?.confirmToken, newToken);
    assert.equal(refreshed?.confirmPrompt, "第 2 轮确认操作：清理缓存");

    // Current token approves cleanly -> outcome: "approved".
    const okResp = await fetch(`${baseUrl}/api/tickets/confirm`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ticketId: req.ticketId, approved: true, confirmToken: newToken }),
    });
    const okBody = (await okResp.json()) as { ok: boolean; outcome: string; message: string };
    assert.equal(okBody.outcome, "approved");
    assert.equal(resolveConfirmToastMeta(okBody, true).title, "已确认执行");

    // Subsequent click after ticket finished -> outcome: "already_finished".
    for (const approved of [true, false]) {
      const finResp = await fetch(`${baseUrl}/api/tickets/confirm`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ticketId: req.ticketId, approved, confirmToken: newToken }),
      });
      const finBody = (await finResp.json()) as { ok: boolean; outcome: string; message: string };
      assert.equal(finBody.outcome, "already_finished");
      const toastMeta = resolveConfirmToastMeta(finBody, approved);
      assert.notEqual(toastMeta.title, "已确认执行");
      assert.notEqual(toastMeta.title, "已取消工单");
      assert.equal(toastMeta.title, "工单状态已变更");
    }

    // 2. TicketCoordinator direct fallback path (worker awaiting_confirm ticket).
    ctx.repo.createTicket({
      id: "t_worker_confirm",
      canonicalUserId: "owner",
      status: "awaiting_confirm",
      backend: "pi",
      briefTitle: "Worker 高危操作",
      originChannel: "web",
      progressNote: "awaiting",
    });
    ctx.repo.updateTicket("t_worker_confirm", {
      resultJson: JSON.stringify({
        confirm_token: "worker_tok_2",
        confirm_action: "执行 rm -rf /tmp/test",
      }),
    });

    const staleWorkerApprove = await ctx.coordinator.handleConfirmActionDetailed(
      "t_worker_confirm",
      true,
      { confirmToken: "worker_tok_1", requireConfirmToken: true },
    );
    assert.equal(staleWorkerApprove.outcome, "expired");

    const staleWorkerCancel = await ctx.coordinator.handleConfirmActionDetailed(
      "t_worker_confirm",
      false,
      { confirmToken: "worker_tok_1", requireConfirmToken: true },
    );
    assert.equal(staleWorkerCancel.outcome, "expired");

    const validWorkerCancel = await fetch(`${baseUrl}/api/tickets/confirm`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ticketId: "t_worker_confirm",
        approved: false,
        confirmToken: "worker_tok_2",
      }),
    });
    const cancelBody = (await validWorkerCancel.json()) as {
      ok: boolean;
      outcome: string;
      message: string;
    };
    assert.equal(cancelBody.outcome, "cancelled");
    assert.equal(resolveConfirmToastMeta(cancelBody, false).title, "已取消工单");

    const afterCancelRefreshed = await fetchLatestTicketSummary("t_worker_confirm", async (id) => {
      const r = await fetch(`${baseUrl}/api/tickets?ticketId=${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${ctx.secretToken}` },
      });
      return (await r.json()) as { tickets: any[] };
    });
    assert.equal(afterCancelRefreshed?.status, "cancelled");

    // 3. Legacy string-only onConfirmAction callback path on WebConsoleServer.
    let legacyConfirmation!: ConfirmationService;
    const legacyCtx = setupWebHarness({
      onConfirmAction: (ticketId, approved, confirmToken, opts) =>
        legacyConfirmation.handleConfirmAction(ticketId, approved, {
          confirmToken,
          requireConfirmToken: opts?.requireConfirmToken,
        }),
    });
    try {
      legacyConfirmation = new ConfirmationService({
        repo: legacyCtx.repo,
        bus: legacyCtx.bus,
        onFallbackConfirm: (ticketId, approved, tokenOrOpts) =>
          legacyCtx.coordinator.handleConfirmAction(ticketId, approved, tokenOrOpts),
      });
      const legacyAddr = await legacyCtx.server.start();
      assert.ok(legacyAddr);
      const legacyBase = `http://${legacyAddr.host}:${legacyAddr.port}`;
      const legacyHeaders = {
        Authorization: `Bearer ${legacyCtx.secretToken}`,
        "Content-Type": "application/json",
      };
      legacyCtx.repo.createTicket({
        id: "t_legacy_confirm",
        canonicalUserId: "owner",
        status: "awaiting_confirm",
        backend: "pi",
        briefTitle: "Legacy 确认",
        originChannel: "web",
        progressNote: "awaiting",
      });
      legacyCtx.repo.updateTicket("t_legacy_confirm", {
        resultJson: JSON.stringify({ confirm_token: "legacy_tok_2" }),
      });

      const legacyExpired = await fetch(`${legacyBase}/api/tickets/confirm`, {
        method: "POST",
        headers: legacyHeaders,
        body: JSON.stringify({
          ticketId: "t_legacy_confirm",
          approved: true,
          confirmToken: "legacy_tok_1",
        }),
      });
      const legacyExpiredBody = (await legacyExpired.json()) as {
        ok: boolean;
        outcome: string;
        message: string;
      };
      assert.equal(legacyExpiredBody.outcome, "expired");
    } finally {
      await legacyCtx.cleanup();
    }
  } finally {
    await ctx.cleanup();
  }
});

test("Fix 1: abortActiveForUserDetailed snapshots all 51 active tickets before async abort and surfaces process_exit_unconfirmed", async () => {
  for (const disableListAll of [false, true]) {
    const handle = openDatabase(":memory:");
    try {
      const rawRepo = new HatoRepository(handle.db);
      const repo = disableListAll
        ? (new Proxy(rawRepo, {
            get(target, prop, receiver) {
              if (prop === "listAllActiveTickets") return undefined;
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          }) as HatoRepository)
        : rawRepo;

      const bus = new EventBus();
      const cfg = createDefaultHatoConfig();
      const baseTs = 1_710_000_000_000;

      // Create 51 active tickets ordered from newest (#01) to oldest (#51, initially on page 2).
      for (let i = 1; i <= 51; i++) {
        const id = `t_bulk_${String(i).padStart(2, "0")}`;
        rawRepo.createTicket({
          id,
          canonicalUserId: "owner",
          status: "running",
          backend: "codex-cli",
          briefTitle: `任务 ${i}`,
          originChannel: "web",
          progressNote: "running",
        });
        handle.db
          .update(tickets)
          .set({ updatedAt: baseTs + (100 - i) })
          .where(eq(tickets.id, id))
          .run();
      }

      const id51 = "t_bulk_51";
      let mutated51MidAbort = false;
      const coordinator = new TicketCoordinator({
        getHatoConfig: () => cfg,
        repo,
        router: {} as NeutralRouter,
        dispatcher: {
          execute: async () => ({} as any),
          resume: async () => ({} as any),
          abort: async (ticketId) => {
            await new Promise((r) => setTimeout(r, 1));
            if (!mutated51MidAbort && ticketId === "t_bulk_10") {
              mutated51MidAbort = true;
              // Ticket #51 emits a normal progress update while page 1 tickets are still aborting,
              // jumping its updatedAt ahead of page 1's tail cursor.
              rawRepo.updateTicket(id51, { progressNote: "仍在输出进度" });
            }
            if (ticketId === "t_bulk_02") {
              return { processExitUnconfirmed: true, unconfirmedPids: [42424] };
            }
          },
          abortAll: async () => {},
        },
        bus,
      });

      const res = await coordinator.abortActiveForUserDetailed("owner");
      assert.equal(mutated51MidAbort, true);
      assert.equal(res.stopped.length, 51);
      assert.equal(res.nonCancellable.length, 0);
      assert.equal(res.exitUnconfirmed?.length, 1);
      assert.equal(res.exitUnconfirmed?.[0]?.id, "t_bulk_02");
      assert.match(res.exitUnconfirmed?.[0]?.message ?? "", /进程退出尚未确认/);

      for (let i = 1; i <= 51; i++) {
        const id = `t_bulk_${String(i).padStart(2, "0")}`;
        assert.equal(rawRepo.getTicket(id)?.status, "cancelled", `${id} should be cancelled`);
      }

      const summaryMsg = formatBulkStopMessage(
        res.stopped,
        res.nonCancellable,
        res.exitUnconfirmed ?? [],
      );
      assert.match(summaryMsg, /已停止 51 个后台任务/);
      assert.match(summaryMsg, /进程退出尚未确认/);
    } finally {
      handle.close();
    }
  }
});

test("Fix 2: mergeTicketSummary & buildTicketSummaryView preserve round-2 confirm state against out-of-order stale GET under identical updatedAt", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    const sameTs = 1_720_000_000_000;

    repo.createTicket({
      id: "t_rev_race",
      canonicalUserId: "owner",
      status: "awaiting_confirm",
      backend: "codex-cli",
      briefTitle: "多轮确认工单",
      originChannel: "web",
      progressNote: "等待第 1 轮确认",
    });
    repo.updateTicket("t_rev_race", {
      resultJson: JSON.stringify({
        confirm_token: "tok_round_1",
        confirm_action: "第 1 轮：确认读取配置",
      }),
    });
    handle.db
      .update(tickets)
      .set({ updatedAt: sameTs })
      .where(eq(tickets.id, "t_rev_race"))
      .run();

    const round1Row = repo.getTicket("t_rev_race")!;
    assert.equal(round1Row.revision, 2);
    const staleDetailGetView = buildTicketSummaryView(round1Row) as TicketSummary;
    assert.equal(staleDetailGetView.revision, 2);
    assert.equal(staleDetailGetView.confirmToken, "tok_round_1");

    // Advance to round 2 within the exact same millisecond timestamp (e.g. running -> awaiting_confirm).
    repo.updateTicket("t_rev_race", {
      status: "running",
      progressNote: "正在执行第 1 轮",
    });
    repo.updateTicket("t_rev_race", {
      status: "awaiting_confirm",
      progressNote: "等待第 2 轮确认",
      resultJson: JSON.stringify({
        confirm_token: "tok_round_2",
        confirm_action: "第 2 轮：确认写入生产配置",
      }),
    });
    handle.db
      .update(tickets)
      .set({ updatedAt: sameTs })
      .where(eq(tickets.id, "t_rev_race"))
      .run();

    const round2Row = repo.getTicket("t_rev_race")!;
    assert.equal(round2Row.revision, 4);
    assert.equal(round2Row.updatedAt, sameTs);
    const sseRound2View = buildTicketSummaryView(round2Row) as TicketSummary;
    assert.equal(sseRound2View.revision, 4);
    assert.equal(sseRound2View.confirmToken, "tok_round_2");

    // Sequence: Round 1 -> SSE pushes Round 2 -> delayed GET returns Round 1.
    let state: TicketSummary | null = null;
    state = mergeTicketSummary(state, staleDetailGetView);
    assert.equal(state.confirmToken, "tok_round_1");

    state = mergeTicketSummary(state, sseRound2View);
    assert.equal(state.confirmToken, "tok_round_2");
    assert.equal(state.confirmPrompt, "第 2 轮：确认写入生产配置");

    // Late Round 1 detail GET arrives with identical updatedAt but older revision (2 < 4): must be ignored!
    state = mergeTicketSummary(state, staleDetailGetView);
    assert.equal(state.revision, 4);
    assert.equal(state.confirmToken, "tok_round_2");
    assert.equal(state.confirmPrompt, "第 2 轮：确认写入生产配置");

    // Fallback without revision uses updatedAt monotonicity, and switching ticketId replaces cleanly.
    const noRevNew: TicketSummary = { ...sseRound2View, revision: undefined, updatedAt: sameTs + 10 };
    const noRevOld: TicketSummary = { ...staleDetailGetView, revision: undefined, updatedAt: sameTs };
    assert.equal(mergeTicketSummary(noRevNew, noRevOld).confirmToken, "tok_round_2");

    const otherTicket: TicketSummary = { ...staleDetailGetView, id: "t_other_ticket" };
    assert.equal(mergeTicketSummary(state, otherTicket).id, "t_other_ticket");
  } finally {
    handle.close();
  }
});

test("Fix 3(a) & 3(b): CompactionManager re-checks activity after acquiring actorLock and refreshes lastInteractionAt on long-turn completion", async () => {
  // Scenario (a): Queued idle commit / silent clear waiting on actorLock aborts & reschedules when a new turn arrives.
  const handleA = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handleA.db);
    const lock = new ActorLock();
    for (let i = 1; i <= 12; i++) {
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "web",
        role: i % 2 === 1 ? "user" : "assistant",
        content: `历史消息 ${i}`,
        createdAt: 1000 + i,
      });
    }

    let summarizeCalls = 0;
    const cacheMgr = new CompactionManager(
      {
        clearMode: "cache",
        hotMessagesHighWatermark: 60,
        hotMessagesKeepAfterCompact: 4,
        minMessagesToCompact: 8,
        preCompactAfterMinutes: 0.5,
        idleCommitAfterMinutes: 1,
      },
      repo,
      lock,
      {
        summarizeBlock: async () => {
          summarizeCalls += 1;
          return "不应提交的摘要";
        },
      },
    );

    // Pretend user was quiet for 5 minutes so idle commit initially qualifies.
    cacheMgr.recordInteraction("owner", Date.now() - 5 * 60_000);
    (cacheMgr as any).clearUserTimers("owner");

    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((r) => {
      releaseHolder = r;
    });
    let holderEntered!: () => void;
    const holderEnteredPromise = new Promise<void>((r) => {
      holderEntered = r;
    });
    const heldLock = lock.run("owner", async () => {
      holderEntered();
      await holderGate;
    });
    await holderEnteredPromise;

    // Queue idle commit behind held actorLock.
    const queuedCommit = cacheMgr.runIdleCommit("owner", { enforceIdleDeadline: true });

    // While queued waiting for actorLock, a new user interaction arrives (and finishes or is active).
    cacheMgr.recordInteraction("owner", Date.now());
    (cacheMgr as any).clearUserTimers("owner");

    releaseHolder();
    await heldLock;

    const committed = await queuedCommit;
    assert.equal(committed, false);
    assert.equal(summarizeCalls, 0);
    assert.equal(repo.getWorkingMemory("owner").summaryText, "");
    // Rescheduled cache timers based on refreshed lastInteractionAt.
    assert.equal((cacheMgr as any).timers.has("owner"), true);
    cacheMgr.dispose();
  } finally {
    handleA.close();
  }

  // Scenario (b): Long turn lasting longer than scheduledDeferMinutes / idleCommitAfterMinutes does NOT clear right on completion.
  const handleB = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handleB.db);
    const lock = new ActorLock();
    const t0 = Date.parse("2026-11-29T16:25:00Z"); // 00:25 Asia/Shanghai
    repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "帮我跑一个超长推理回合",
      createdAt: t0,
    });
    repo.getWorkingMemory("owner");

    let archivedCount = 0;
    let compactionCfg: import("../src/memory/compaction.js").CompactionConfig = {
      clearMode: "scheduled",
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 4,
      minMessagesToCompact: 8,
      preCompactAfterMinutes: 10,
      idleCommitAfterMinutes: 20,
      scheduledClearTime: "01:00",
      scheduledDeferMinutes: 30,
      timezone: "Asia/Shanghai",
    };
    const schedMgr = new CompactionManager(
      () => compactionCfg,
      repo,
      lock,
      {
        summarizeBlock: async () => "sum",
        listActiveUserIds: () => ["owner"],
        clearHotZoneAndArchive: async (uid) => {
          archivedCount += 1;
          repo.resetWorkingContext(uid, t0);
          return true;
        },
      },
    );

    // Start a long turn at 00:25 that holds actorLock until 01:05 (40m > 30m scheduledDeferMinutes).
    const endTurn = schedMgr.beginTurn("owner", t0);
    let releaseTurnLock!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurnLock = r;
    });
    let sweepQueued = false;

    const turnExecution = lock.run("owner", async () => {
      await turnGate;
      // Turn finishes at 01:05 inside actorLock's finally, just like main.ts & server.ts.
      endTurn({ completed: true, nowMs: t0 + 40 * 60_000 });
    });

    // At 01:00 (t0 + 35m, already > 30m since turn started!), daily scheduled sweep triggers and waits on actorLock.
    const sweepPromise = (async () => {
      sweepQueued = true;
      return schedMgr.evaluateScheduledClearForUser("owner", t0 + 35 * 60_000);
    })();
    await waitForCondition(() => sweepQueued);

    // Finish the long turn at 01:05 and release actorLock.
    releaseTurnLock();
    await turnExecution;
    const clearedDuringOrRightAfterTurn = await sweepPromise;

    assert.equal(clearedDuringOrRightAfterTurn, false);
    assert.equal(archivedCount, 0);
    assert.equal((schedMgr as any).scheduledDeferTimers.has("owner"), true);

    // Immediately after turn end (01:06, only 1m after 01:05 turn end), scheduled clear MUST still defer!
    const cleared1mAfterTurnEnd = await schedMgr.evaluateScheduledClearForUser(
      "owner",
      t0 + 41 * 60_000,
    );
    assert.equal(cleared1mAfterTurnEnd, false);
    assert.equal(archivedCount, 0);

    // Only after 30+ minutes of silence following turn completion (01:36 = t0 + 71m) does it clear!
    const clearedAfterQuietWindow = await schedMgr.evaluateScheduledClearForUser(
      "owner",
      t0 + 71 * 60_000,
    );
    assert.equal(clearedAfterQuietWindow, true);
    assert.equal(archivedCount, 1);

    // Also verify idle mode long turn refreshes lastInteractionAt on endTurn so runSilentIdleClear defers & reschedules.
    repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "web",
      role: "user",
      content: "第二轮长回合",
      createdAt: Date.now() - 10 * 60_000,
    });
    compactionCfg = {
      clearMode: "idle",
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 4,
      minMessagesToCompact: 8,
      preCompactAfterMinutes: 1,
      idleCommitAfterMinutes: 1,
    };
    schedMgr.syncScheduleMode();
    const endIdleLongTurn = schedMgr.beginTurn("owner", Date.now() - 5 * 60_000);
    endIdleLongTurn({ completed: true, nowMs: Date.now() });
    const prematureIdleClear = await schedMgr.runSilentIdleClear("owner", {
      enforceIdleDeadline: true,
    });
    assert.equal(prematureIdleClear, false);
    assert.equal(archivedCount, 1);
    assert.equal((schedMgr as any).timers.has("owner"), true);

    schedMgr.dispose();
  } finally {
    handleB.close();
  }
});

test("Fix 4: /api/tickets never hides older active tickets past >20 finished ones, and /api/tickets/abort returns structured outcomes with accurate toast metadata", async () => {
  let confirmationService!: ConfirmationService;
  let forceExitUnconfirmed = false;
  const ctx = setupWebHarness();

  try {
    confirmationService = new ConfirmationService({
      repo: ctx.repo,
      bus: ctx.bus,
    });
    let releaseNonCancellable!: () => void;
    const nonCancellableGate = new Promise<void>((r) => {
      releaseNonCancellable = r;
    });
    confirmationService.registerHandler(
      "locked_op",
      async () => {
        await nonCancellableGate;
        return { ok: true, message: "locked done" };
      },
      { cancellable: false },
    );

    // Wire coordinator with onAbortGenericConfirm and controllable processExitUnconfirmed.
    const wiredCoordinator = new TicketCoordinator({
      getHatoConfig: () => loadHatoConfig(join(ctx.tempDir, "hato.toml")),
      repo: ctx.repo,
      router: {} as NeutralRouter,
      dispatcher: {
        execute: async () => ({} as any),
        resume: async () => ({} as any),
        abort: async () =>
          forceExitUnconfirmed ? { processExitUnconfirmed: true, unconfirmedPids: [9999] } : undefined,
        abortAll: async () => {},
      },
      bus: ctx.bus,
      onAbortGenericConfirm: (ticketId) => confirmationService.abortTicket(ticketId),
    });
    (ctx.server as any).deps.getTicketCoordinator = () => wiredCoordinator;

    const addr = await ctx.server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = {
      Authorization: `Bearer ${ctx.secretToken}`,
      "Content-Type": "application/json",
    };

    const baseTs = 1_730_000_000_000;
    ctx.repo.createTicket({
      id: "t_very_old_active",
      canonicalUserId: "owner",
      status: "running",
      backend: "codex-cli",
      briefTitle: "长时运行中的旧工单",
      originChannel: "web",
      progressNote: "仍在运行",
    });
    ctx.dbHandle.db
      .update(tickets)
      .set({ updatedAt: baseTs })
      .where(eq(tickets.id, "t_very_old_active"))
      .run();

    for (let i = 1; i <= 25; i++) {
      const id = `t_recent_done_${String(i).padStart(2, "0")}`;
      ctx.repo.createTicket({
        id,
        canonicalUserId: "owner",
        status: "done",
        backend: "codex-cli",
        briefTitle: `已完成 ${i}`,
        originChannel: "web",
        progressNote: "done",
      });
      ctx.dbHandle.db
        .update(tickets)
        .set({ updatedAt: baseTs + 1000 + i })
        .where(eq(tickets.id, id))
        .run();
    }

    // 1. Default /api/tickets and ?scope=active both preserve t_very_old_active!
    const allResp = await fetch(`${baseUrl}/api/tickets`, { headers: authHeaders });
    assert.equal(allResp.status, 200);
    const allBody = (await allResp.json()) as { ok: boolean; tickets: TicketSummary[] };
    assert.equal(
      allBody.tickets.some((t) => t.id === "t_very_old_active"),
      true,
    );

    const activeResp = await fetch(`${baseUrl}/api/tickets?scope=active`, { headers: authHeaders });
    assert.equal(activeResp.status, 200);
    const activeBody = (await activeResp.json()) as { ok: boolean; tickets: TicketSummary[] };
    assert.deepEqual(
      activeBody.tickets.map((t) => t.id),
      ["t_very_old_active"],
    );

    // 2. Abort outcomes:
    // (a) "stopped"
    const stopResp = await fetch(`${baseUrl}/api/tickets/abort`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ticketId: "t_very_old_active" }),
    });
    const stopBody = (await stopResp.json()) as {
      ok: boolean;
      outcome: "stopped";
      message: string;
    };
    assert.equal(stopBody.ok, true);
    assert.equal(stopBody.outcome, "stopped");
    assert.deepEqual(resolveTicketAbortToast(stopBody), {
      title: "已中止后台任务",
      status: "info",
    });

    // (b) "already_finished"
    const finResp = await fetch(`${baseUrl}/api/tickets/abort`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ticketId: "t_recent_done_01" }),
    });
    const finBody = (await finResp.json()) as {
      ok: boolean;
      outcome: "already_finished";
      message: string;
    };
    assert.equal(finBody.outcome, "already_finished");
    assert.deepEqual(resolveTicketAbortToast(finBody), {
      title: "工单已结束",
      status: "info",
    });

    // (c) "non_cancellable"
    const lockedReq = await confirmationService.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      briefTitle: "不可取消阶段工单",
      progressNote: "awaiting",
      promptText: "确认执行",
      kind: "locked_op",
      payload: {},
    });
    const lockedExec = confirmationService.handleConfirmActionDetailed(
      lockedReq.ticketId,
      true,
      lockedReq.confirmToken,
    );
    await waitForCondition(() => ctx.repo.getTicket(lockedReq.ticketId)?.status === "running");

    const nonCancelResp = await fetch(`${baseUrl}/api/tickets/abort`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ticketId: lockedReq.ticketId }),
    });
    const nonCancelBody = (await nonCancelResp.json()) as {
      ok: boolean;
      outcome: "non_cancellable";
      message: string;
    };
    assert.equal(nonCancelBody.outcome, "non_cancellable");
    assert.deepEqual(resolveTicketAbortToast(nonCancelBody), {
      title: "当前阶段无法中止",
      status: "error",
    });

    releaseNonCancellable();
    await lockedExec;

    // (d) "process_exit_unconfirmed" (also test legacy `{ message }`-only stopTicket hook compatibility!)
    ctx.repo.createTicket({
      id: "t_unconfirmed_exit",
      canonicalUserId: "owner",
      status: "running",
      backend: "codex-cli",
      briefTitle: "顽固子进程工单",
      originChannel: "web",
      progressNote: "running",
    });
    forceExitUnconfirmed = true;
    (ctx.server as any).deps.stopTicket = async (_uid: string, tid: string) => {
      const r = await wiredCoordinator.abortTicketDetailed(tid);
      return { message: r.message };
    };

    const unconfResp = await fetch(`${baseUrl}/api/tickets/abort`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ticketId: "t_unconfirmed_exit" }),
    });
    const unconfBody = (await unconfResp.json()) as {
      ok: boolean;
      outcome: "process_exit_unconfirmed";
      message: string;
    };
    assert.equal(unconfBody.outcome, "process_exit_unconfirmed");
    assert.deepEqual(resolveTicketAbortToast(unconfBody), {
      title: "工单已中止，进程退出待确认",
      status: "error",
    });
  } finally {
    await ctx.cleanup();
  }
});
