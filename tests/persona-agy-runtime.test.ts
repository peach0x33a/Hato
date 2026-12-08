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
  evaluateAcpPermissionRequest,
  isHatoToolsPermissionRequest,
  PersonaAcpSession,
} from "../src/persona/agy/acp-session.js";
import { renderAgyPersonaAgentsMd } from "../src/persona/agy/agent-profile.js";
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
    expect(() => assertAgyPersonaCompliance(nonLoopback)).not.toThrow();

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

  test("evaluateAcpPermissionRequest enforces tiered readonly paths, sensitive file blocklist, and exec/write denial", () => {
    const ws = makeTempDir("hato-perm-ws-");
    const allowedDir = join(ws, "allowed");
    const outsideDir = makeTempDir("hato-perm-outside-");
    mkdirSync(allowedDir, { recursive: true });
    writeFileSync(join(allowedDir, "report.md"), "ok", "utf8");
    writeFileSync(join(allowedDir, ".env"), "SECRET=1", "utf8");
    writeFileSync(join(allowedDir, "hato.toml"), "", "utf8");
    writeFileSync(join(allowedDir, "hato.db"), "", "utf8");
    writeFileSync(join(allowedDir, "antigravity-oauth-token"), "", "utf8");
    writeFileSync(join(outsideDir, "secret.txt"), "nope", "utf8");

    const baseOpts = {
      allowBuiltinTools: false,
      allowedReadonlyPaths: [allowedDir],
      workspaceDir: ws,
    };

    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: { title: "Run mcp_hato_tools_reply", kind: "other" },
      }).allowed,
    ).toBe(true);

    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: {
          title: "Read report.md",
          name: "read_file",
          kind: "read",
          locations: [{ path: join(allowedDir, "report.md") }],
        },
      }).allowed,
    ).toBe(true);

    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: {
          title: "List dir",
          name: "list_dir",
          kind: "search",
          rawInput: { DirectoryPath: allowedDir },
        },
      }).allowed,
    ).toBe(true);

    // Path outside allowedReadonlyPaths or via .. traversal is denied
    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: {
          title: "Read outside",
          name: "read_file",
          kind: "read",
          locations: [{ path: join(outsideDir, "secret.txt") }],
        },
      }).allowed,
    ).toBe(false);
    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: {
          title: "Traversal",
          name: "read_file",
          kind: "read",
          rawInput: { path: join(allowedDir, "..", "..", "etc", "passwd") },
        },
      }).allowed,
    ).toBe(false);

    // Sensitive files are denied even inside allowedReadonlyPaths
    for (const sensitive of [
      ".env",
      "hato.toml",
      "hato.toml.bak",
      "mcp.toml",
      "hato.db",
      "antigravity-oauth-token",
      ".ssh/custom_key",
      "cert.pem",
      "priv.key",
    ]) {
      expect(
        evaluateAcpPermissionRequest({
          ...baseOpts,
          toolCall: {
            title: `Read ${sensitive}`,
            name: "read_file",
            kind: "read",
            locations: [{ path: join(allowedDir, sensitive) }],
          },
        }).allowed,
      ).toBe(false);
    }

    // Mutating / execute tools are denied when allowBuiltinTools=false
    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: {
          title: "Run ps aux",
          name: "run_command",
          kind: "execute",
          rawInput: { path: join(allowedDir, "report.md") },
        },
      }).allowed,
    ).toBe(false);
    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        toolCall: {
          title: "Write file",
          name: "write_file",
          kind: "edit",
          locations: [{ path: join(allowedDir, "report.md") }],
        },
      }).allowed,
    ).toBe(false);

    // allowBuiltinTools=true permits everything
    expect(
      evaluateAcpPermissionRequest({
        ...baseOpts,
        allowBuiltinTools: true,
        toolCall: { title: "Run ps aux", name: "run_command", kind: "execute" },
      }).allowed,
    ).toBe(true);
  });

  test("renderAgyPersonaAgentsMd includes self_config and delegate routing guidance", () => {
    const md = renderAgyPersonaAgentsMd({
      basePersonaPrompt: "Test persona",
      personalSkillsIndexText: "",
    });
    expect(md).toContain("self_config");
    expect(md).toContain("delegate");
    expect(md).toContain("run_command");
    expect(md).toContain("[SPLIT]");
    expect(md).toContain("takes precedence");
    expect(md).toContain("prefer sending one `reply` call");

    const singleBubbleMd = renderAgyPersonaAgentsMd({
      basePersonaPrompt: "Test persona",
      personalSkillsIndexText: "",
      bubbles: { enabled: false, maxPerTurn: 3, delimiter: "[SPLIT]" },
    });
    expect(singleBubbleMd).toContain("DISABLED");
    expect(singleBubbleMd).toContain("do NOT include `[SPLIT]`");

    const customDelimiterMd = renderAgyPersonaAgentsMd({
      basePersonaPrompt: "Test persona",
      personalSkillsIndexText: "",
      bubbles: { enabled: true, maxPerTurn: 4, delimiter: "<BR>" },
    });
    expect(customDelimiterMd).toContain("at most 4 bubbles per turn");
    expect(customDelimiterMd).toContain("<BR>");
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
        name: "self_config",
        label: "self_config",
        description: "Self config tool",
        parameters: { type: "object", properties: {} } as any,
        execute: async () => ({ content: [{ type: "text", text: "configured" }], details: {} }),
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

      const rawInitRes = await fetch(mcpServer.getUrl(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mcpServer.getBearerToken()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "raw-probe", version: "1.0.0" },
          },
        }),
      });
      expect(rawInitRes.status).toBe(200);
      expect(rawInitRes.headers.get("connection")?.toLowerCase()).toBe("close");
      expect(rawInitRes.headers.get("content-type")?.toLowerCase()).toContain("application/json");
      await rawInitRes.body?.cancel();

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
      expect(names).toContain("self_config");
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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Client } from ${JSON.stringify(sdkClientPath)};
import { StreamableHTTPClientTransport } from ${JSON.stringify(sdkHttpPath)};

const seenPromptsPath = ${JSON.stringify(seenPromptsPath)};
const seenPrompts: string[] = [];
let mcpSpec: { url: string; headers?: Array<{ name: string; value: string }> } | null = null;
let sessionCounter = 0;
let cancelled = false;
let mcpClient: Client | null = null;
let nextReqId = 1000;
const pendingRpcResponses = new Map<number, (msg: any) => void>();

function waitForRpcResponse(id: number): Promise<any> {
  return new Promise((resolve) => {
    pendingRpcResponses.set(id, resolve);
  });
}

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
  if (msg.id !== undefined && !msg.method && pendingRpcResponses.has(msg.id)) {
    const resolve = pendingRpcResponses.get(msg.id)!;
    pendingRpcResponses.delete(msg.id);
    resolve(msg);
    return;
  }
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
    if (seenPromptsPath) {
      const cfgLogPath = seenPromptsPath + ".config-opts.json";
      const prev = existsSync(cfgLogPath) ? JSON.parse(readFileSync(cfgLogPath, "utf8")) : [];
      prev.push({ configId: msg.params?.configId, value: msg.params?.value });
      writeFileSync(cfgLogPath, JSON.stringify(prev), "utf8");
    }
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

    if (text.includes("REPLY_LITERAL_NO_REPLY") || text.includes("SILENT_ACK")) {
      await mcpClient!.callTool({ name: "reply", arguments: { text: "[NO_REPLY]" } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 4, cachedReadTokens: 20, totalTokens: 74 } },
      });
      return;
    }

    if (text.includes("SINGLE_REPLY_SPLIT")) {
      await mcpClient!.callTool({
        name: "reply",
        arguments: { text: "第一句\\n[SPLIT]\\n第二句\\n[split]\\n第三句" },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 } },
      });
      return;
    }

    if (text.includes("NARRATE_SPLIT_BUBBLES")) {
      await mcpClient!.callTool({
        name: "reply",
        arguments: { text: "通知一\\n[SPLIT]\\n通知二" },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 } },
      });
      return;
    }

    if (text.includes("工作进度如何？")) {
      const noReplyRes: any = await mcpClient!.callTool({ name: "no_reply", arguments: { reason: "test_reject" } });
      const resText = noReplyRes?.content?.[0]?.text ?? "";
      if (resText.startsWith("[rejected]")) {
        await mcpClient!.callTool({ name: "reply", arguments: { text: "进度正常" } });
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 } },
      });
      return;
    }

    if (text.includes("现在几点了？")) {
      const noReplyRes: any = await mcpClient!.callTool({ name: "reply", arguments: { text: "[NO_REPLY]" } });
      const resText = noReplyRes?.content?.[0]?.text ?? "";
      if (resText.startsWith("[rejected]")) {
        await mcpClient!.callTool({ name: "reply", arguments: { text: "已经收到你的问题啦" } });
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 } },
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

    if (text.includes("DENIED_THEN_NUDGE")) {
      const permId = ++nextReqId;
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params?.sessionId,
          toolCall: { toolCallId: "tc-denied-1", title: "ps aux", name: "run_command", kind: "execute" },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      await waitForRpcResponse(permId);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } },
      });
      return;
    }

    if (text.includes("ALWAYS_DROP_REPLY")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      });
      return;
    }

    if (text.includes("[system_notice]") && seenPrompts.some((p) => p.includes("DENIED_THEN_NUDGE")) && !seenPrompts.some((p) => p.includes("ALWAYS_DROP_REPLY"))) {
      await mcpClient!.callTool({ name: "reply", arguments: { text: "抱歉，刚才权限受限没能执行。" } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 15, outputTokens: 8, totalTokens: 23 } },
      });
      return;
    }

    if (text.includes("[system_notice]")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      });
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

    let hatoConfig = loadHatoConfig(hatoTomlPath);
    const dbHandle = openDatabase(sqlitePath);
    const repo = new HatoRepository(dbHandle.db);
    const modelRegistry = new ModelRegistry(modelsTomlPath, {
      extraProviders: [faux.provider],
    });
    const proxyRouter = new ScopedProxyRouter([]);
    const browserRuntime = new BrowserRuntime(() => hatoConfig, modelRegistry, proxyRouter, undefined, repo);

    const runtime = new AgyPersonaRuntime(
      () => hatoConfig,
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
      setConfig(next: ReturnType<typeof loadHatoConfig>) {
        hatoConfig = next;
      },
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
    const modelRegistry = new ModelRegistry(modelsPath);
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

  test("compliance nudge recovers when model omits reply after denied builtin tool, and static fallback fires if nudge is ignored", async () => {
    const { runtime, seenPromptsPath, close } = makeRuntime();
    try {
      // 1. Denied builtin tool + omitted reply -> 1-time compliance nudge recovers reply
      const bubbles1: string[] = [];
      const out1 = await runtime.handleUserBatch(makeBatch("DENIED_THEN_NUDGE", "m-nudge-1"), [], {
        sendBubblesToUser: async (b) => {
          bubbles1.push(...b);
        },
      });
      expect(out1.silent).toBe(false);
      expect(bubbles1).toEqual(["抱歉，刚才权限受限没能执行。"]);
      expect(bubbles1.join("\n")).not.toContain("RAW_UNPROXIED_TEXT");
      expect(out1.usage.input).toBe(35);
      const seenAfter1: string[] = JSON.parse(readFileSync(seenPromptsPath, "utf8"));
      expect(seenAfter1.some((p) => p.includes("[system_notice]") && p.includes("ps aux"))).toBe(true);

      // 2. Both initial turn and 1-time nudge omit reply/no_reply -> static fallback notice sent, no raw text
      const bubbles2: string[] = [];
      const out2 = await runtime.handleUserBatch(makeBatch("ALWAYS_DROP_REPLY", "m-nudge-2"), [], {
        sendBubblesToUser: async (b) => {
          bubbles2.push(...b);
        },
      });
      expect(out2.silent).toBe(true);
      expect(bubbles2.length).toBe(1);
      expect(bubbles2[0]).toContain("未能正常发出");
      expect(bubbles2[0]).not.toContain("RAW_UNPROXIED_TEXT");
    } finally {
      await close();
    }
  });

  test("handleUserBatch includes attachment paths, attachment summaries, and replyToId context in ACP prompt", async () => {
    const { runtime, repo, seenPromptsPath, close } = makeRuntime();
    try {
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        platformMsgId: "qq_prev_1",
        role: "assistant",
        content: "请把工具压缩包发给我呀",
        createdAt: Date.now() - 1000,
      });

      const batch: InboundBatch = {
        canonicalUserId: "owner",
        originChannel: "qq",
        originPlatformUserId: "qq_owner_1",
        platformMsgIds: ["qq_att_1"],
        latestPlatformMsgId: "qq_att_1",
        replyToPlatformMsgId: "qq_prev_1",
        firstTimestampMs: Date.now(),
        lastTimestampMs: Date.now(),
        combinedText: "",
        attachments: [
          {
            kind: "file",
            filename: "CardTool 3.16.zip",
            mimeType: "application/zip",
            localPath: "/tmp/media/inbound/cardtool.zip",
          },
          {
            kind: "file",
            filename: "broken.bin",
            summary: "附件下载失败（HTTP 502，未能保存本地副本）",
          },
        ],
      };

      const bubbles: string[] = [];
      await runtime.handleUserBatch(batch, [], {
        sendBubblesToUser: async (b) => {
          bubbles.push(...b);
        },
      });
      expect(bubbles.length).toBeGreaterThan(0);

      const prompts: string[] = JSON.parse(readFileSync(seenPromptsPath, "utf8"));
      const lastPrompt = prompts[prompts.length - 1] ?? "";
      expect(lastPrompt).toContain('[Reply to your message: "请把工具压缩包发给我呀"]');
      expect(lastPrompt).toContain("[Attachment file: CardTool 3.16.zip (path: /tmp/media/inbound/cardtool.zip)]");
      expect(lastPrompt).toContain("[Attachment file: 附件下载失败（HTTP 502，未能保存本地副本）]");
    } finally {
      await close();
    }
  });

  test("onConfigReloaded pushes session/set_config_option to an active idle AGY session and toggles MCP coreToolsOnly", async () => {
    const { runtime, seenPromptsPath, setConfig, close } = makeRuntime();
    try {
      await runtime.handleUserBatch(makeBatch("hello", "m-hot-1"), [], {
        sendBubblesToUser: async () => {},
      });

      const cfgLogPath = seenPromptsPath + ".config-opts.json";
      const beforeOpts: Array<{ configId: string; value: string }> = existsSync(cfgLogPath)
        ? JSON.parse(readFileSync(cfgLogPath, "utf8"))
        : [];
      const countBefore = beforeOpts.length;

      const updatedCfg = createDefaultHatoConfig();
      updatedCfg.persona = {
        loop: "agy",
        agy: {
          command: "bun",
          model: "claude-sonnet-4-thinking",
          core_tools_only: false,
        },
      };
      setConfig(updatedCfg);
      runtime.onConfigReloaded();

      const deadline = Date.now() + 2000;
      let afterOpts: Array<{ configId: string; value: string }> = [];
      while (Date.now() < deadline) {
        if (existsSync(cfgLogPath)) {
          afterOpts = JSON.parse(readFileSync(cfgLogPath, "utf8"));
          if (afterOpts.length > countBefore) break;
        }
        await Bun.sleep(10);
      }
      expect(afterOpts.length).toBeGreaterThan(countBefore);
      expect(afterOpts.some((o) => o.configId === "model" && o.value === "claude-sonnet-4-thinking")).toBe(true);

      const internalMcp = (runtime as unknown as { mcpServer: { listExposedTools: () => Array<{ name: string }> } }).mcpServer;
      expect(internalMcp.listExposedTools().some((t) => t.name === "self_config" || t.name === "calc")).toBe(true);
    } finally {
      await close();
    }
  });

  test("external DB updates sync once after refreshTranscriptFromDb and narrateBackgroundEvent filters [NO_REPLY], warns on drop, and writes turn_traces", async () => {
    const { runtime, repo, seenPromptsPath, close } = makeRuntime();
    const origWarn = console.warn;
    const warnLines: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((a) => String(a)).join(" "));
      origWarn(...args);
    };
    try {
      // Simulate a message routed externally (e.g. needs_input ticket message) + refreshTranscriptFromDb()
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "user",
        content: "补充工单说明：用 unzip 解压后再改名",
        createdAt: Date.now() - 10_000,
      });
      runtime.refreshTranscriptFromDb();

      await runtime.handleUserBatch(makeBatch("继续聊聊", "m-ext-1"), [], {
        sendBubblesToUser: async () => {},
      });
      await runtime.handleUserBatch(makeBatch("再来一句", "m-ext-2"), [], {
        sendBubblesToUser: async () => {},
      });

      const prompts: string[] = JSON.parse(readFileSync(seenPromptsPath, "utf8"));
      const firstPrompt = prompts[0] ?? "";
      const secondPrompt = prompts[1] ?? "";
      expect(firstPrompt).toContain("<external_context_updates>");
      expect(firstPrompt).toContain("补充工单说明：用 unzip 解压后再改名");
      expect(secondPrompt).not.toContain("补充工单说明：用 unzip 解压后再改名");

      // narrateBackgroundEvent with reply("[NO_REPLY]") -> returns ["[NO_REPLY]"] and does NOT persist assistant text
      const hotBeforeNoReply = repo.getHotMessages("owner", 0).length;
      const noReplyOut = await runtime.narrateBackgroundEvent({
        canonicalUserId: "owner",
        channel: "qq",
        eventSummary: "检查提醒",
        promptInstruction: "REPLY_LITERAL_NO_REPLY",
        persistEvent: false,
      });
      expect(noReplyOut).toEqual(["[NO_REPLY]"]);
      expect(repo.getHotMessages("owner", 0).length).toBe(hotBeforeNoReply);

      // narrateBackgroundEvent with missing reply/no_reply -> logs warn & returns []
      const dropOut = await runtime.narrateBackgroundEvent({
        canonicalUserId: "owner",
        channel: "qq",
        eventSummary: "静默事件",
        promptInstruction: "ALWAYS_DROP_REPLY",
        persistEvent: false,
      });
      expect(dropOut).toEqual([]);
      expect(warnLines.some((l) => l.includes("agy narration ended without calling reply or no_reply"))).toBe(true);

      // Normal narration records turn_traces row
      const narrOut = await runtime.narrateBackgroundEvent({
        canonicalUserId: "owner",
        channel: "qq",
        eventSummary: "[工单完成] CardTool",
        promptInstruction: "请自然播报工单完成",
      });
      expect(narrOut.length).toBeGreaterThan(0);
      const latestTrace = repo.getLatestTurnTrace("owner");
      expect(latestTrace?.provider).toBe("agy-acp");
      expect(latestTrace?.userPreview).toContain("[narration]");
    } finally {
      console.warn = origWarn;
      await close();
    }
  });

  test("splits [SPLIT]/[split] in single AGY reply, respects bubbles.enabled=false, enforces NO_REPLY guards, and strips delimiters in external replay", async () => {
    const { runtime, repo, seenPromptsPath, setConfig, close } = makeRuntime(0);
    const defaultCfg = createDefaultHatoConfig();
    try {
      // 0. External persisted assistant turn with [SPLIT] should be stripped before external context replay
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "qq",
        role: "assistant",
        content: "早安呀\n\n[SPLIT]\n\n记得吃早饭",
        createdAt: Date.now() - 5_000,
      });
      runtime.refreshTranscriptFromDb();

      // 1. Single reply call containing [SPLIT] & [split] streams 3 separate bubbles and persists via joinPersistedBubbles
      const streamedSplit: string[] = [];
      const splitOut = await runtime.handleUserBatch(makeBatch("SINGLE_REPLY_SPLIT", "m-sp-1"), [], {
        sendBubblesToUser: async (b) => {
          streamedSplit.push(...b);
        },
      });
      expect(splitOut.silent).toBe(false);
      expect(streamedSplit).toEqual(["第一句", "第二句", "第三句"]);
      const savedRows = repo.getHotMessages("owner", 0);
      const splitRow = savedRows[savedRows.length - 1];
      expect(splitRow?.role).toBe("assistant");
      expect(splitRow?.content).toBe("第一句\n\n[SPLIT]\n\n第二句\n\n[SPLIT]\n\n第三句");

      const prompts: string[] = JSON.parse(readFileSync(seenPromptsPath, "utf8"));
      const firstPrompt = prompts[0] ?? "";
      expect(firstPrompt).toContain("<external_context_updates>");
      expect(firstPrompt).toContain("早安呀");
      expect(firstPrompt).toContain("记得吃早饭");
      const extStart = firstPrompt.indexOf("<external_context_updates>");
      const extEnd = firstPrompt.indexOf("</external_context_updates>");
      expect(firstPrompt.slice(extStart, extEnd)).not.toContain("[SPLIT]");

      // 2. When gateway.bubbles.enabled = false, [SPLIT] is stripped and joined as one bubble
      setConfig({
        ...defaultCfg,
        persona: {
          loop: "agy",
          agy: { command: "bun", model: "gemini-4-hydrogen-low", steer_debounce_ms: 0 },
        },
        gateway: {
          ...defaultCfg.gateway,
          bubbles: { ...defaultCfg.gateway.bubbles, enabled: false },
        },
      });
      const streamedDisabled: string[] = [];
      await runtime.handleUserBatch(makeBatch("SINGLE_REPLY_SPLIT", "m-sp-2"), [], {
        sendBubblesToUser: async (b) => {
          streamedDisabled.push(...b);
        },
      });
      expect(streamedDisabled).toEqual(["第一句\n\n第二句\n\n第三句"]);

      // Restore bubbles.enabled = true for subsequent assertions
      setConfig({
        ...defaultCfg,
        persona: {
          loop: "agy",
          agy: { command: "bun", model: "gemini-4-hydrogen-low", steer_debounce_ms: 0 },
        },
      });

      // 3. reply("[NO_REPLY]") on short closing -> silent turn, nothing streamed, nothing persisted
      const streamedSilent: string[] = [];
      const countBeforeSilent = repo.getHotMessages("owner", 0).length;
      const silentOut = await runtime.handleUserBatch(makeBatch("SILENT_ACK", "m-sp-3"), [], {
        sendBubblesToUser: async (b) => {
          streamedSilent.push(...b);
        },
      });
      expect(streamedSilent).toEqual([]);
      expect(silentOut.silent).toBe(true);
      expect(repo.getHotMessages("owner", 0).length).toBe(countBeforeSilent + 1); // only user msg

      // 4. Question message calling no_reply -> MCP rejects and agent sends actual reply
      const streamedQ1: string[] = [];
      const q1Out = await runtime.handleUserBatch(makeBatch("工作进度如何？", "m-sp-4"), [], {
        sendBubblesToUser: async (b) => {
          streamedQ1.push(...b);
        },
      });
      expect(q1Out.silent).toBe(false);
      expect(streamedQ1).toEqual(["进度正常"]);

      // 5. Question message calling reply("[NO_REPLY]") -> MCP rejects and agent sends actual reply
      const streamedQ2: string[] = [];
      const q2Out = await runtime.handleUserBatch(makeBatch("现在几点了？", "m-sp-5"), [], {
        sendBubblesToUser: async (b) => {
          streamedQ2.push(...b);
        },
      });
      expect(q2Out.silent).toBe(false);
      expect(streamedQ2).toEqual(["已经收到你的问题啦"]);

      // 6. narrateBackgroundEvent splits [SPLIT] in single reply call and persists via joinPersistedBubbles
      const narrSplitOut = await runtime.narrateBackgroundEvent({
        canonicalUserId: "owner",
        channel: "qq",
        eventSummary: "后台分裂测试",
        promptInstruction: "NARRATE_SPLIT_BUBBLES",
        persistEvent: false,
      });
      expect(narrSplitOut).toEqual(["通知一", "通知二"]);
      const narrRows = repo.getHotMessages("owner", 0);
      expect(narrRows[narrRows.length - 1]?.content).toBe("通知一\n\n[SPLIT]\n\n通知二");
    } finally {
      await close();
    }
  });
});
