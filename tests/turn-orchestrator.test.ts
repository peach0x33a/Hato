import { describe, expect, test } from "bun:test";
import { ActorLock } from "../src/bus/actor-bus.js";
import type { HatoConfig } from "../src/config/app.js";
import { TurnOrchestrator } from "../src/gateway/turn-orchestrator.js";
import type { ChannelAdapter, InboundBatch, InboundMessage } from "../src/gateway/types.js";
import type { ActiveTurnInterruptOutcome, PersonaTurnOutput } from "../src/persona/agent.js";
import type { IPersonaRuntime } from "../src/persona/runtime-interface.js";

function makeMsg(text: string, id = "m1", channel: "tg" | "qq" = "tg"): InboundMessage {
  return {
    canonicalUserId: "owner",
    originChannel: channel,
    originPlatformUserId: "u1",
    platformMsgId: id,
    text,
    attachments: [],
    receivedAt: Date.now(),
  };
}

function makeBatch(text: string, id = "m1", channel: "tg" | "qq" = "tg"): InboundBatch {
  return {
    canonicalUserId: "owner",
    originChannel: channel,
    originPlatformUserId: "u1",
    platformMsgIds: [id],
    messages: [makeMsg(text, id, channel)],
    combinedText: text,
    attachments: [],
    receivedAt: Date.now(),
  };
}

function makeDummyOutput(overrides?: Partial<PersonaTurnOutput>): PersonaTurnOutput {
  return {
    rawText: "",
    bubbles: ["ok"],
    earlyBubbles: [],
    silent: false,
    superseded: false,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    toolCalls: [],
    latencyMs: 1,
    ttftMs: 1,
    cacheHitRate: 0,
    tps: null,
    ...overrides,
  };
}

function createHarness(opts?: {
  confirmResult?: { handled: boolean; reply?: string };
  interruptOutcome?: ActiveTurnInterruptOutcome;
  handleUserBatchImpl?: (
    batch: InboundBatch,
    options?: Parameters<IPersonaRuntime["handleUserBatch"]>[2],
  ) => Promise<PersonaTurnOutput>;
}) {
  const actorLock = new ActorLock();
  const pendingDebouncer = new Set<string>();
  const enqueued: InboundMessage[] = [];
  const sentTexts: Array<{ text: string; replyTo?: string }> = [];
  const sentBubbles: string[][] = [];
  const updatedMsgIds: string[][] = [];
  let markTurnStartedCount = 0;
  let beginTurnEnded = 0;
  let recordedInteractions = 0;
  let checkedWatermarks = 0;
  let msgSeq = 0;

  const adapter: ChannelAdapter = {
    channel: "tg",
    start: async () => {},
    stop: async () => {},
    sendText: async (_targetId, text, replyTo) => {
      sentTexts.push({ text, replyTo });
    },
    sendBubbles: async (_targetId, bubbles) => {
      sentBubbles.push(bubbles);
      return bubbles.map(() => `plat_${++msgSeq}`);
    },
  };

  const personaRuntime = {
    handleIncomingDuringActiveTurn: () => opts?.interruptOutcome ?? { action: "none" },
    refreshTranscriptFromDb: () => {},
    handleUserBatch: async (
      batch: InboundBatch,
      _images?: unknown,
      options?: Parameters<IPersonaRuntime["handleUserBatch"]>[2],
    ) => {
      if (opts?.handleUserBatchImpl) {
        return opts.handleUserBatchImpl(batch, options);
      }
      return makeDummyOutput();
    },
  } as unknown as IPersonaRuntime;

  const orchestrator = new TurnOrchestrator({
    getConfig: () =>
      ({
        gateway: {
          bubbles: { delay_ms_range: [0, 0] },
        },
      }) as HatoConfig,
    getPersonaRuntime: () => personaRuntime,
    getAdapter: () => adapter,
    repo: {
      updateLatestAssistantPlatformMsgId: (_uid, _ch, ids) => {
        updatedMsgIds.push(ids);
      },
    },
    actorLock,
    debouncer: {
      enqueue: (msg) => {
        pendingDebouncer.add(msg.canonicalUserId);
        enqueued.push(msg);
      },
      hasPending: (uid) => pendingDebouncer.has(uid),
      discardUser: (uid) => {
        pendingDebouncer.delete(uid);
      },
    },
    confirmationService: {
      tryHandleConfirmText: async () => opts?.confirmResult ?? { handled: false },
    },
    compactionManager: {
      markTurnStarted: () => {
        markTurnStartedCount++;
      },
      beginTurn: () => () => {
        beginTurnEnded++;
      },
      checkHighWatermark: async () => {
        checkedWatermarks++;
      },
    },
    ticketCoordinator: {
      tryRouteInboundToTicket: async () => ({ handledByTicket: false }),
    },
    stickerService: {
      isCollectMode: () => false,
      saveFromLocalFile: async () => {
        throw new Error("unused");
      },
    },
    memoryCurator: {
      recordInteraction: () => {
        recordedInteractions++;
      },
    },
  });

  return {
    orchestrator,
    pendingDebouncer,
    enqueued,
    sentTexts,
    sentBubbles,
    updatedMsgIds,
    getStats: () => ({
      markTurnStartedCount,
      beginTurnEnded,
      recordedInteractions,
      checkedWatermarks,
    }),
  };
}

describe("TurnOrchestrator", () => {
  test("handleInboundMessage intercepts confirmation text without enqueuing debouncer", async () => {
    const h = createHarness({ confirmResult: { handled: true, reply: "已确认" } });
    await h.orchestrator.handleInboundMessage({
      msg: makeMsg("确认", "msg_42"),
      channel: "tg",
      sendText: async (text, replyTo) => {
        h.sentTexts.push({ text, replyTo });
      },
    });
    expect(h.sentTexts).toEqual([{ text: "已确认", replyTo: "msg_42" }]);
    expect(h.enqueued).toHaveLength(0);
    expect(h.getStats().markTurnStartedCount).toBe(0);
  });

  test("handleInboundMessage sends steer ack and skips debouncer when steered", async () => {
    const h = createHarness({ interruptOutcome: { action: "steered", shouldSendAck: true } });
    await h.orchestrator.handleInboundMessage({
      msg: makeMsg("补充一句", "qq_7", "qq"),
      channel: "qq",
      sendText: async (text, replyTo) => {
        h.sentTexts.push({ text, replyTo });
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.sentTexts).toEqual([{ text: "知道了", replyTo: "qq_7" }]);
    expect(h.enqueued).toHaveLength(0);
  });

  test("handleInboundMessage marks turn started and enqueues debouncer on normal message", async () => {
    const h = createHarness();
    await h.orchestrator.handleInboundMessage({
      msg: makeMsg("hello"),
      channel: "tg",
      sendText: async () => {},
    });
    expect(h.getStats().markTurnStartedCount).toBe(1);
    expect(h.enqueued).toHaveLength(1);
    expect(h.orchestrator.hasPendingInput("owner")).toBe(true);
  });

  test("enqueueUserBatch coalesces queued batches, sends early + trailing bubbles, and updates stats", async () => {
    const seenTexts: string[] = [];
    let releaseFirst!: () => void;
    const firstTurnGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let callCount = 0;

    const h = createHarness({
      handleUserBatchImpl: async (batch, options) => {
        callCount++;
        seenTexts.push(batch.combinedText);
        if (callCount === 1) {
          await firstTurnGate;
        }
        await options?.sendBubblesToUser?.(["early-1"]);
        return makeDummyOutput({ bubbles: ["tail-1"] });
      },
    });

    const p1 = h.orchestrator.enqueueUserBatch(makeBatch("first", "m1"));
    const p2 = h.orchestrator.enqueueUserBatch(makeBatch("second", "m2"));
    const p3 = h.orchestrator.enqueueUserBatch(makeBatch("third", "m3"));

    // p2 and p3 arrived while p1 is still in actorLock; release p1
    await new Promise((r) => setTimeout(r, 10));
    releaseFirst();
    await Promise.all([p1, p2, p3]);
    await new Promise((r) => setTimeout(r, 10));

    // Only one turn ran with all 3 batches merged (since p1 hadn't drained yet or p2+p3 coalesced)
    expect(seenTexts.join("\n")).toContain("first");
    expect(seenTexts.join("\n")).toContain("second");
    expect(seenTexts.join("\n")).toContain("third");
    expect(h.sentBubbles).toContainEqual(["early-1"]);
    expect(h.sentBubbles).toContainEqual(["tail-1"]);
    expect(h.updatedMsgIds[0]).toEqual(["plat_1", "plat_2"]);
    expect(h.getStats().recordedInteractions).toBe(1);
    expect(h.getStats().checkedWatermarks).toBe(1);
  });

  test("enqueueUserBatch handles superseded and abortedByStop without sending trailing bubbles", async () => {
    const hSuperseded = createHarness({
      handleUserBatchImpl: async () => makeDummyOutput({ superseded: true, bubbles: ["stale"] }),
    });
    await hSuperseded.orchestrator.enqueueUserBatch(makeBatch("hi"));
    expect(hSuperseded.sentBubbles).toHaveLength(0);
    expect(hSuperseded.getStats().recordedInteractions).toBe(0);

    const hStopped = createHarness({
      handleUserBatchImpl: async (_batch, options) => {
        await options?.sendBubblesToUser?.(["partial"]);
        return makeDummyOutput({ abortedByStop: true, bubbles: ["ignored-tail"] });
      },
    });
    await hStopped.orchestrator.enqueueUserBatch(makeBatch("hi"));
    expect(hStopped.sentBubbles).toEqual([["partial"]]);
    expect(hStopped.updatedMsgIds).toEqual([["plat_1"]]);
    expect(hStopped.getStats().recordedInteractions).toBe(0);
  });

  test("discardPendingUser clears pending debouncer and queue state", async () => {
    const h = createHarness();
    await h.orchestrator.handleInboundMessage({
      msg: makeMsg("hello"),
      channel: "tg",
      sendText: async () => {},
    });
    expect(h.orchestrator.hasPendingInput("owner")).toBe(true);
    h.orchestrator.discardPendingUser("owner");
    expect(h.orchestrator.hasPendingInput("owner")).toBe(false);
  });
});
