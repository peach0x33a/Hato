import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ActorLock, EventBus } from "../src/bus/actor-bus.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { MessageDebouncer } from "../src/gateway/debouncer.js";
import { QqAdapter } from "../src/gateway/qq.js";
import { TelegramAdapter } from "../src/gateway/tg.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

test("shutdown flushes message still inside debounce window and processes it ONCE before DB closes", async () => {
  const actorLock = new ActorLock();
  const bus = new EventBus();
  let dbClosed = false;
  let processedCount = 0;
  let processedBeforeDbClose = false;

  bus.on("user_batch", ({ batch }) =>
    actorLock.run(batch.canonicalUserId, async () => {
      await new Promise((r) => setTimeout(r, 15));
      processedCount += 1;
      processedBeforeDbClose = !dbClosed;
    }),
  );

  const debouncer = new MessageDebouncer(250, (batch) => bus.emit({ type: "user_batch", batch }));
  debouncer.enqueue({
    channel: "tg",
    platformUserId: "1001",
    platformMsgId: "m1",
    canonicalUserId: "owner",
    text: "shutdown flush test",
    attachments: [],
    timestampMs: Date.now(),
  });

  assert.equal(debouncer.hasPending("owner"), true);
  assert.equal(processedCount, 0);

  await debouncer.flushNow();
  await debouncer.waitForIdle();
  debouncer.dispose();
  dbClosed = true;

  assert.equal(debouncer.hasPending("owner"), false);
  assert.equal(processedCount, 1);
  assert.equal(processedBeforeDbClose, true);
});

test("shutdown waits for timer-fired batch blocked on busy actorLock and processes it ONCE before closing", async () => {
  const actorLock = new ActorLock();
  const bus = new EventBus();
  let dbClosed = false;
  let processedCount = 0;
  let processedBeforeDbClose = false;

  bus.on("user_batch", ({ batch }) =>
    actorLock.run(batch.canonicalUserId, async () => {
      processedCount += 1;
      processedBeforeDbClose = !dbClosed;
    }),
  );

  let releaseLock!: () => void;
  const lockGate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const activeTurn = actorLock.run("owner", () => lockGate);

  const debouncer = new MessageDebouncer(20, (batch) => bus.emit({ type: "user_batch", batch }));
  debouncer.enqueue({
    channel: "tg",
    platformUserId: "1001",
    platformMsgId: "m2",
    canonicalUserId: "owner",
    text: "waiting on actorLock",
    attachments: [],
    timestampMs: Date.now(),
  });

  // Let debounce timer fire while actorLock is still held by activeTurn.
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(debouncer.hasPending("owner"), false);
  assert.equal(processedCount, 0);

  const shutdownPromise = (async () => {
    await debouncer.flushNow();
    await debouncer.waitForIdle();
    debouncer.dispose();
    dbClosed = true;
  })();

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dbClosed, false);
  assert.equal(processedCount, 0);

  releaseLock();
  await activeTurn;
  await shutdownPromise;

  assert.equal(processedCount, 1);
  assert.equal(processedBeforeDbClose, true);
  assert.equal(dbClosed, true);
});

test("TelegramAdapter.stop() triggered from inside its own inbound handler does not deadlock", async () => {
  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [1001];

  let adapter!: TelegramAdapter;
  let stopCompleted = false;

  adapter = new TelegramAdapter({
    config: cfg,
    botToken: "123456:TEST_TOKEN",
    proxyRouter: new ScopedProxyRouter([]),
    onInboundMessage: async () => {
      await adapter.stop();
      stopCompleted = true;
    },
  });

  const internal = adapter as unknown as {
    inUpdateHandlerAls: { run: <T>(val: boolean, fn: () => T) => T };
    pendingStopTasks: Set<Promise<void>>;
  };

  let handlerPromise!: Promise<void>;
  await internal.inUpdateHandlerAls.run(true, async () => {
    const task = (async () => {
      await adapter.stop();
      stopCompleted = true;
    })();
    internal.pendingStopTasks.add(task);
    handlerPromise = task;
    await Promise.race([
      handlerPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("deadlock detected")), 500)),
    ]);
  });

  assert.equal(stopCompleted, true);
});

test("QqAdapter routes async command reply rejection to gateway error handler ONCE with no unhandledRejection", async () => {
  const origError = console.error;
  const errorLogs: string[] = [];
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.map((a) => String(a)).join(" "));
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  let commandExecCount = 0;
  let adapter: QqAdapter | null = null;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/app/getAppAccessToken") {
        return Response.json({ access_token: "tok_err_1", expires_in: 7200 });
      }
      if (url.pathname === "/gateway") {
        return Response.json({ url: `ws://127.0.0.1:${srv.port}/ws` });
      }
      if (url.pathname === "/ws" && srv.upgrade(req)) {
        return;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { op: number };
        if (msg.op === 2) {
          ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "sess_err_1" } }));
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                op: 0,
                s: 2,
                t: "C2C_MESSAGE_CREATE",
                d: {
                  id: "qq_msg_help_1",
                  content: "/help",
                  timestamp: new Date().toISOString(),
                  author: { user_openid: "owner_qq_1" },
                },
              }),
            );
          }, 15);
        }
      },
    },
  });

  try {
    const cfg = createDefaultHatoConfig();
    cfg.gateway.qq.base_url = `http://127.0.0.1:${server.port}`;
    cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

    adapter = new QqAdapter({
      config: cfg,
      appId: "102000001",
      clientSecret: "sec_xyz",
      proxyRouter: new ScopedProxyRouter([]),
      tokenUrl: `http://127.0.0.1:${server.port}/app/getAppAccessToken`,
      onInboundMessage: async (msg) => {
        if (msg.text === "/help") {
          commandExecCount += 1;
          await Promise.reject(new Error("simulated QQ send failure"));
        }
      },
    });

    await adapter.start();
    await new Promise((r) => setTimeout(r, 120));
    await adapter.stop();

    assert.equal(commandExecCount, 1);
    assert.equal(unhandled.length, 0);
    const matchingErrors = errorLogs.filter((line) =>
      line.includes("failed to handle C2C_MESSAGE_CREATE") && line.includes("simulated QQ send failure"),
    );
    assert.equal(matchingErrors.length, 1);
  } finally {
    await adapter?.stop().catch(() => undefined);
    process.off("unhandledRejection", onUnhandled);
    console.error = origError;
    server.stop(true);
  }
});

test("cross-platform QQ->TG fallback updates only the reminder row and preserves earlier TG reply mapping", () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-fallback-map-"));
  try {
    const dbHandle = openDatabase(join(dir, "test.db"));
    const repo = new HatoRepository(dbHandle.db);
    repo.ensureOwner({
      canonicalUserId: "u1",
      timezone: "Asia/Singapore",
      proactiveChannel: "qq",
    });

    const oldTgReply = repo.appendRawMessage({
      canonicalUserId: "u1",
      channel: "tg",
      platformMsgId: "tg_old_100",
      role: "assistant",
      content: "之前的TG回复",
      createdAt: 1000,
    });

    const reminder = repo.appendRawMessage({
      canonicalUserId: "u1",
      channel: "qq",
      platformMsgId: null,
      role: "assistant",
      content: "记得喝水",
      createdAt: 2000,
    });

    // Empty delivery receipt must preserve existing mapping untouched.
    repo.updateMessageDeliveryMapping(reminder.id, "tg", []);
    assert.equal(repo.findMessageByPlatformId("tg", "tg_old_100")?.id, oldTgReply.id);

    // Fallback delivery to TG attaches the new TG msg ID to the reminder row only.
    repo.updateMessageDeliveryMapping(reminder.id, "tg", ["tg_new_200"]);

    const resolvedOld = repo.findMessageByPlatformId("tg", "tg_old_100");
    assert.equal(resolvedOld?.id, oldTgReply.id);
    assert.equal(resolvedOld?.content, "之前的TG回复");

    const resolvedNew = repo.findMessageByPlatformId("tg", "tg_new_200");
    assert.equal(resolvedNew?.id, reminder.id);
    assert.equal(resolvedNew?.content, "记得喝水");
    assert.equal(resolvedNew?.channel, "tg");

    dbHandle.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
