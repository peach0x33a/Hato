import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventBus } from "../src/bus/actor-bus.js";
import type {
  TicketLiveMetaUpdate,
  WorkerExecutionDispatcher,
} from "../src/contracts/worker.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { partitionTicketArtifacts } from "../src/dispatch/artifact-delivery.js";
import {
  formatBulkStopMessage,
  TicketCoordinator,
} from "../src/dispatch/coordinator.js";
import type { NeutralRouter } from "../src/dispatch/router.js";
import { parseWorkerMandate, type RouterDecision, type WorkerResult } from "../src/dispatch/schema.js";
import {
  buildTicketSummaryView,
  ConfirmationService,
  parseConfirmTokenFromResultJson,
} from "../src/gateway/confirmation.js";
import { buildConfirmCallbackData, parseConfirmCallbackData } from "../src/gateway/tg.js";
import type { InboundBatch } from "../src/gateway/types.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBatch(text: string, msgId = `pm_${Date.now()}_${Math.random()}`): InboundBatch {
  return {
    canonicalUserId: "owner",
    originChannel: "tg",
    combinedText: text,
    attachments: [],
    latestPlatformMsgId: msgId,
    firstTimestampMs: Date.now(),
    lastTimestampMs: Date.now(),
  };
}

function setupRepo() {
  const dbHandle = openDatabase(":memory:");
  const repo = new HatoRepository(dbHandle.db);
  repo.ensureOwner({
    canonicalUserId: "owner",
    timezone: "Asia/Shanghai",
    proactiveChannel: "tg",
  });
  return { dbHandle, repo };
}

test("Issue 1A: cancelling a needs_input ticket while classifier is pending prevents resurrection and duplicate reply", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    const classifierGate = createDeferred<{
      route: "reply_ticket" | "persona_chat";
      ticket_id?: string;
      objective_reply?: string;
    }>();

    let workerExecuteCount = 0;
    let workerResumeCount = 0;
    const dispatcher: WorkerExecutionDispatcher = {
      execute: async (ticket) => {
        workerExecuteCount += 1;
        return {
          ticket_id: ticket.ticketId,
          status: "done",
          narration_hint: "done",
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
        };
      },
      resume: async (ticket) => {
        workerResumeCount += 1;
        return {
          ticket_id: ticket.ticketId,
          status: "done",
          narration_hint: "resumed",
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
        };
      },
      abort: async () => {},
      abortAll: async () => {},
    };

    const router = {
      routeDelegation: async (): Promise<RouterDecision> => ({
        decision: "needs_input",
        brief_title: "需要补充信息",
        question: "请提供目标路径",
      }),
      classifyNeedsInputReply: async () => classifierGate.promise,
    } as unknown as NeutralRouter;

    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher,
      bus,
    });

    const ticket = repo.createTicket({
      id: "t_cancel_race",
      canonicalUserId: "owner",
      status: "needs_input",
      backend: "builtin-pi",
      briefTitle: "测试取消竞态",
      originChannel: "tg",
      mandateJson: JSON.stringify({
        workspace_mode: "isolated",
        workspace_dir: "/tmp/ws",
        is_host_repo: false,
        network: "egress",
        timeout_ms: 60000,
        skills: [],
        allowed_mcp_servers: [],
        confirm_before: [],
      }),
    });

    const msgCountBefore = repo.listRecentMessages("owner", 50).length;

    const routePromise = coordinator.tryRouteInboundToTicket(makeBatch("路径是 /tmp/a"));
    // Wait a microtask so classifyNeedsInputReply is awaiting classifierGate
    await Promise.resolve();

    const abortMsg = await coordinator.abortTicket(ticket.id);
    assert.match(abortMsg, /已中止工单/);
    assert.equal(repo.getTicket(ticket.id)?.status, "cancelled");

    classifierGate.resolve({
      route: "reply_ticket",
      ticket_id: ticket.id,
      objective_reply: "路径是 /tmp/a",
    });

    const routeRes = await routePromise;
    await coordinator.waitForIdle();

    assert.equal(routeRes.handledByTicket, false);
    assert.equal(repo.getTicket(ticket.id)?.status, "cancelled");
    assert.equal(workerExecuteCount, 0);
    assert.equal(workerResumeCount, 0);
    assert.equal(repo.listRecentMessages("owner", 50).length, msgCountBefore);
  } finally {
    dbHandle.close();
  }
});

test("Issue 1A: two concurrent replies for the same needs_input ticket only resume once", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    const gate1 = createDeferred<{
      route: "reply_ticket" | "persona_chat";
      ticket_id?: string;
      objective_reply?: string;
    }>();
    const gate2 = createDeferred<{
      route: "reply_ticket" | "persona_chat";
      ticket_id?: string;
      objective_reply?: string;
    }>();
    let callIdx = 0;
    let resumeCount = 0;

    const dispatcher: WorkerExecutionDispatcher = {
      execute: async () => {
        throw new Error("unexpected execute");
      },
      resume: async (ticket) => {
        resumeCount += 1;
        return {
          ticket_id: ticket.ticketId,
          status: "done",
          narration_hint: "ok",
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
        };
      },
      abort: async () => {},
      abortAll: async () => {},
    };

    const router = {
      routeDelegation: async () => {
        throw new Error("unexpected routeDelegation");
      },
      classifyNeedsInputReply: async () => {
        callIdx += 1;
        return callIdx === 1 ? gate1.promise : gate2.promise;
      },
    } as unknown as NeutralRouter;

    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher,
      bus,
    });

    const ticket = repo.createTicket({
      id: "t_conc_reply",
      canonicalUserId: "owner",
      status: "needs_input",
      backend: "builtin-pi",
      briefTitle: "并发回复",
      originChannel: "tg",
      mandateJson: JSON.stringify({
        workspace_mode: "isolated",
        workspace_dir: "/tmp/ws",
        is_host_repo: false,
        network: "egress",
        timeout_ms: 60000,
        skills: [],
        allowed_mcp_servers: [],
        confirm_before: [],
      }),
    });

    const p1 = coordinator.tryRouteInboundToTicket(makeBatch("回复1"));
    const p2 = coordinator.tryRouteInboundToTicket(makeBatch("回复2"));

    gate1.resolve({ route: "reply_ticket", ticket_id: ticket.id, objective_reply: "回复1" });
    gate2.resolve({ route: "reply_ticket", ticket_id: ticket.id, objective_reply: "回复2" });

    const [r1, r2] = await Promise.all([p1, p2]);
    await coordinator.waitForIdle();

    assert.equal([r1.handledByTicket, r2.handledByTicket].filter(Boolean).length, 1);
    assert.equal(resumeCount, 1);
    assert.equal(repo.getTicket(ticket.id)?.status, "done");
  } finally {
    dbHandle.close();
  }
});

test("Issue 1B: worker returning failed while abortTicket is cancelling preserves cancelled and emits no failure notification", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    const workerGate = createDeferred<WorkerResult>();
    const emittedResults: WorkerResult[] = [];
    bus.on("ticket_result", (ev) => {
      emittedResults.push(ev.result);
    });

    const dispatcher: WorkerExecutionDispatcher = {
      execute: async () => workerGate.promise,
      resume: async () => {
        throw new Error("unexpected resume");
      },
      abort: async (ticketId) => {
        // Simulate worker emitting failed right during dispatcher.abort()
        workerGate.resolve({
          ticket_id: ticketId,
          status: "failed",
          narration_hint: "aborted by signal",
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: ["aborted"],
        });
        // Even if backend cleanup throws, cancelled must be preserved
        throw new Error("backend cleanup socket closed");
      },
      abortAll: async () => {},
    };

    const router = {
      routeDelegation: async (): Promise<RouterDecision> => ({
        decision: "ticket",
        backend: "builtin-pi",
        brief_title: "执行任务",
        context_range: { from_msg_id: "m1", to_msg_id: "m2" },
        workspace_mode: "isolated",
      }),
      classifyNeedsInputReply: async () => ({ route: "persona_chat" as const }),
    } as unknown as NeutralRouter;

    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher,
      bus,
    });

    const { ticketId } = coordinator.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "tg",
      hint: "run task",
    });

    // Wait until ticket transitions to running and worker is awaiting workerGate
    for (let i = 0; i < 20 && repo.getTicket(ticketId)?.status !== "running"; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(repo.getTicket(ticketId)?.status, "running");

    const abortMsg = await coordinator.abortTicket(ticketId);
    await coordinator.waitForIdle();

    assert.match(abortMsg, /已中止工单/);
    assert.equal(repo.getTicket(ticketId)?.status, "cancelled");
    assert.equal(emittedResults.length, 0);
  } finally {
    dbHandle.close();
  }
});

test("Issue 2: deliverFiles survives two consecutive needs_input rounds across TicketCoordinator reconstruction, and defaults to false", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-deliver-files-"));
  const dbPath = join(tempDir, "hato.sqlite");
  const dbHandle1 = openDatabase(dbPath);
  try {
    const repo1 = new HatoRepository(dbHandle1.db);
    repo1.ensureOwner({
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      proactiveChannel: "tg",
    });
    const seedMsg = repo1.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "帮我生成报告并发给我",
    });

    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    cfg.paths.workspaces_dir = join(tempDir, "workspaces");

    let routerRound = 0;
    const makeRouter = (r: HatoRepository) =>
      ({
        routeDelegation: async (): Promise<RouterDecision> => {
          routerRound += 1;
          if (routerRound === 1) {
            return {
              decision: "needs_input",
              brief_title: "生成报告",
              question: "请问要什么格式？",
            };
          }
          if (routerRound === 2) {
            return {
              decision: "needs_input",
              brief_title: "生成报告",
              question: "请问标题叫什么？",
            };
          }
          const msgs = r.listRecentMessages("owner", 10);
          return {
            decision: "ticket",
            backend: "builtin-pi",
            brief_title: "生成报告",
            context_range: {
              from_msg_id: msgs[0]?.id ?? seedMsg.id,
              to_msg_id: msgs[msgs.length - 1]?.id ?? seedMsg.id,
            },
            workspace_mode: "isolated",
          };
        },
        classifyNeedsInputReply: async (input: {
          needsInputTickets: Array<{ id: string }>;
        }) => ({
          route: "reply_ticket" as const,
          ticket_id: input.needsInputTickets[0]!.id,
          objective_reply: "用户补充",
        }),
      }) as unknown as NeutralRouter;

    const dispatcher: WorkerExecutionDispatcher = {
      execute: async (ticket) => ({
        ticket_id: ticket.ticketId,
        status: "done",
        narration_hint: "报告已生成",
        verbatim_blocks: [],
        artifacts: [{ path: "/tmp/report.pdf", filename: "report.pdf", send_as: "file" }],
        required_secrets: [],
        caveats: [],
      }),
      resume: async () => {
        throw new Error("unexpected resume");
      },
      abort: async () => {},
      abortAll: async () => {},
    };

    // Instance 1: enqueue with deliverFiles: true -> hits needs_input round 1
    const coord1 = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo: repo1,
      router: makeRouter(repo1),
      dispatcher,
      bus,
    });
    const { ticketId } = coord1.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "tg",
      hint: "生成报告",
      deliverFiles: true,
    });
    await coord1.waitForIdle();
    assert.equal(repo1.getTicket(ticketId)?.status, "needs_input");
    assert.equal(repo1.getTicket(ticketId)?.mandateJson, null);
    dbHandle1.close();

    // Instance 2: reopen SQLite DB and reconstruct TicketCoordinator -> round 2 needs_input
    const dbHandle2 = openDatabase(dbPath);
    try {
      const repo2 = new HatoRepository(dbHandle2.db);
      const coord2 = new TicketCoordinator({
        getHatoConfig: () => cfg,
        repo: repo2,
        router: makeRouter(repo2),
        dispatcher,
        bus,
      });
      const res1 = await coord2.tryRouteInboundToTicket(makeBatch("PDF格式"));
      assert.equal(res1.handledByTicket, true);
      await coord2.waitForIdle();
      assert.equal(repo2.getTicket(ticketId)?.status, "needs_input");
      assert.equal(repo2.getTicket(ticketId)?.mandateJson, null);
    } finally {
      dbHandle2.close();
    }

    // Instance 3: reopen SQLite DB and reconstruct TicketCoordinator -> dispatch
    const dbHandle3 = openDatabase(dbPath);
    try {
      const repo3 = new HatoRepository(dbHandle3.db);
      const coord3 = new TicketCoordinator({
        getHatoConfig: () => cfg,
        repo: repo3,
        router: makeRouter(repo3),
        dispatcher,
        bus,
      });
      const res2 = await coord3.tryRouteInboundToTicket(makeBatch("年度总结"));
      assert.equal(res2.handledByTicket, true);
      await coord3.waitForIdle();

      const finalRow = repo3.getTicket(ticketId)!;
      assert.equal(finalRow.status, "done");
      const mandate = parseWorkerMandate(finalRow.mandateJson);
      assert.equal(mandate?.deliver_files, true);

      const partitioned = partitionTicketArtifacts({
        artifacts: [{ path: "/tmp/report.pdf", filename: "report.pdf", send_as: "file" }],
        canAutoSend: true,
        deliverFiles: Boolean(mandate?.deliver_files),
      });
      assert.equal(partitioned.autoDelivered.length, 1);
      assert.equal(partitioned.onDemand.length, 0);

      // Default (deliverFiles omitted) should NOT auto-deliver
      routerRound = 0;
      const { ticketId: defaultTicketId } = coord3.enqueueDelegation({
        canonicalUserId: "owner",
        originChannel: "tg",
        hint: "生成报告默认不自动发",
      });
      await coord3.waitForIdle();
      assert.equal(repo3.getTicket(defaultTicketId)?.status, "needs_input");
      await coord3.tryRouteInboundToTicket(makeBatch("PDF"));
      await coord3.waitForIdle();
      await coord3.tryRouteInboundToTicket(makeBatch("标题"));
      await coord3.waitForIdle();

      const defaultRow = repo3.getTicket(defaultTicketId)!;
      assert.equal(defaultRow.status, "done");
      const defaultMandate = parseWorkerMandate(defaultRow.mandateJson);
      assert.equal(Boolean(defaultMandate?.deliver_files), false);
      const defaultPartitioned = partitionTicketArtifacts({
        artifacts: [{ path: "/tmp/report.pdf", filename: "report.pdf", send_as: "file" }],
        canAutoSend: true,
        deliverFiles: Boolean(defaultMandate?.deliver_files),
      });
      assert.equal(defaultPartitioned.autoDelivered.length, 0);
      assert.equal(defaultPartitioned.onDemand.length, 1);
    } finally {
      dbHandle3.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Issue 3A: bare confirm asks to choose when 9 needs_input sit between 2 awaiting_confirm, and explicit confirm targets older ticket", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const service = new ConfirmationService({ repo, bus });
    const executed: string[] = [];
    service.registerHandler<{ label: string }>("op", async (_uid, payload) => {
      executed.push(payload.label);
      return { ok: true, message: payload.label };
    });

    const oldReq = await service.requestConfirm({
      canonicalUserId: "owner",
      channel: "tg",
      kind: "op",
      briefTitle: "旧待确认",
      progressNote: "waiting",
      promptText: "confirm old?",
      payload: { label: "old" },
    });

    for (let i = 0; i < 9; i++) {
      repo.createTicket({
        id: `t_wait_${i}`,
        canonicalUserId: "owner",
        status: "needs_input",
        backend: "builtin-pi",
        briefTitle: `追问 ${i}`,
        originChannel: "tg",
      });
    }

    const newReq = await service.requestConfirm({
      canonicalUserId: "owner",
      channel: "tg",
      kind: "op",
      briefTitle: "新待确认",
      progressNote: "waiting",
      promptText: "confirm new?",
      payload: { label: "new" },
    });

    const bareRes = await service.tryHandleConfirmText("owner", "确认");
    assert.equal(bareRes.handled, true);
    assert.match(bareRes.reply ?? "", /多个待确认工单/);
    assert.equal(executed.length, 0);
    assert.equal(repo.getTicket(oldReq.ticketId)?.status, "awaiting_confirm");
    assert.equal(repo.getTicket(newReq.ticketId)?.status, "awaiting_confirm");

    const explicitRes = await service.tryHandleConfirmText("owner", `确认 ${oldReq.ticketId}`);
    assert.equal(explicitRes.handled, true);
    assert.match(explicitRes.reply ?? "", /已确认并执行：old/);
    assert.deepEqual(executed, ["old"]);
    assert.equal(repo.getTicket(oldReq.ticketId)?.status, "done");
    assert.equal(repo.getTicket(newReq.ticketId)?.status, "awaiting_confirm");

    // Wrong user or already done
    const wrongUserRes = await service.tryHandleConfirmText("other_user", `确认 ${newReq.ticketId}`);
    assert.equal(wrongUserRes.handled, true);
    assert.match(wrongUserRes.reply ?? "", /未找到待确认的工单/);

    const alreadyDoneRes = await service.tryHandleConfirmText("owner", `确认 ${oldReq.ticketId}`);
    assert.equal(alreadyDoneRes.handled, true);
    assert.match(alreadyDoneRes.reply ?? "", /当前状态为 done/);
  } finally {
    dbHandle.close();
  }
});

test("Issue 3B: concurrent confirmations from two entry points execute handler/resume exactly once", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const service = new ConfirmationService({ repo, bus });
    const handlerGate = createDeferred<{ ok: boolean; message: string }>();
    let handlerCalls = 0;

    service.registerHandler<{ label: string }>("slow_op", async () => {
      handlerCalls += 1;
      return handlerGate.promise;
    });

    const req = await service.requestConfirm({
      canonicalUserId: "owner",
      channel: "tg",
      kind: "slow_op",
      briefTitle: "并发确认",
      progressNote: "waiting",
      promptText: "confirm?",
      payload: { label: "once" },
    });

    const p1 = service.handleConfirmAction(req.ticketId, true);
    const p2 = service.tryHandleConfirmText("owner", `确认 ${req.ticketId}`);

    handlerGate.resolve({ ok: true, message: "completed" });
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(handlerCalls, 1);
    assert.match(r1, /已确认并执行：completed/);
    assert.equal(r2.handled, true);
    assert.match(r2.reply ?? "", /无需确认/);
    assert.equal(repo.getTicket(req.ticketId)?.status, "done");
  } finally {
    dbHandle.close();
  }
});

test("Issue P1: two-round worker confirmation rejects stale round-1 token and Telegram callback_data stays under 64 bytes", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-confirm-p1-"));
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    cfg.paths.workspaces_dir = tempDir;

    let resumeCount = 0;
    const dispatcher: WorkerExecutionDispatcher = {
      execute: async (ticket) => ({
        ticket_id: ticket.ticketId,
        status: "awaiting_confirm",
        narration_hint: "round 1 confirm",
        confirm_action: "rm -rf /tmp/step1",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
      }),
      resume: async (ticket) => {
        resumeCount += 1;
        if (resumeCount === 1) {
          return {
            ticket_id: ticket.ticketId,
            status: "awaiting_confirm",
            narration_hint: "round 2 confirm",
            confirm_action: "rm -rf /tmp/step2",
            verbatim_blocks: [],
            artifacts: [],
            required_secrets: [],
            caveats: [],
          };
        }
        return {
          ticket_id: ticket.ticketId,
          status: "done",
          narration_hint: "all done",
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
        };
      },
      abort: async () => {},
      abortAll: async () => {},
    };

    const router = {
      routeDelegation: async (): Promise<RouterDecision> => ({
        decision: "dispatch",
        backend: "builtin-pi",
        brief_title: "两轮确认",
        workspace_mode: "isolated",
        network: "egress",
        skills: [],
        deliver_files: false,
        context_summary: "ctx",
        context_range: { from_msg_id: "m1", to_msg_id: "m1" },
      }),
    } as unknown as NeutralRouter;

    let confirmationService!: ConfirmationService;
    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher,
      bus,
      onAbortGenericConfirm: (ticketId) => confirmationService.abortTicket(ticketId),
    });
    confirmationService = new ConfirmationService({
      repo,
      bus,
      onFallbackConfirm: (ticketId, approved, confirmToken) =>
        coordinator.handleConfirmAction(ticketId, approved, confirmToken),
    });

    const { ticketId } = coordinator.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "tg",
      hint: "run two dangerous steps",
    });
    await coordinator.waitForIdle();

    const round1Row = repo.getTicket(ticketId)!;
    assert.equal(round1Row.status, "awaiting_confirm");
    const token1 = parseConfirmTokenFromResultJson(round1Row.resultJson);
    assert.ok(token1 && token1.length >= 8);

    // Telegram callback_data encoding & parsing (< 64 bytes) + legacy 3-part parsing
    const cbData1 = buildConfirmCallbackData(true, ticketId, token1);
    assert.ok(Buffer.byteLength(cbData1, "utf8") < 64);
    assert.deepEqual(parseConfirmCallbackData(cbData1), {
      approved: true,
      ticketId,
      confirmToken: token1,
    });
    assert.deepEqual(parseConfirmCallbackData(`hato_confirm:no:${ticketId}`), {
      approved: false,
      ticketId,
    });

    // Approve round 1 with token1
    const approve1Reply = await confirmationService.handleConfirmAction(ticketId, true, token1);
    assert.match(approve1Reply, /已确认执行工单/);
    await coordinator.waitForIdle();
    assert.equal(resumeCount, 1);

    const round2Row = repo.getTicket(ticketId)!;
    assert.equal(round2Row.status, "awaiting_confirm");
    const token2 = parseConfirmTokenFromResultJson(round2Row.resultJson);
    assert.ok(token2 && token2 !== token1);

    // Click stale round-1 button (token1) -> must reject without resuming Worker
    const staleApproveReply = await confirmationService.handleConfirmAction(ticketId, true, token1);
    assert.match(staleApproveReply, /已过期/);
    const staleCancelReply = await confirmationService.handleConfirmAction(ticketId, false, token1);
    assert.match(staleCancelReply, /已过期/);
    assert.equal(resumeCount, 1);
    assert.equal(repo.getTicket(ticketId)?.status, "awaiting_confirm");

    // Click round-2 button (token2) -> succeeds
    const approve2Reply = await confirmationService.handleConfirmAction(ticketId, true, token2);
    assert.match(approve2Reply, /已确认执行工单/);
    await coordinator.waitForIdle();
    assert.equal(resumeCount, 2);
    assert.equal(repo.getTicket(ticketId)?.status, "done");
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Issue P2: abortTicket respects non-cancellable and cancellable generic confirmation handlers", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    const dispatcher: WorkerExecutionDispatcher = {
      execute: async () => {
        throw new Error("not used");
      },
      resume: async () => {
        throw new Error("not used");
      },
      abort: async () => {},
      abortAll: async () => {},
    };
    const router = {} as unknown as NeutralRouter;

    let confirmationService!: ConfirmationService;
    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher,
      bus,
      onAbortGenericConfirm: (ticketId) => confirmationService.abortTicket(ticketId),
    });
    confirmationService = new ConfirmationService({
      repo,
      bus,
      onFallbackConfirm: (ticketId, approved, confirmToken) =>
        coordinator.handleConfirmAction(ticketId, approved, confirmToken),
    });

    // 1) Non-cancellable handler in flight
    const atomicStarted = createDeferred<void>();
    const atomicGate = createDeferred<{ ok: boolean; message: string }>();
    confirmationService.registerHandler<{ op: string }>("atomic_op", async () => {
      atomicStarted.resolve();
      return atomicGate.promise;
    });

    const atomicReq = await confirmationService.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      kind: "atomic_op",
      briefTitle: "不可取消操作",
      progressNote: "waiting",
      promptText: "confirm atomic?",
      payload: { op: "apply" },
    });

    const atomicConfirmPromise = confirmationService.handleConfirmAction(
      atomicReq.ticketId,
      true,
      atomicReq.confirmToken,
    );
    await atomicStarted.promise;

    const atomicAbortReply = await coordinator.abortTicket(atomicReq.ticketId);
    assert.match(atomicAbortReply, /不可取消/);
    assert.doesNotMatch(atomicAbortReply, /已中止/);
    assert.equal(repo.getTicket(atomicReq.ticketId)?.status, "running");

    atomicGate.resolve({ ok: true, message: "applied" });
    const atomicConfirmReply = await atomicConfirmPromise;
    assert.match(atomicConfirmReply, /已确认并执行：applied/);
    assert.equal(repo.getTicket(atomicReq.ticketId)?.status, "done");

    // 2) Cancellable handler honoring AbortSignal
    const cancellableStarted = createDeferred<void>();
    let observedAbort = false;
    let sideEffectCommitted = false;
    confirmationService.registerHandler<{ op: string }>(
      "cancellable_op",
      async (_uid, _payload, context) => {
        cancellableStarted.resolve();
        await new Promise<void>((resolve, reject) => {
          const sig = context?.signal;
          if (!sig) {
            resolve();
            return;
          }
          if (sig.aborted) {
            observedAbort = true;
            reject(new Error("aborted"));
            return;
          }
          sig.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        sideEffectCommitted = true;
        return { ok: true, message: "committed" };
      },
      { cancellable: true },
    );

    const cancelReq = await confirmationService.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      kind: "cancellable_op",
      briefTitle: "可取消操作",
      progressNote: "waiting",
      promptText: "confirm cancellable?",
      payload: { op: "wait" },
    });

    const cancelConfirmPromise = confirmationService.handleConfirmAction(
      cancelReq.ticketId,
      true,
      cancelReq.confirmToken,
    );
    await cancellableStarted.promise;

    const [cancelAbortReply, cancelConfirmReply] = await Promise.all([
      coordinator.abortTicket(cancelReq.ticketId),
      cancelConfirmPromise,
    ]);

    assert.equal(observedAbort, true);
    assert.equal(sideEffectCommitted, false);
    assert.match(cancelAbortReply, /已中止工单/);
    assert.match(cancelConfirmReply, /已取消工单/);
    assert.doesNotMatch(cancelConfirmReply, /已确认并执行/);
    assert.equal(repo.getTicket(cancelReq.ticketId)?.status, "cancelled");
  } finally {
    dbHandle.close();
  }
});

test("Round-3 P1: drawer/button confirm requires current token on both approve and cancel, while QQ text confirm still works", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-confirm-r3-p1-"));
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    cfg.paths.workspaces_dir = tempDir;

    let resumeCount = 0;
    const liveUpdates: TicketLiveMetaUpdate[] = [];

    const router = {
      classifyInbound: async () => ({ action: "new_task" }),
      routeDelegation: async (): Promise<RouterDecision> => ({
        action: "dispatch",
        backend: "builtin-pi",
        brief_title: "两轮确认工单",
        context_range: { from_msg_id: null, to_msg_id: null },
        mandate: {
          goal: "do two-round confirm",
          context: "",
          constraints: [],
          allowed_tools: ["read"],
          deliverables: [],
          workspace_dir: tempDir,
          timeout_sec: 30,
        },
        ack_message: "已派发",
      }),
    } as unknown as NeutralRouter;

    const dispatcher: WorkerExecutionDispatcher = {
      execute: async (ticket): Promise<WorkerResult> => ({
        ticket_id: ticket.ticketId,
        status: "awaiting_confirm",
        narration_hint: "round 1 confirm",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
        confirm_action: "执行第一轮高危操作",
      }),
      resume: async (ticket): Promise<WorkerResult> => {
        resumeCount += 1;
        if (resumeCount === 1) {
          return {
            ticket_id: ticket.ticketId,
            status: "awaiting_confirm",
            narration_hint: "round 2 confirm",
            verbatim_blocks: [],
            artifacts: [],
            required_secrets: [],
            caveats: [],
            confirm_action: "执行第二轮高危操作",
          };
        }
        return {
          ticket_id: ticket.ticketId,
          status: "done",
          narration_hint: "all done",
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [],
        };
      },
      abort: async () => undefined,
      abortAll: async () => undefined,
    };

    let coordinator!: TicketCoordinator;
    const confirmationService = new ConfirmationService({
      repo,
      bus,
      onFallbackConfirm: (ticketId, approved, tokenOrOpts) =>
        coordinator.handleConfirmAction(ticketId, approved, tokenOrOpts),
    });

    coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router,
      dispatcher,
      bus,
      activitySink: {
        emitTicketUpdate: (u) => {
          liveUpdates.push(u);
        },
      },
      onAbortGenericConfirm: (ticketId) => confirmationService.abortTicket(ticketId),
    });

    const { ticketId } = coordinator.enqueueDelegation({
      canonicalUserId: "owner",
      originChannel: "web",
      hint: "两轮确认测试",
    });
    await coordinator.waitForIdle();

    const round1Row = repo.getTicket(ticketId)!;
    assert.equal(round1Row.status, "awaiting_confirm");
    const token1 = parseConfirmTokenFromResultJson(round1Row.resultJson);
    assert.ok(token1);
    const round1View = buildTicketSummaryView(round1Row);
    assert.equal(round1View.confirmToken, token1);
    assert.equal(round1View.confirmPrompt, "执行第一轮高危操作");
    assert.equal(liveUpdates.at(-1)?.confirmToken, token1);

    // Advance to round 2 via window 1 with token1
    const r1Approve = await confirmationService.handleConfirmAction(ticketId, true, {
      confirmToken: token1,
      requireConfirmToken: true,
    });
    assert.match(r1Approve, /已确认执行工单/);
    await coordinator.waitForIdle();

    const round2Row = repo.getTicket(ticketId)!;
    assert.equal(round2Row.status, "awaiting_confirm");
    const token2 = parseConfirmTokenFromResultJson(round2Row.resultJson);
    assert.ok(token2);
    assert.notEqual(token2, token1);
    assert.equal(liveUpdates.at(-1)?.confirmToken, token2);

    // Window 2 stale approve & cancel with token1 must both fail without mutating round 2
    for (const approved of [true, false]) {
      const staleRes = await confirmationService.handleConfirmAction(ticketId, approved, {
        confirmToken: token1,
        requireConfirmToken: true,
      });
      assert.equal(staleRes, "该确认按钮已过期，请使用最新确认消息中的按钮。");
      assert.equal(repo.getTicket(ticketId)?.status, "awaiting_confirm");
      assert.equal(parseConfirmTokenFromResultJson(repo.getTicket(ticketId)?.resultJson), token2);
    }

    // Missing-token button (stale drawer or legacy 3-part TG button) must also fail on both approve and cancel
    for (const approved of [true, false]) {
      const missingRes = await confirmationService.handleConfirmAction(ticketId, approved, {
        requireConfirmToken: true,
      });
      assert.equal(missingRes, "该确认按钮已过期，请使用最新确认消息中的按钮。");
      assert.equal(repo.getTicket(ticketId)?.status, "awaiting_confirm");
      assert.equal(parseConfirmTokenFromResultJson(repo.getTicket(ticketId)?.resultJson), token2);
    }

    // Direct repo atomic guard rejects stale expectedResultJson
    assert.equal(
      repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        expectedResultJson: round1Row.resultJson ?? null,
      }),
      null,
    );

    // QQ text confirmation `确认 <id>` still works against round 2 without requiring token
    const textRes = await confirmationService.tryHandleConfirmText("owner", `确认 ${ticketId}`);
    assert.equal(textRes.handled, true);
    assert.match(textRes.reply ?? "", /已确认执行工单/);
    await coordinator.waitForIdle();
    assert.equal(repo.getTicket(ticketId)?.status, "done");
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Round-3 P2: bulk abortActiveForUserDetailed excludes non_cancellable generic confirms from stopped list", async () => {
  const { dbHandle, repo } = setupRepo();
  try {
    const bus = new EventBus();
    const cfg = createDefaultHatoConfig();
    const atomicStarted = createDeferred<void>();
    const atomicGate = createDeferred<{ ok: boolean; message: string }>();

    const dispatcher: WorkerExecutionDispatcher = {
      execute: async (ticket): Promise<WorkerResult> => ({
        ticket_id: ticket.ticketId,
        status: "done",
        narration_hint: "done",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
      }),
      resume: async (ticket): Promise<WorkerResult> => ({
        ticket_id: ticket.ticketId,
        status: "done",
        narration_hint: "done",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
      }),
      abort: async () => undefined,
      abortAll: async () => undefined,
    };

    const confirmationService = new ConfirmationService({ repo, bus });
    confirmationService.registerHandler<{ op: string }>(
      "atomic_op",
      async () => {
        atomicStarted.resolve();
        return atomicGate.promise;
      },
      { cancellable: false },
    );

    const coordinator = new TicketCoordinator({
      getHatoConfig: () => cfg,
      repo,
      router: {} as NeutralRouter,
      dispatcher,
      bus,
      onAbortGenericConfirm: (ticketId) => confirmationService.abortTicket(ticketId),
    });

    // 1) Cancellable running worker ticket
    repo.createTicket({
      id: "t_cancellable_worker",
      canonicalUserId: "owner",
      status: "running",
      backend: "builtin-pi",
      briefTitle: "可取消后台任务",
      originChannel: "web",
    });

    // 2) Non-cancellable executing generic confirmation ticket
    const atomicReq = await confirmationService.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      kind: "atomic_op",
      briefTitle: "不可取消配置变更",
      progressNote: "waiting",
      promptText: "apply atomic?",
      payload: { op: "config" },
    });
    const confirmPromise = confirmationService.handleConfirmAction(
      atomicReq.ticketId,
      true,
      atomicReq.confirmToken,
    );
    await atomicStarted.promise;

    const bulkRes = await coordinator.abortActiveForUserDetailed("owner");
    assert.deepEqual(bulkRes.stopped, [
      { id: "t_cancellable_worker", briefTitle: "可取消后台任务" },
    ]);
    assert.equal(bulkRes.nonCancellable.length, 1);
    assert.equal(bulkRes.nonCancellable[0]?.id, atomicReq.ticketId);

    const summaryMsg = formatBulkStopMessage(bulkRes.stopped, bulkRes.nonCancellable);
    assert.match(summaryMsg, /已停止 1 个后台任务：t_cancellable_worker/);
    assert.match(summaryMsg, /另有 1 个任务已进入不可取消的确认执行阶段/);

    assert.equal(repo.getTicket("t_cancellable_worker")?.status, "cancelled");
    assert.equal(repo.getTicket(atomicReq.ticketId)?.status, "running");

    atomicGate.resolve({ ok: true, message: "applied" });
    await confirmPromise;
    assert.equal(repo.getTicket(atomicReq.ticketId)?.status, "done");
  } finally {
    dbHandle.close();
  }
});
