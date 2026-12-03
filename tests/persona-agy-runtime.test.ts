import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxProvider } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  assertAgyPersonaCompliance,
  loadHatoConfig,
  resolvePersonaLoopConfig,
} from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import type { InboundBatch, InboundMessage } from "../src/gateway/types.js";
import { spawn } from "node:child_process";
import {
  buildCleanAgyEnv,
  isHatoToolsPermissionRequest,
  PersonaAcpSession,
} from "../src/persona/agy/acp-session.js";
import { HatoToolsHttpMcpServer } from "../src/persona/agy/mcp-server.js";
import { AgyPersonaRuntime } from "../src/persona/agy/runtime.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { BrowserRuntime } from "../src/browser/runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "hato-agy-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeBatch(text: string, id = "m1"): InboundBatch {
  const msg: InboundMessage = {
    canonicalUserId: "owner",
    channel: "tg",
    platformUserId: "12345",
    platformMsgId: id,
    text,
    attachments: [],
    timestampMs: Date.now(),
  };
  return {
    canonicalUserId: "owner",
    originChannel: "tg",
    originPlatformUserId: "12345",
    platformMsgIds: [id],
    firstTimestampMs: msg.timestampMs,
    combinedText: text,
    attachments: [],
    latestPlatformMsgId: id,
    lastTimestampMs: msg.timestampMs,
  };
}

describe("AgyPersonaRuntime compliance & unit guards", () => {
  test("assertAgyPersonaCompliance enforces local single-user constraints", () => {
    const base = createDefaultHatoConfig();
    base.persona = { loop: "agy" };
    base.owner.channels.tg.user_ids = [1001];
    base.owner.channels.qq.open_ids = [];
    base.web = {
      ...base.web,
      console: { enabled: true, host: "127.0.0.1", port: 3210, auth_token_env: "HATO_WEB_TOKEN" },
    };
    expect(() => assertAgyPersonaCompliance(base)).not.toThrow();

    const nonLoopback = structuredClone(base);
    nonLoopback.web!.console!.host = "0.0.0.0";
    expect(() => assertAgyPersonaCompliance(nonLoopback)).toThrow(/non-loopback/);

    const multiUser = structuredClone(base);
    multiUser.owner.channels.tg.user_ids = [1001, 1002];
    expect(() => assertAgyPersonaCompliance(multiUser)).toThrow(/single-user/);

    // builtin mode ignores agy-only compliance checks
    const builtinNonLoopback = structuredClone(nonLoopback);
    builtinNonLoopback.persona = { loop: "builtin" };
    expect(() => assertAgyPersonaCompliance(builtinNonLoopback)).not.toThrow();
    expect(resolvePersonaLoopConfig(createDefaultHatoConfig()).loop).toBe("builtin");
  });

  test("src/persona/agy contains no credential or keychain reading code", () => {
    const agyDir = join(process.cwd(), "src", "persona", "agy");
    const files = readdirSync(agyDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const content = readFileSync(join(agyDir, file), "utf8");
      expect(content).not.toMatch(/oauth_creds|google_accounts|keychain|security\s+find-generic-password|\.credentials\.json/i);
    }
  });

  test("isHatoToolsPermissionRequest allows mcp_hato_tools_* and denies builtin tools", () => {
    expect(isHatoToolsPermissionRequest({ title: "Run mcp_hato_tools_reply", kind: "other" })).toBe(true);
    expect(isHatoToolsPermissionRequest({ title: "Run mcp_hato_tools_slow_tool", kind: "other" })).toBe(true);
    expect(isHatoToolsPermissionRequest({ title: "ls /tmp", kind: "execute" })).toBe(false);
    expect(isHatoToolsPermissionRequest({ title: "Read /etc/hosts", kind: "read" })).toBe(false);
  });

  test("HatoToolsHttpMcpServer authenticates requests, filters core tools, streams reply, and bridges AgentTool", async () => {
    const replies: string[] = [];
    let noReplyReason: string | undefined;

    const fakeTools: AgentTool<any>[] = [
      {
        name: "recall_memory",
        label: "recall_memory",
        description: "Recall memory",
        parameters: { type: "object", properties: { query: { type: "string" } } } as any,
        execute: async (_id, params: { query?: string }) => ({
          content: [{ type: "text", text: `recalled:${params.query ?? ""}` }],
          details: {},
        }),
      },
      {
        name: "notebook_save",
        label: "notebook_save",
        description: "Non-core tool",
        parameters: { type: "object", properties: {} } as any,
        execute: async () => ({ content: [{ type: "text", text: "saved" }], details: {} }),
      },
    ];

    const mcpServer = new HatoToolsHttpMcpServer({
      getTools: () => fakeTools,
      coreToolsOnly: true,
    });
    mcpServer.setTurnSink({
      onReply: (text) => {
        replies.push(text);
      },
      onNoReply: (reason) => {
        noReplyReason = reason;
      },
    });

    try {
      const unauth = await fetch(mcpServer.getUrl(), { method: "POST" });
      expect(unauth.status).toBe(401);

      const transport = new StreamableHTTPClientTransport(new URL(mcpServer.getUrl()), {
        requestInit: {
          headers: { Authorization: `Bearer ${mcpServer.getBearerToken()}` },
        },
      });
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(transport);

      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain("reply");
      expect(names).toContain("no_reply");
      expect(names).toContain("recall_memory");
      expect(names).not.toContain("notebook_save");

      await client.callTool({ name: "reply", arguments: { text: "气泡1" } });
      await client.callTool({ name: "reply", arguments: { text: "气泡2" } });
      expect(replies).toEqual(["气泡1", "气泡2"]);

      const recallRes = await client.callTool({
        name: "recall_memory",
        arguments: { query: "猫咪" },
      });
      expect(JSON.stringify(recallRes.content)).toContain("recalled:猫咪");

      await client.callTool({ name: "no_reply", arguments: { reason: "quiet" } });
      expect(noReplyReason).toBe("quiet");

      await client.close();
    } finally {
      await mcpServer.close();
    }
  });
});

describe("AgyPersonaRuntime end-to-end with mock ACP agent", () => {
  function writeMockAcpScript(dir: string, seenPromptsPath: string): string {
    const scriptPath = join(dir, "mock-acp-agent.ts");
    const sdkClientPath = join(process.cwd(), "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const sdkHttpPath = join(process.cwd(), "node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js");
    writeFileSync(
      scriptPath,
      `
import { createInterface } from "node:readline";
import { existsSync, writeFileSync } from "node:fs";
import { Client } from ${JSON.stringify(sdkClientPath)};
import { StreamableHTTPClientTransport } from ${JSON.stringify(sdkHttpPath)};

const seenPromptsPath = ${JSON.stringify(seenPromptsPath)};
const seenPrompts: string[] = [];
let mcpSpec: { url: string; headers?: Array<{ name: string; value: string }> } | null = null;
let sessionCounter = 0;
let cancelled = false;
let mcpClient: Client | null = null;

async function ensureMcp() {
  if (mcpClient || !mcpSpec) return;
  const headers: Record<string, string> = {};
  for (const h of mcpSpec.headers ?? []) headers[h.name] = h.value;
  const transport = new StreamableHTTPClientTransport(new URL(mcpSpec.url), {
    requestInit: { headers },
  });
  mcpClient = new Client({ name: "mock-acp", version: "1.0.0" });
  await mcpClient.connect(transport);
}

function send(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentInfo: { name: "MockAgy", version: "1.5.20" },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (existsSync(seenPromptsPath + ".hold-init")) {
      writeFileSync(seenPromptsPath + ".in-init", "");
      while (existsSync(seenPromptsPath + ".hold-init")) await Bun.sleep(5);
    }
    mcpSpec = msg.params?.mcpServers?.[0] ?? null;
    const sid = "mock_sess_" + (++sessionCounter);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-4-hydrogen-low", options: [] }],
      },
    });
    return;
  }
  if (msg.method === "session/load") {
    mcpSpec = msg.params?.mcpServers?.[0] ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: [] },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel") {
    cancelled = true;
    return;
  }
  if (msg.method === "session/prompt") {
    cancelled = false;
    const promptBlocks = msg.params?.prompt ?? [];
    const text = promptBlocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\\n");
    seenPrompts.push(text);
    if (seenPromptsPath) {
      writeFileSync(seenPromptsPath, JSON.stringify(seenPrompts), "utf8");
    }
    await ensureMcp();

    // Emit raw agent_message_chunk text to verify AgyPersonaRuntime NEVER proxies raw text
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RAW_UNPROXIED_TEXT" } },
      },
    });

    if (text.includes("SLOW_CANCEL")) {
      await mcpClient!.callTool({ name: "reply", arguments: { text: "半截气泡" } });
      for (let i = 0; i < 40; i++) {
        if (cancelled) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("SILENT_TURN")) {
      await mcpClient!.callTool({ name: "no_reply", arguments: { reason: "nothing to say" } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 80, totalTokens: 190 } },
      });
      return;
    }

    if (text.includes("WAIT_FOR_STEER")) {
      writeFileSync(seenPromptsPath + ".in-prompt", "");
      while (!existsSync(seenPromptsPath + ".finish-prompt")) await Bun.sleep(5);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.includes("STEER_FIRST")) {
      await new Promise((r) => setTimeout(r, 120));
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("STEER_SECOND")) {
      await mcpClient!.callTool({ name: "reply", arguments: { text: "收到插话" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    await mcpClient!.callTool({ name: "reply", arguments: { text: "第一条" } });
    await mcpClient!.callTool({ name: "reply", arguments: { text: "第二条" } });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 150, totalTokens: 370 },
      },
    });
  }
});
`,
      "utf8",
    );
    return scriptPath;
  }

  function makeRuntime(steerDebounceMs?: number) {
    const tempDir = makeTempDir();
    const hatoTomlPath = join(tempDir, "hato.toml");
    const modelsTomlPath = join(tempDir, "models.toml");
    const sqlitePath = join(tempDir, "hato.db");
    const seenPromptsPath = join(tempDir, "seen-prompts.json");

    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = sqlitePath;
    cfg.persona = {
      loop: "agy",
      agy: {
        command: "bun",
        model: "gemini-4-hydrogen-low",
        steer_debounce_ms: steerDebounceMs,
      },
    };
    writeHatoConfig(hatoTomlPath, cfg, { backup: false });
    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-persona-1", name: "Faux Persona" }],
      tokensPerSecond: 10000,
    });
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

    const mockAcpPath = writeMockAcpScript(tempDir, seenPromptsPath);

    const hatoConfig = loadHatoConfig(hatoTomlPath);
    const dbHandle = openDatabase(sqlitePath);
    const repo = new HatoRepository(dbHandle.db);
    const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
      extraProviders: [faux.provider],
    });
    const proxyRouter = new ScopedProxyRouter([]);
    const browserRuntime = new BrowserRuntime(hatoConfig, modelRegistry, proxyRouter, undefined, repo);

    const runtime = new AgyPersonaRuntime(
      hatoConfig,
      modelRegistry,
      proxyRouter,
      repo,
      browserRuntime,
      null,
      hatoTomlPath,
      null,
      {
        workspaceDir: join(tempDir, "agy-ws"),
        extraAcpArgs: [mockAcpPath],
      },
    );

    return {
      runtime, repo, seenPromptsPath,
      async close() {
        await runtime.dispose();
        await browserRuntime.dispose();
        dbHandle.close();
      },
    };
  }

  async function waitForFile(path: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!existsSync(path)) {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for mock ACP handshake");
      await Bun.sleep(5);
    }
  }

  test("AgyPersonaRuntime persists and delivers a redelivered steer once when the active prompt finishes", async () => {
    const { runtime, repo, seenPromptsPath, close } = makeRuntime();
    try {
      const turn = runtime.handleUserBatch(makeBatch("WAIT_FOR_STEER", "first"));
      await waitForFile(seenPromptsPath + ".in-prompt");
      const message: InboundMessage = {
        canonicalUserId: "owner", channel: "tg", platformUserId: "12345", platformMsgId: "follow-up",
        text: "STEER_SECOND", attachments: [], timestampMs: Date.now(),
      };
      // Media is handed back to the gateway for a full, multimodal turn.
      const imageMessage: InboundMessage = {
        ...message, platformMsgId: "image", text: "see image", attachments: [{ kind: "image", filename: "photo.png" }],
      };
      expect(runtime.handleIncomingDuringActiveTurn(imageMessage).action).toBe("none");
      expect(runtime.handleIncomingDuringActiveTurn(message).action).toBe("steered");
      expect(runtime.handleIncomingDuringActiveTurn({ ...message }).action).toBe("steered");
      writeFileSync(seenPromptsPath + ".finish-prompt", "");
      expect((await turn).bubbles).toEqual(["收到插话"]);
      const seen: string[] = JSON.parse(readFileSync(seenPromptsPath, "utf8"));
      expect(seen.filter((entry) => entry.includes(message.text))).toEqual([message.text]);
      expect(repo.listRecentMessages("owner").filter((entry) => entry.platformMsgId === message.platformMsgId)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test("AgyPersonaRuntime sends zero prompts when stopped during session initialization", async () => {
    const { runtime, seenPromptsPath, close } = makeRuntime();
    const controller = new AbortController();
    try {
      writeFileSync(seenPromptsPath + ".hold-init", "");
      const turn = runtime.handleUserBatch(makeBatch("cancel before ready"), [], { signal: controller.signal });
      await waitForFile(seenPromptsPath + ".in-init");
      controller.abort();
      expect((await turn).abortedByStop).toBe(true);
      rmSync(seenPromptsPath + ".hold-init");
      const next = await runtime.handleUserBatch(makeBatch("next turn", "next"));
      expect(next.bubbles).toEqual(["第一条", "第二条"]);
      const seen: string[] = JSON.parse(readFileSync(seenPromptsPath, "utf8"));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toStartWith("next turn");
    } finally {
      await close();
    }
  });

  test("handles multi-bubble reply, no_reply, steer, cancel+#1916 backfill, resetSession, and compaction fallback", async () => {
    const { runtime, repo, seenPromptsPath, close } = makeRuntime(0);
    try {
      // 1. Multi-bubble reply & raw text NOT proxied
      const streamed1: string[] = [];
      const out1 = await runtime.handleUserBatch(makeBatch("你好呀", "m1"), [], {
        sendBubblesToUser: async (b) => {
          streamed1.push(...b);
        },
      });
      expect(streamed1).toEqual(["第一条", "第二条"]);
      expect(out1.bubbles).toEqual([]);
      expect(out1.rawText).toBe("");
      expect(out1.usage.cacheRead).toBe(150);
      expect(repo.getRuntimeSetting<{ sessionId?: string }>("persona_agy_session_id")?.sessionId).toBe(
        "mock_sess_1",
      );

      // 2. no_reply silent turn
      const streamed2: string[] = [];
      const out2 = await runtime.handleUserBatch(makeBatch("SILENT_TURN", "m2"), [], {
        sendBubblesToUser: async (b) => {
          streamed2.push(...b);
        },
      });
      expect(streamed2).toEqual([]);
      expect(out2.silent).toBe(true);

      // 3. Native steer
      const streamed3: string[] = [];
      const turn3Promise = runtime.handleUserBatch(makeBatch("STEER_FIRST", "m3"), [], {
        sendBubblesToUser: async (b) => {
          streamed3.push(...b);
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      const interruptRes = runtime.handleIncomingDuringActiveTurn({
        canonicalUserId: "owner",
        channel: "tg",
        platformUserId: "12345",
        platformMsgId: "m3b",
        text: "STEER_SECOND",
        attachments: [],
        timestampMs: Date.now(),
      });
      expect(interruptRes.action).toBe("steered");
      await turn3Promise;
      expect(streamed3).toEqual(["收到插话"]);

      // 4. Cancel + #1916 backfill on next turn
      const streamed4: string[] = [];
      const turn4Promise = runtime.handleUserBatch(makeBatch("SLOW_CANCEL", "m4"), [], {
        sendBubblesToUser: async (b) => {
          streamed4.push(...b);
        },
      });
      await new Promise((r) => setTimeout(r, 100));
      const stopRes = runtime.handleIncomingDuringActiveTurn({
        canonicalUserId: "owner",
        channel: "tg",
        platformUserId: "12345",
        platformMsgId: "m4b",
        text: "停下",
        attachments: [],
        timestampMs: Date.now(),
      });
      expect(stopRes.action).toBe("aborted");
      const out4 = await turn4Promise;
      expect(out4.abortedByStop).toBe(true);
      expect(streamed4).toEqual(["半截气泡"]);

      // Next turn should include #1916 backfill of "半截气泡"
      await runtime.handleUserBatch(makeBatch("继续聊", "m5"), [], {
        sendBubblesToUser: async () => {},
      });
      const seenPrompts = JSON.parse(readFileSync(seenPromptsPath, "utf8")) as string[];
      const lastSeen = seenPrompts[seenPrompts.length - 1]!;
      expect(lastSeen).toContain("previous_turn_cancelled");
      expect(lastSeen).toContain("半截气泡");

      // 5. resetSession clears persisted sessionId
      runtime.resetSession();
      expect(repo.getRuntimeSetting<{ sessionId?: string }>("persona_agy_session_id")?.sessionId).toBeNull();

      // 6. summarizeCompactionBlock degrades gracefully without curator API key
      const summary = await runtime.summarizeCompactionBlock({
        canonicalUserId: "owner",
        previousSummary: "prev-summary-ok",
        messagesToSummarize: [],
      });
      expect(summary).toBe("prev-summary-ok");
    } finally {
      await close();
    }
  });

  test("resolvePersonaLoopConfig parses persona.agy.env and defaults to {}", () => {
    const base = createDefaultHatoConfig();
    expect(resolvePersonaLoopConfig(base).agy.env).toEqual({});

    base.persona = {
      loop: "agy",
      agy: {
        env: {
          " HTTP_PROXY ": "http://127.0.0.1:7890",
          AGY_CUSTOM_FLAG: "1",
          "   ": "ignored",
        },
      },
    };
    expect(resolvePersonaLoopConfig(base).agy.env).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      AGY_CUSTOM_FLAG: "1",
    });
  });

  test("buildCleanAgyEnv merges baseEnv < proxyEnv < customEnv and protects loopback NO_PROXY", () => {
    const env = buildCleanAgyEnv(
      {
        PATH: "/usr/bin",
        SECRET_API_KEY: "should-strip",
        HTTP_PROXY: "http://base-proxy:1080",
        NO_PROXY: "internal.corp",
      },
      {
        HTTP_PROXY: "http://127.0.0.1:19270",
        HTTPS_PROXY: "http://127.0.0.1:19270",
        ALL_PROXY: "http://127.0.0.1:19270",
      },
      {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        ALL_PROXY: "",
        CUSTOM_TOKEN: "abc",
      },
    );

    expect(env.PATH).toBe("/usr/bin");
    expect(env.SECRET_API_KEY).toBeUndefined();
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:19270");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.CUSTOM_TOKEN).toBe("abc");
    expect(env.NO_PROXY?.split(",")).toEqual(
      expect.arrayContaining(["internal.corp", "127.0.0.1", "localhost", "::1"]),
    );
    expect(env.no_proxy?.split(",")).toEqual(
      expect.arrayContaining(["127.0.0.1", "localhost", "::1"]),
    );
  });

  test("buildCleanAgyEnv falls back to system HOME when omitted or whitespace, and preserves explicit HOME", () => {
    const omitted = buildCleanAgyEnv({ PATH: "/usr/bin" });
    expect(omitted.HOME?.trim().length).toBeGreaterThan(0);

    const whitespace = buildCleanAgyEnv({ PATH: "/usr/bin", HOME: "   " });
    expect(whitespace.HOME?.trim().length).toBeGreaterThan(0);
    expect(whitespace.HOME).not.toBe("   ");

    const fromBase = buildCleanAgyEnv({ PATH: "/usr/bin", HOME: "/custom/base-home" });
    expect(fromBase.HOME).toBe("/custom/base-home");

    const fromCustom = buildCleanAgyEnv(
      { PATH: "/usr/bin", HOME: "/custom/base-home" },
      undefined,
      { HOME: "/custom/override-home" },
    );
    expect(fromCustom.HOME).toBe("/custom/override-home");
  });

  test("AgyPersonaRuntime passes llm-calling proxy env and persona.agy.env to agy acp", async () => {
    const root = makeTempDir("hato-agy-env-");
    const dbPath = join(root, "hato.db");
    const dbHandle = openDatabase(dbPath);
    const repo = new HatoRepository(dbHandle.db);
    const modelsPath = join(root, "models.toml");
    writeFileSync(
      modelsPath,
      [
        "[slots]",
        'persona = "faux/mock"',
        'router = "faux/mock"',
        'curator = "faux/mock"',
        'worker = "faux/mock"',
        'hindsight_llm = "faux/mock"',
        'vision = "faux/mock"',
        "",
        "[providers.faux]",
        'api = "openai-completions"',
        'base_url = "https://example.invalid/v1"',
        'api_key_env = "FAUX_KEY"',
        "[[providers.faux.models]]",
        'id = "mock"',
        'name = "Mock"',
      ].join("\n"),
      "utf8",
    );
    const modelRegistry = new ModelRegistry(modelsPath, repo);
    const cfg = createDefaultHatoConfig();
    cfg.paths.sqlite = dbPath;
    cfg.paths.prompts_dir = join(root, "prompts");
    cfg.paths.skills_dir = join(root, "skills");
    cfg.network = {
      proxies: [
        {
          name: "rule",
          url: "http://127.0.0.1:19270",
          scope: ["llm-calling"],
        },
      ],
    };
    cfg.persona = {
      loop: "agy",
      agy: {
        env: {
          HTTPS_PROXY: "http://127.0.0.1:28080",
          AGY_EXTRA: "hello",
        },
      },
    };
    const proxyRouter = new ScopedProxyRouter(cfg.network.proxies);
    const browserRuntime = new BrowserRuntime(cfg, modelRegistry, proxyRouter, undefined, repo);

    let capturedEnv: Record<string, string | undefined> | undefined;
    const fakeSpawn = ((command: string, args: string[], opts: any) => {
      capturedEnv = opts?.env;
      return spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    }) as unknown as typeof spawn;

    const runtime = new AgyPersonaRuntime(
      cfg,
      modelRegistry,
      proxyRouter,
      repo,
      browserRuntime,
      null,
      join(root, "hato.toml"),
      null,
      {
        workspaceDir: join(root, "ws"),
        spawnProcess: fakeSpawn,
      },
    );

    try {
      await runtime.handleUserBatch(makeBatch("hi", "m-env"), [], {
        sendBubblesToUser: async () => {},
      }).catch(() => {});

      expect(capturedEnv).toBeDefined();
      expect(capturedEnv?.HTTP_PROXY).toBe("http://127.0.0.1:19270");
      expect(capturedEnv?.HTTPS_PROXY).toBe("http://127.0.0.1:28080");
      expect(capturedEnv?.AGY_EXTRA).toBe("hello");
      expect(capturedEnv?.NO_PROXY?.split(",")).toEqual(
        expect.arrayContaining(["127.0.0.1", "localhost", "::1"]),
      );
      expect(PersonaAcpSession).toBeDefined();
    } finally {
      await runtime.dispose();
      await browserRuntime.dispose();
      dbHandle.close();
    }
  });
});
