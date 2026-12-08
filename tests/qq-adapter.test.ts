import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { QqAdapter, cleanQqFaceTags, splitQqText } from "../src/gateway/qq.js";
import { QqOpenApiClient } from "../src/gateway/qq-client.js";

describe("QQ Official Bot adapter", () => {
  it("exchanges and caches App Access Token, and refreshes on 401/11244", async () => {
    let tokenCalls = 0;
    let sendCalls = 0;
    const seenHeaders: Array<{ auth?: string; appid?: string }> = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/app/getAppAccessToken") {
          tokenCalls += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: `tok_${tokenCalls}`,
              expires_in: 7200,
            }),
          );
          return;
        }
        if (req.url === "/v2/users/openid_1/messages") {
          sendCalls += 1;
          seenHeaders.push({
            auth: req.headers.authorization,
            appid: String(req.headers["x-union-appid"] ?? ""),
          });
          seenBodies.push(JSON.parse(bodyStr) as Record<string, unknown>);
          if (sendCalls === 1) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: 11244, message: "token expired" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "msg_out_1", timestamp: "2026-11-17T10:00:00Z" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const proxyRouter = new ScopedProxyRouter([]);
      const client = new QqOpenApiClient({
        baseUrl,
        appId: "102000001",
        clientSecret: "sec_xyz",
        proxyRouter,
        tokenUrl: `${baseUrl}/app/getAppAccessToken`,
      });

      const out = await client.sendC2CMessage("openid_1", {
        content: "hello qq",
        msg_type: 0,
        msg_id: "in_1",
        msg_seq: 1,
      });

      assert.equal(out.id, "msg_out_1");
      assert.equal(tokenCalls, 2);
      assert.equal(sendCalls, 2);
      assert.equal(seenHeaders[0]?.auth, "QQBot tok_1");
      assert.equal(seenHeaders[0]?.appid, "102000001");
      assert.equal(seenHeaders[1]?.auth, "QQBot tok_2");
      assert.equal(seenBodies[1]?.msg_id, "in_1");
      assert.equal(seenBodies[1]?.msg_seq, 1);
    } finally {
      server.close();
    }
  });

  it("tracks passive msg_id & incremental msg_seq per user and splits long text", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "tok_ok", expires_in: 7200 }));
          return;
        }
        if (req.url === "/v2/users/owner_qq_1/messages") {
          sentPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: `m_${sentPayloads.length}` }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const cfg = createDefaultHatoConfig();
      cfg.gateway.qq.base_url = baseUrl;
      cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

      const inbound: Array<{ text: string; platformUserId: string }> = [];
      const adapter = new QqAdapter({
        config: cfg,
        appId: "102000001",
        clientSecret: "sec_xyz",
        proxyRouter: new ScopedProxyRouter([]),
        tokenUrl: `${baseUrl}/app/getAppAccessToken`,
        onInboundMessage: (msg) => inbound.push({ text: msg.text, platformUserId: msg.platformUserId }),
      });

      // Simulate inbound C2C event
      await (adapter as unknown as { handleC2CMessage: (evt: unknown) => Promise<void> }).handleC2CMessage({
        id: "inbound_msg_99",
        content: "  你好呀  ",
        timestamp: "2026-11-17T10:00:00Z",
        author: { user_openid: "owner_qq_1" },
      });

      assert.equal(inbound.length, 1);
      assert.equal(inbound[0]?.text, "你好呀");

      await adapter.sendBubbles("owner_qq_1", ["第一句", "第二句"], [0, 0]);
      assert.equal(sentPayloads.length, 2);
      assert.equal(sentPayloads[0]?.msg_id, "inbound_msg_99");
      assert.equal(sentPayloads[0]?.msg_seq, 1);
      assert.equal(sentPayloads[1]?.msg_id, "inbound_msg_99");
      assert.equal(sentPayloads[1]?.msg_seq, 2);

      const parts = splitQqText("a".repeat(2500), 2000);
      assert.equal(parts.length, 2);
    } finally {
      server.close();
    }
  });

  it("detects PNG sent as content_type='file' as image and converts it for model vision", async () => {
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const tempDir = mkdtempSync(join(tmpdir(), "hato-qq-att-"));
    const server = createServer((req, res) => {
      if (req.url === "/files/07_ref.png") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(tinyPng);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.sqlite = join(tempDir, "hato.db");
      cfg.gateway.qq.base_url = baseUrl;
      cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

      const inbound: Array<{
        attachments: Array<{ kind: string; mimeType?: string; localPath?: string }>;
        imagesCount: number;
      }> = [];
      const adapter = new QqAdapter({
        config: cfg,
        appId: "102000001",
        clientSecret: "sec_xyz",
        proxyRouter: new ScopedProxyRouter([]),
        onInboundMessage: (msg) =>
          inbound.push({
            attachments: msg.attachments,
            imagesCount: msg.images?.length ?? 0,
          }),
      });

      await (adapter as unknown as { handleC2CMessage: (evt: unknown) => Promise<void> }).handleC2CMessage({
        id: "inbound_file_img_1",
        content: "你自己看看",
        timestamp: "2026-11-21T08:57:05Z",
        author: { user_openid: "owner_qq_1" },
        attachments: [
          {
            filename: "07_服装02_居家休闲.png",
            content_type: "file",
            url: `${baseUrl}/files/07_ref.png`,
          },
        ],
      });

      assert.equal(inbound.length, 1);
      assert.equal(inbound[0]?.imagesCount, 1);
      assert.equal(inbound[0]?.attachments[0]?.kind, "image");
      assert.equal(inbound[0]?.attachments[0]?.mimeType, "image/png");
      assert.ok(inbound[0]?.attachments[0]?.localPath);
    } finally {
      server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("shares msg_seq across explicit replyToPlatformMsgId ack and subsequent passive sendBubbles", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "tok_ok", expires_in: 7200 }));
          return;
        }
        if (req.url === "/v2/users/owner_qq_1/messages") {
          sentPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: `m_${sentPayloads.length}` }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const cfg = createDefaultHatoConfig();
      cfg.gateway.qq.base_url = baseUrl;
      cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

      const adapter = new QqAdapter({
        config: cfg,
        appId: "102000001",
        clientSecret: "sec_xyz",
        proxyRouter: new ScopedProxyRouter([]),
        tokenUrl: `${baseUrl}/app/getAppAccessToken`,
        onInboundMessage: () => {},
      });

      await (adapter as unknown as { handleC2CMessage: (evt: unknown) => Promise<void> }).handleC2CMessage({
        id: "inbound_steer_1",
        content: "？？我没给你发链接啊",
        timestamp: "2026-11-21T13:43:00Z",
        author: { user_openid: "owner_qq_1" },
      });

      await adapter.sendText("owner_qq_1", "知道了", "inbound_steer_1");
      await adapter.sendBubbles("owner_qq_1", ["第一句", "第二句"], [0, 0]);
      await adapter.sendText("owner_qq_1", "第四句");
      await adapter.sendText("owner_qq_1", "第五句（超出被动上限转主动）");

      assert.equal(sentPayloads.length, 5);
      assert.equal(sentPayloads[0]?.msg_id, "inbound_steer_1");
      assert.equal(sentPayloads[0]?.msg_seq, 1);
      assert.equal(sentPayloads[1]?.msg_id, "inbound_steer_1");
      assert.equal(sentPayloads[1]?.msg_seq, 2);
      assert.equal(sentPayloads[2]?.msg_id, "inbound_steer_1");
      assert.equal(sentPayloads[2]?.msg_seq, 3);
      assert.equal(sentPayloads[3]?.msg_id, "inbound_steer_1");
      assert.equal(sentPayloads[3]?.msg_seq, 4);
      assert.equal(sentPayloads[4]?.msg_id, undefined);
      assert.equal(sentPayloads[4]?.msg_seq, undefined);
    } finally {
      server.close();
    }
  });
});

test("cleanQqFaceTags decodes base64 ext text and strips raw faceType tags", () => {
  assert.equal(
    cleanQqFaceTags('<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">你想不想看你的图片'),
    "[表情]你想不想看你的图片",
  );
  const namedExt = Buffer.from(JSON.stringify({ text: "/微笑" }), "utf8").toString("base64");
  assert.equal(
    cleanQqFaceTags(`你好<faceType=1,faceId="14",ext="${namedExt}">`),
    "你好[表情:微笑]",
  );
});

test("QqAdapter handles server op=7 reconnect cleanly without WARN or losing session", async () => {
  const origWarn = console.warn;
  const warnLogs: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/app/getAppAccessToken") {
        return Response.json({ access_token: "tok_ws_1", expires_in: 7200 });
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
          ws.send(JSON.stringify({ op: 0, s: 42, t: "READY", d: { session_id: "sess_op7_1" } }));
          setTimeout(() => {
            ws.send(JSON.stringify({ op: 7 }));
          }, 20);
        }
      },
    },
  });

  try {
    const cfg = createDefaultHatoConfig();
    cfg.gateway.qq.base_url = `http://127.0.0.1:${server.port}`;
    cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

    const adapter = new QqAdapter({
      config: cfg,
      appId: "102000001",
      clientSecret: "sec_xyz",
      proxyRouter: new ScopedProxyRouter([]),
      tokenUrl: `http://127.0.0.1:${server.port}/app/getAppAccessToken`,
      onInboundMessage: () => {},
    });

    const internal = adapter as unknown as {
      stopped: boolean;
      connectOnce: () => Promise<boolean>;
      sessionId: string;
      seq: number;
    };
    internal.stopped = false;
    const becameReady = await internal.connectOnce();

    assert.equal(becameReady, true);
    assert.equal(internal.sessionId, "sess_op7_1");
    assert.equal(internal.seq, 42);
    assert.equal(
      warnLogs.some((line) => line.includes("op=7") || line.includes("gateway disconnected")),
      false,
    );
  } finally {
    console.warn = origWarn;
    server.stop(true);
  }
});

test("QqAdapter streams 32MB attachments to disk and populates attachment.summary on oversize or download errors", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-qq-stream-att-"));
  const payload32Mb = Buffer.alloc(32 * 1024 * 1024, 0x61);
  let serverUrl = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/app/getAppAccessToken") {
        return Response.json({ access_token: "tok_stream", expires_in: 7200 });
      }
      if (url.pathname === "/files/CardTool%203.16.zip") {
        return new Response(payload32Mb, {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-length": String(payload32Mb.byteLength),
          },
        });
      }
      if (url.pathname === "/files/broken.bin") {
        return new Response("upstream error", { status: 502 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    serverUrl = `http://127.0.0.1:${server.port}`;
    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = join(tempDir, "hato.db");
    cfg.gateway.qq.base_url = serverUrl;
    cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

    const inbound: Array<import("../src/gateway/types.js").InboundMessage> = [];
    const adapter = new QqAdapter({
      config: cfg,
      appId: "102000001",
      clientSecret: "sec_xyz",
      proxyRouter: new ScopedProxyRouter([]),
      tokenUrl: `${serverUrl}/app/getAppAccessToken`,
      onInboundMessage: (msg) => {
        inbound.push(msg);
      },
    });

    await (adapter as unknown as { handleC2CMessage: (evt: unknown) => Promise<void> }).handleC2CMessage({
      id: "inbound_zip_32mb",
      content: "",
      timestamp: "2026-12-08T00:52:00Z",
      author: { user_openid: "owner_qq_1" },
      attachments: [
        {
          filename: "CardTool 3.16.zip",
          content_type: "application/zip",
          size: payload32Mb.byteLength,
          url: `${serverUrl}/files/CardTool%203.16.zip`,
        },
        {
          filename: "huge.iso",
          content_type: "application/octet-stream",
          size: 120 * 1024 * 1024,
          url: `${serverUrl}/files/huge.iso`,
        },
        {
          filename: "broken.bin",
          content_type: "application/octet-stream",
          size: 1024,
          url: `${serverUrl}/files/broken.bin`,
        },
      ],
    });

    assert.equal(inbound.length, 1);
    const atts = inbound[0]!.attachments;
    assert.equal(atts.length, 3);
    assert.ok(atts[0]?.localPath);
    assert.equal(statSync(atts[0]!.localPath!).size, payload32Mb.byteLength);
    assert.equal(atts[1]?.localPath, undefined);
    assert.match(atts[1]?.summary ?? "", /超过 100MB/);
    assert.equal(atts[2]?.localPath, undefined);
    assert.match(atts[2]?.summary ?? "", /HTTP 502/);
  } finally {
    server.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
  }
});
