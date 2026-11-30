import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import {
  loadArtifactImagesForModel,
  partitionTicketArtifacts,
} from "../src/dispatch/artifact-delivery.js";
import type { WorkerMandate } from "../src/dispatch/schema.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { writeHatoConfig } from "../src/config/store.js";
import { BuiltinPiRunner } from "../src/worker/builtin-pi.js";
import { ExternalCliRunner } from "../src/worker/external-cli.js";
import { normalizeExternalCliResult, snapshotWorkspaceFiles } from "../src/worker/result-normalizer.js";

const FAKE_AGENT_PATH = resolve(process.cwd(), "tests/fixtures/fake-acp-agent.ts");

function makeBaseMandate(ticketId: string, workspaceDir: string, overrides?: Partial<WorkerMandate>): WorkerMandate {
  return {
    ticket_id: ticketId,
    execution_mode: "isolated",
    workspace_mode: "isolated",
    workspace_dir: workspaceDir,
    is_host_repo: false,
    deliver_files: true,
    network: "none",
    allowed_mcp_servers: [],
    skills: [],
    confirm_before: [],
    timeout_ms: 15_000,
    ...overrides,
  };
}

function makeFakeAcpCountingScript(tempDir: string, counterFile: string): string {
  const scriptPath = join(tempDir, "counting-acp-agent.ts");
  writeFileSync(
    scriptPath,
    `
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AGENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from "${resolve(process.cwd(), "node_modules/@agentclientprotocol/sdk")}";

const counterFile = ${JSON.stringify(counterFile)};
const writable = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
const readable = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(writable, readable);

const app = agent({ name: "counting-acp-agent" })
  .onRequest(AGENT_METHODS.initialize, async () => {
    appendFileSync(counterFile, "initialize\\n", "utf8");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false, mcpCapabilities: { http: false, sse: false } },
      agentInfo: { name: "counting-acp-agent", version: "1.0.0" },
    };
  })
  .onRequest(AGENT_METHODS.session_new, async () => {
    appendFileSync(counterFile, "session_new\\n", "utf8");
    return { sessionId: "sess-count-1", modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] }, configOptions: [] };
  })
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    appendFileSync(counterFile, "session_prompt\\n", "utf8");
    await ctx.connection.client.sessionUpdate({
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Completed via fake ACP" },
      },
    });
    return { stopReason: "end_turn" };
  });

app.connect(stream);
`,
    "utf8",
  );
  return scriptPath;
}

describe("ACP Probe Cancellation (ExternalCliRunner)", () => {
  test("cancelling during capability probe prevents ACP process spawn and prompt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-probe-cancel-"));
    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.workspaces_dir = join(tempDir, "workspaces");

      let spawnCount = 0;
      let releaseProbe!: (v: { ok: boolean }) => void;
      const probePromise = new Promise<{ ok: boolean }>((r) => {
        releaseProbe = r;
      });

      const counterFile = join(tempDir, "acp-calls.log");
      const agentScript = makeFakeAcpCountingScript(tempDir, counterFile);

      const runner = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => probePromise,
        spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) => {
          spawnCount += 1;
          return spawn("bun", [agentScript], opts);
        }) as unknown as typeof spawn,
      });

      const execPromise = runner.execute(
        {
          ticketId: "t_probe_cancel",
          contextId: "ctx_1",
          briefTitle: "Probe cancel test",
          backend: "codex-cli",
        },
        makeBaseMandate("t_probe_cancel", join(tempDir, "ws_1")),
      );

      // Give execute() a tick to enter the capability probe
      await new Promise((r) => setTimeout(r, 20));
      await runner.abort("t_probe_cancel");

      // Now release the probe after abort
      releaseProbe({ ok: true });

      const result = await execPromise;
      expect(result.status).toBe("failed");
      expect(result.narration_hint).toContain("手动中止");
      expect(spawnCount).toBe(0);
      expect(existsSync(counterFile)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("cancelling after connection/session established but before prompt() closes connection and sends 0 prompts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-preprompt-cancel-"));
    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.workspaces_dir = join(tempDir, "workspaces");

      const counterFile = join(tempDir, "acp-calls.log");
      const agentScript = makeFakeAcpCountingScript(tempDir, counterFile);
      let spawnedChild: ChildProcess | null = null;

      const runner = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => ({ ok: true }),
        spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) => {
          const child = spawn("bun", [agentScript], opts);
          spawnedChild = child;
          return child;
        }) as unknown as typeof spawn,
      });

      const result = await runner.execute(
        {
          ticketId: "t_preprompt_cancel",
          contextId: "ctx_2",
          briefTitle: "Pre-prompt cancel test",
          backend: "codex-cli",
        },
        makeBaseMandate("t_preprompt_cancel", join(tempDir, "ws_2")),
        {
          onSessionId: () => {
            // Abort immediately when session_new completes, before prompt() is sent
            void runner.abort("t_preprompt_cancel");
          },
        },
      );

      expect(result.status).toBe("failed");
      expect(result.narration_hint).toContain("手动中止");
      const calls = existsSync(counterFile) ? readFileSync(counterFile, "utf8") : "";
      expect(calls).toContain("initialize");
      expect(calls).toContain("session_new");
      expect(calls).not.toContain("session_prompt");
      expect(spawnedChild?.exitCode !== null || spawnedChild?.signalCode !== null || spawnedChild?.killed).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("cancelling ticket A during shared capability probe does not abort ticket B", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-shared-probe-"));
    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.workspaces_dir = join(tempDir, "workspaces");

      let releaseSharedProbe!: (v: { ok: boolean }) => void;
      const sharedProbePromise = new Promise<{ ok: boolean }>((r) => {
        releaseSharedProbe = r;
      });

      const spawnedTickets: string[] = [];
      const runner = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => sharedProbePromise,
        spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) => {
          spawnedTickets.push(String(opts?.cwd ?? ""));
          return spawn("bun", [FAKE_AGENT_PATH], opts);
        }) as unknown as typeof spawn,
      });

      const execA = runner.execute(
        {
          ticketId: "t_shared_A",
          contextId: "ctx_A",
          briefTitle: "Ticket A",
          backend: "codex-cli",
        },
        makeBaseMandate("t_shared_A", join(tempDir, "ws_A")),
      );

      const execB = runner.execute(
        {
          ticketId: "t_shared_B",
          contextId: "ctx_B",
          briefTitle: "Ticket B",
          backend: "codex-cli",
        },
        makeBaseMandate("t_shared_B", join(tempDir, "ws_B")),
      );

      await new Promise((r) => setTimeout(r, 20));
      await runner.abort("t_shared_A");

      const resA = await execA;
      expect(resA.status).toBe("failed");
      expect(resA.narration_hint).toContain("手动中止");

      releaseSharedProbe({ ok: true });
      const resB = await execB;
      expect(resB.status).toBe("done");
      expect(spawnedTickets.length).toBe(1);
      expect(spawnedTickets[0]).toContain("ws_B");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("abort(T) concurrent with resume(T) on pooled session and mid-loadSession never sends prompt or parks connection", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-resume-race-"));
    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.workspaces_dir = join(tempDir, "workspaces");

      // Part A: Pooled session from needs_input turn, then abort() with deferred close() concurrent with resume()
      const counterFileA = join(tempDir, "acp-calls-a.log");
      const agentScriptA = join(tempDir, "pooled-race-agent.ts");
      writeFileSync(
        agentScriptA,
        `
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from "${resolve(process.cwd(), "node_modules/@agentclientprotocol/sdk")}";

const counterFile = ${JSON.stringify(counterFileA)};
const writable = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
const readable = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(writable, readable);

const app = agent({ name: "pooled-race-agent" })
  .onRequest(AGENT_METHODS.initialize, async () => {
    appendFileSync(counterFile, "initialize\\n", "utf8");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false, mcpCapabilities: { http: false, sse: false } },
      agentInfo: { name: "pooled-race-agent", version: "1.0.0" },
    };
  })
  .onRequest(AGENT_METHODS.session_new, async () => {
    appendFileSync(counterFile, "session_new\\n", "utf8");
    return { sessionId: "sess-pooled-1", modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] }, configOptions: [] };
  })
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    appendFileSync(counterFile, "session_prompt\\n", "utf8");
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-1",
        content: { type: "text", text: "Need your confirmation before continuing?" },
      },
    });
    return { stopReason: "end_turn" };
  });

const conn = app.connect(stream);
await conn.closed;
`,
        "utf8",
      );

      const runnerA = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => ({ ok: true }),
        spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) =>
          spawn("bun", [agentScriptA], opts)) as unknown as typeof spawn,
      });

      const ticketA = {
        ticketId: "t_resume_pooled_race",
        contextId: "ctx_race_a",
        briefTitle: "Pooled resume race",
        backend: "codex-cli" as const,
      };
      const mandateA = makeBaseMandate("t_resume_pooled_race", join(tempDir, "ws_a"));
      const firstRes = await runnerA.execute(ticketA, mandateA);
      expect(firstRes.status).toBe("needs_input");

      const pooledMap = (
        runnerA as unknown as {
          pooledSessions: Map<string, { conn: { close: () => Promise<void>; isAlive: boolean } }>;
        }
      ).pooledSessions;
      const pooledEntry = pooledMap.get("t_resume_pooled_race");
      expect(pooledEntry).toBeDefined();
      const originalCloseDetailed = pooledEntry!.conn.closeDetailed.bind(pooledEntry!.conn);
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((r) => {
        releaseClose = r;
      });
      let closeCalled = false;
      pooledEntry!.conn.closeDetailed = async () => {
        closeCalled = true;
        await closeGate;
        return originalCloseDetailed();
      };

      const abortPromiseA = runnerA.abort("t_resume_pooled_race");
      const resumePromiseA = runnerA.resume(ticketA, mandateA, "yes continue");
      await new Promise((r) => setTimeout(r, 20));
      releaseClose();
      const [, resumedResA] = await Promise.all([abortPromiseA, resumePromiseA]);

      expect(closeCalled).toBe(true);
      expect(resumedResA.status).toBe("failed");
      expect(resumedResA.narration_hint).toContain("手动中止");
      expect(pooledMap.has("t_resume_pooled_race")).toBe(false);
      const callsA = readFileSync(counterFileA, "utf8").trim().split(/\r?\n/);
      expect(callsA.filter((c) => c === "session_prompt").length).toBe(1);

      // Part B: Cancelling mid-loadSession when resuming an external session ID
      const counterFileB = join(tempDir, "acp-calls-b.log");
      const agentScriptB = join(tempDir, "load-race-agent.ts");
      writeFileSync(
        agentScriptB,
        `
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AGENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from "${resolve(process.cwd(), "node_modules/@agentclientprotocol/sdk")}";

const counterFile = ${JSON.stringify(counterFileB)};
const writable = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
const readable = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(writable, readable);

const app = agent({ name: "load-race-agent" })
  .onRequest(AGENT_METHODS.initialize, async () => {
    appendFileSync(counterFile, "initialize\\n", "utf8");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: false, sse: false } },
      agentInfo: { name: "load-race-agent", version: "1.0.0" },
    };
  })
  .onRequest(AGENT_METHODS.session_load, async () => {
    appendFileSync(counterFile, "session_load\\n", "utf8");
    await new Promise((r) => setTimeout(r, 500));
    return { modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] }, configOptions: [] };
  })
  .onRequest(AGENT_METHODS.session_prompt, async () => {
    appendFileSync(counterFile, "session_prompt\\n", "utf8");
    return { stopReason: "end_turn" };
  });

app.connect(stream);
`,
        "utf8",
      );

      let spawnedB: ChildProcess | null = null;
      const runnerB = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => ({ ok: true }),
        spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) => {
          const child = spawn("bun", [agentScriptB], opts);
          spawnedB = child;
          return child;
        }) as unknown as typeof spawn,
      });

      const resumePromiseB = runnerB.resume(
        {
          ticketId: "t_load_race",
          contextId: "ctx_race_b",
          briefTitle: "LoadSession race",
          backend: "codex-cli",
          externalSessionId: "sess-ext-1",
        },
        makeBaseMandate("t_load_race", join(tempDir, "ws_b")),
        "continue",
      );

      const loadDeadline = Date.now() + 5_000;
      while (Date.now() < loadDeadline) {
        if (existsSync(counterFileB) && readFileSync(counterFileB, "utf8").includes("session_load")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      await runnerB.abort("t_load_race");
      const resumedResB = await resumePromiseB;

      expect(resumedResB.status).toBe("failed");
      expect(resumedResB.narration_hint).toContain("手动中止");
      const callsB = existsSync(counterFileB) ? readFileSync(counterFileB, "utf8") : "";
      expect(callsB).toContain("session_load");
      expect(callsB).not.toContain("session_prompt");
      expect(spawnedB?.exitCode !== null || spawnedB?.signalCode !== null || spawnedB?.killed).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("BuiltinPiRunner Process Termination", () => {
  function setupBuiltinPi(tempDir: string) {
    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-worker-1", name: "Faux Worker" }],
      tokensPerSecond: 10000,
    });
    const hatoTomlPath = join(tempDir, "hato.toml");
    const modelsTomlPath = join(tempDir, "models.toml");
    const cfg = createDefaultHatoConfig();
    cfg.paths.workspaces_dir = join(tempDir, "workspaces");
    writeHatoConfig(hatoTomlPath, cfg, { backup: false });
    writeFileSync(
      modelsTomlPath,
      `
[slots]
persona = "faux-provider/faux-worker-1"
router = "faux-provider/faux-worker-1"
curator = "faux-provider/faux-worker-1"
worker = "faux-provider/faux-worker-1"
hindsight_llm = "faux-provider/faux-worker-1"

[providers]
`,
      "utf8",
    );
    const dbHandle = openDatabase(":memory:");
    const repo = new HatoRepository(dbHandle.db);
    const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
      extraProviders: [faux.provider],
    });
    const runner = new BuiltinPiRunner({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ mcpServers: {} }),
      modelRegistry,
      proxyRouter: new ScopedProxyRouter([]),
      repo,
    });
    return { faux, dbHandle, repo, runner };
  }

  test("manual /stop terminates SIGTERM-cooperative and SIGTERM-ignoring process trees via SIGKILL", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-stop-"));
    const { faux, dbHandle, repo, runner } = setupBuiltinPi(tempDir);
    try {
      const waitForPidFile = async (pidPath: string) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (existsSync(pidPath)) {
            const raw = readFileSync(pidPath, "utf8").trim();
            const pid = Number(raw);
            if (Number.isFinite(pid) && pid > 0) return pid;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`Timed out waiting for pid file ${pidPath}`);
      };
      const isPidAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // 1) Cooperative process: exits on SIGTERM
      const ws1 = join(tempDir, "workspaces", "t_stop_coop");
      mkdirSync(ws1, { recursive: true });
      const pidFile1 = join(ws1, "pid1.txt");
      repo.createTicket({
        id: "t_stop_coop",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Stop coop",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("run_command", { command: `echo $$ > "${pidFile1}"; sleep 30` })]),
        fauxAssistantMessage("aborted"),
      ]);
      const p1 = runner.execute(
        { ticketId: "t_stop_coop", contextId: "ctx1", briefTitle: "Stop coop", backend: "builtin-pi" },
        makeBaseMandate("t_stop_coop", ws1, { execution_mode: "vm_unrestricted", timeout_ms: 15_000 }),
      );
      const pid1 = await waitForPidFile(pidFile1);
      await runner.abort("t_stop_coop");
      const r1 = await p1;
      expect(r1.status).toBe("failed");
      expect(isPidAlive(pid1)).toBe(false);

      // 2) Stubborn process: traps SIGTERM and spawns a background child
      const ws2 = join(tempDir, "workspaces", "t_stop_stubborn");
      mkdirSync(ws2, { recursive: true });
      const pidFile2 = join(ws2, "pid2.txt");
      const subPidFile2 = join(ws2, "subpid2.txt");
      repo.createTicket({
        id: "t_stop_stubborn",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Stop stubborn",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("run_command", {
            command: `trap '' TERM; sleep 30 & echo $! > "${subPidFile2}"; echo $$ > "${pidFile2}"; wait`,
          }),
        ]),
        fauxAssistantMessage("aborted"),
      ]);
      const tStart = Date.now();
      const p2 = runner.execute(
        { ticketId: "t_stop_stubborn", contextId: "ctx2", briefTitle: "Stop stubborn", backend: "builtin-pi" },
        makeBaseMandate("t_stop_stubborn", ws2, { execution_mode: "vm_unrestricted", timeout_ms: 15_000 }),
      );
      const pid2 = await waitForPidFile(pidFile2);
      const subPid2 = await waitForPidFile(subPidFile2);
      await runner.abort("t_stop_stubborn");
      const r2 = await p2;
      const elapsed = Date.now() - tStart;
      expect(r2.status).toBe("failed");
      expect(elapsed).toBeLessThan(8_000);
      expect(isPidAlive(pid2)).toBe(false);
      expect(isPidAlive(subPid2)).toBe(false);
    } finally {
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("command timeout terminates SIGTERM-cooperative and SIGTERM-ignoring process trees via SIGKILL", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-timeout-"));
    const { faux, dbHandle, repo, runner } = setupBuiltinPi(tempDir);
    try {
      const isPidAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // 1) Cooperative process on timeout
      const ws1 = join(tempDir, "workspaces", "t_to_coop");
      mkdirSync(ws1, { recursive: true });
      const pidFile1 = join(ws1, "pid1.txt");
      repo.createTicket({
        id: "t_to_coop",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Timeout coop",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("run_command", { command: `echo $$ > "${pidFile1}"; sleep 30` })]),
        fauxAssistantMessage([
          fauxToolCall("finish_task", {
            ticket_id: "t_to_coop",
            status: "failed",
            narration_hint: "timed out",
          }),
        ]),
      ]);
      const r1 = await runner.execute(
        { ticketId: "t_to_coop", contextId: "ctx1", briefTitle: "Timeout coop", backend: "builtin-pi" },
        makeBaseMandate("t_to_coop", ws1, { execution_mode: "vm_unrestricted", timeout_ms: 300 }),
      );
      expect(r1.status).toBe("failed");
      expect(existsSync(pidFile1)).toBe(true);
      expect(isPidAlive(Number(readFileSync(pidFile1, "utf8").trim()))).toBe(false);

      // 2) Stubborn process on timeout (ignores SIGTERM, killed by SIGKILL after 2s grace)
      const ws2 = join(tempDir, "workspaces", "t_to_stubborn");
      mkdirSync(ws2, { recursive: true });
      const pidFile2 = join(ws2, "pid2.txt");
      const subPidFile2 = join(ws2, "subpid2.txt");
      repo.createTicket({
        id: "t_to_stubborn",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Timeout stubborn",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("run_command", {
            command: `trap '' TERM; sleep 30 & echo $! > "${subPidFile2}"; echo $$ > "${pidFile2}"; wait`,
          }),
        ]),
        fauxAssistantMessage([
          fauxToolCall("finish_task", {
            ticket_id: "t_to_stubborn",
            status: "failed",
            narration_hint: "timed out via sigkill",
          }),
        ]),
      ]);
      const tStart = Date.now();
      const r2 = await runner.execute(
        { ticketId: "t_to_stubborn", contextId: "ctx2", briefTitle: "Timeout stubborn", backend: "builtin-pi" },
        makeBaseMandate("t_to_stubborn", ws2, { execution_mode: "vm_unrestricted", timeout_ms: 300 }),
      );
      const elapsed = Date.now() - tStart;
      expect(r2.status).toBe("failed");
      expect(elapsed).toBeLessThan(8_000);
      expect(existsSync(pidFile2)).toBe(true);
      expect(existsSync(subPidFile2)).toBe(true);
      expect(isPidAlive(Number(readFileSync(pidFile2, "utf8").trim()))).toBe(false);
      expect(isPidAlive(Number(readFileSync(subPidFile2, "utf8").trim()))).toBe(false);
    } finally {
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("shell exiting immediately on SIGTERM still sends SIGKILL to surviving grandchild in process group (both /stop and timeout)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-grandchild-"));
    const { faux, dbHandle, repo, runner } = setupBuiltinPi(tempDir);
    const trackedGrandchildren: number[] = [];
    const waitForPidFile = async (pidPath: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(pidPath)) {
          const raw = readFileSync(pidPath, "utf8").trim();
          const pid = Number(raw);
          if (Number.isFinite(pid) && pid > 0) return pid;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for pid file ${pidPath}`);
    };
    const isPidAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
      }
    };
    const waitForPidDead = async (pid: number, maxWaitMs: number) => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return !isPidAlive(pid);
    };

    try {
      // 1) /stop abort: parent sh exits immediately on SIGTERM, grandchild ignores SIGTERM
      const ws1 = join(tempDir, "workspaces", "t_gc_stop");
      mkdirSync(ws1, { recursive: true });
      const gcPidFile1 = join(ws1, "gc1.pid");
      repo.createTicket({
        id: "t_gc_stop",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Grandchild stop",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("run_command", {
            command: `trap 'exit 0' TERM; bun -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' & echo $! > "${gcPidFile1}"; wait`,
          }),
        ]),
        fauxAssistantMessage("aborted"),
      ]);
      const exec1 = runner.execute(
        { ticketId: "t_gc_stop", contextId: "ctx_gc1", briefTitle: "Grandchild stop", backend: "builtin-pi" },
        makeBaseMandate("t_gc_stop", ws1, { execution_mode: "vm_unrestricted", timeout_ms: 15_000 }),
      );
      const gcPid1 = await waitForPidFile(gcPidFile1);
      trackedGrandchildren.push(gcPid1);
      await runner.abort("t_gc_stop");
      const res1 = await exec1;
      expect(res1.status).toBe("failed");
      expect(await waitForPidDead(gcPid1, 3_000)).toBe(true);

      // 2) Command timeout: parent sh exits immediately on SIGTERM, grandchild ignores SIGTERM
      const ws2 = join(tempDir, "workspaces", "t_gc_timeout");
      mkdirSync(ws2, { recursive: true });
      const gcPidFile2 = join(ws2, "gc2.pid");
      repo.createTicket({
        id: "t_gc_timeout",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Grandchild timeout",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("run_command", {
            command: `trap 'exit 0' TERM; bun -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' & echo $! > "${gcPidFile2}"; wait`,
          }),
        ]),
        fauxAssistantMessage([
          fauxToolCall("finish_task", {
            ticket_id: "t_gc_timeout",
            status: "failed",
            narration_hint: "timed out",
          }),
        ]),
      ]);
      const exec2 = runner.execute(
        { ticketId: "t_gc_timeout", contextId: "ctx_gc2", briefTitle: "Grandchild timeout", backend: "builtin-pi" },
        makeBaseMandate("t_gc_timeout", ws2, { execution_mode: "vm_unrestricted", timeout_ms: 400 }),
      );
      const gcPid2 = await waitForPidFile(gcPidFile2);
      trackedGrandchildren.push(gcPid2);
      await exec2;
      expect(await waitForPidDead(gcPid2, 3_500)).toBe(true);
    } finally {
      for (const pid of trackedGrandchildren) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("independent parent-process shutdown awaits process-group SIGKILL before process.exit(0) (direct and /stop-then-shutdown)", async () => {
    const assertProcessDeadEsrch = (pid: number) => {
      let errCode: string | undefined;
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        errCode = (err as NodeJS.ErrnoException | undefined)?.code;
      }
      expect(alive).toBe(false);
      expect(errCode).toBe("ESRCH");
    };

    for (const mode of ["direct", "stop_then_shutdown"] as const) {
      const tempDir = mkdtempSync(join(tmpdir(), `hato-parent-shutdown-${mode}-`));
      const wsDir = join(tempDir, "ws");
      mkdirSync(wsDir, { recursive: true });
      const shPidFile = join(tempDir, "sh.pid");
      const gcPidFile = join(tempDir, "gc.pid");
      const parentScript = join(tempDir, "sim-hato-parent.ts");
      const repoRoot = process.cwd();

      writeFileSync(
        parentScript,
        `
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRegistry } from ${JSON.stringify(join(repoRoot, "src/config/models.ts"))};
import { ScopedProxyRouter } from ${JSON.stringify(join(repoRoot, "src/config/proxy.ts"))};
import { writeHatoConfig } from ${JSON.stringify(join(repoRoot, "src/config/store.ts"))};
import { openDatabase } from ${JSON.stringify(join(repoRoot, "src/db/client.ts"))};
import { HatoRepository } from ${JSON.stringify(join(repoRoot, "src/db/repo.ts"))};
import { createDefaultHatoConfig } from ${JSON.stringify(join(repoRoot, "src/setup/presets.ts"))};
import { BuiltinPiRunner } from ${JSON.stringify(join(repoRoot, "src/worker/builtin-pi.ts"))};

const tempDir = ${JSON.stringify(tempDir)};
const wsDir = ${JSON.stringify(wsDir)};
const shPidFile = ${JSON.stringify(shPidFile)};
const gcPidFile = ${JSON.stringify(gcPidFile)};
const mode = ${JSON.stringify(mode)};

const faux = fauxProvider({
  api: "hato-faux-api",
  provider: "faux-provider",
  models: [{ id: "faux-worker-1", name: "Faux Worker" }],
  tokensPerSecond: 10000,
});
const hatoTomlPath = join(tempDir, "hato.toml");
const modelsTomlPath = join(tempDir, "models.toml");
const cfg = createDefaultHatoConfig();
cfg.paths.workspaces_dir = join(tempDir, "workspaces");
writeHatoConfig(hatoTomlPath, cfg, { backup: false });
writeFileSync(
  modelsTomlPath,
  \`
[slots]
persona = "faux-provider/faux-worker-1"
router = "faux-provider/faux-worker-1"
curator = "faux-provider/faux-worker-1"
worker = "faux-provider/faux-worker-1"
hindsight_llm = "faux-provider/faux-worker-1"

[providers]
\`,
  "utf8",
);
mkdirSync(cfg.paths.workspaces_dir, { recursive: true });

const dbHandle = openDatabase(":memory:");
const repo = new HatoRepository(dbHandle.db);
const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
  extraProviders: [faux.provider],
});
const runner = new BuiltinPiRunner({
  getHatoConfig: () => cfg,
  getMcpConfig: () => ({ mcpServers: {} }),
  modelRegistry,
  proxyRouter: new ScopedProxyRouter([]),
  repo,
});

const ticketId = "t_parent_shutdown";
repo.createTicket({
  id: ticketId,
  canonicalUserId: "owner",
  status: "running",
  backend: "builtin-pi",
  briefTitle: "Parent shutdown test",
  originChannel: "qq",
});
faux.setResponses([
  fauxAssistantMessage([
    fauxToolCall("run_command", {
      command: \`trap 'exit 0' TERM; bun -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 15000)' & echo $! > "\${gcPidFile}"; echo $$ > "\${shPidFile}"; wait\`,
    }),
  ]),
  fauxAssistantMessage("done"),
]);

void runner.execute(
  { ticketId, contextId: "ctx_parent", briefTitle: "Parent shutdown test", backend: "builtin-pi" },
  {
    ticket_id: ticketId,
    execution_mode: "vm_unrestricted",
    workspace_mode: "isolated",
    workspace_dir: wsDir,
    is_host_repo: false,
    deliver_files: true,
    network: "none",
    allowed_mcp_servers: [],
    skills: [],
    confirm_before: [],
    timeout_ms: 15_000,
  },
);

const deadline = Date.now() + 8_000;
while (Date.now() < deadline) {
  if (existsSync(gcPidFile) && existsSync(shPidFile)) {
    const g = Number(readFileSync(gcPidFile, "utf8").trim());
    const s = Number(readFileSync(shPidFile, "utf8").trim());
    if (Number.isFinite(g) && g > 0 && Number.isFinite(s) && s > 0) break;
  }
  await new Promise((r) => setTimeout(r, 20));
}

if (mode === "stop_then_shutdown") {
  const stopPromise = runner.abort(ticketId);
  await new Promise((r) => setTimeout(r, 50));
  await runner.abortAll();
  await stopPromise;
} else {
  await runner.abortAll();
}

dbHandle.close();
process.exit(0);
`,
        "utf8",
      );

      let parentProc: ReturnType<typeof spawn> | null = null;
      let gcPid = 0;
      let shPid = 0;
      try {
        parentProc = spawn("bun", [parentScript], {
          cwd: repoRoot,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        parentProc.stderr?.on("data", (chunk) => {
          stderr += String(chunk);
        });

        const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
          const timer = setTimeout(() => {
            rejectExit(new Error(`Simulated parent (${mode}) timed out. stderr=${stderr}`));
          }, 12_000);
          parentProc!.once("exit", (code) => {
            clearTimeout(timer);
            resolveExit(code);
          });
          parentProc!.once("error", (err) => {
            clearTimeout(timer);
            rejectExit(err);
          });
        });

        expect(exitCode, `stderr=${stderr}`).toBe(0);
        expect(existsSync(gcPidFile)).toBe(true);
        expect(existsSync(shPidFile)).toBe(true);
        gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
        shPid = Number(readFileSync(shPidFile, "utf8").trim());
        expect(gcPid).toBeGreaterThan(0);
        expect(shPid).toBeGreaterThan(0);

        // Immediately after parent exits, both grandchild PID and process group (-pgid) must already be dead (ESRCH)
        assertProcessDeadEsrch(gcPid);
        assertProcessDeadEsrch(-shPid);
      } finally {
        if (parentProc && parentProc.exitCode === null) {
          try {
            parentProc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        if (gcPid > 0) {
          try {
            process.kill(gcPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        if (shPid > 0) {
          try {
            process.kill(-shPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });
});

describe("Incomplete ACP Normalization (max_tokens / max_turn_requests)", () => {
  for (const stopReason of ["max_tokens", "max_turn_requests"] as const) {
    test(`${stopReason} never reports done across empty, partial, file-creating, and 'done'-claiming outputs`, () => {
      const tempDir = mkdtempSync(join(tmpdir(), `hato-stop-${stopReason}-`));
      try {
        const before = new Set<string>();
        writeFileSync(join(tempDir, "partial.txt"), "partial artifact", "utf8");

        const cases = [
          { name: "empty text", finalText: "" },
          { name: "partial text", finalText: "Halfway through refactoring..." },
          { name: "plain done claim", finalText: "done" },
          {
            name: "json done claim",
            finalText: JSON.stringify({
              ticket_id: "t_inc",
              status: "done",
              narration_hint: "done",
              artifacts: [{ path: "partial.txt" }],
            }),
          },
        ];

        for (const c of cases) {
          const res = normalizeExternalCliResult({
            ticketId: "t_inc",
            workspaceDir: tempDir,
            isHostRepo: false,
            isSharedWorkspace: false,
            beforeFilesSnapshot: before,
            exitCode: 0,
            signal: null,
            finalText: c.finalText,
            stderrText: "diag stderr line",
            stopReason,
            timedOut: false,
          });
          expect(res.status).toBe("failed");
          expect(res.narration_hint).not.toBe("后台任务执行完成。");
          expect(res.narration_hint).toContain(stopReason);
          expect(res.caveats.some((cv) => cv.includes(stopReason))).toBe(true);
          expect(res.artifacts.some((a) => a.filename === "partial.txt")).toBe(true);
          expect(res.verbatim_blocks.some((b) => b.content.includes("diag stderr line"))).toBe(true);
          if (c.finalText) {
            expect(res.verbatim_blocks.some((b) => b.content.includes(c.finalText))).toBe(true);
          }
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  }

  test("normal end_turn still returns done cleanly", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-stop-end-turn-"));
    try {
      const res = normalizeExternalCliResult({
        ticketId: "t_ok",
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: false,
        beforeFilesSnapshot: new Set(),
        exitCode: 0,
        signal: null,
        finalText: "All tasks completed cleanly.",
        stderrText: "",
        stopReason: "end_turn",
        timedOut: false,
      });
      expect(res.status).toBe("done");
      expect(res.narration_hint).toBe("All tasks completed cleanly.");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Sensitive Artifact Handling", () => {
  test("normal-named PDF with sensitive:true preserves sensitive flag and is excluded from auto-send", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-pdf-"));
    try {
      writeFileSync(join(tempDir, "report.pdf"), "pdf-secret", "utf8");
      const res = normalizeExternalCliResult({
        ticketId: "t_sens_pdf",
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: JSON.stringify({
          ticket_id: "t_sens_pdf",
          status: "done",
          narration_hint: "generated report",
          artifacts: [{ path: "report.pdf", sensitive: true }],
        }),
        stderrText: "",
        stopReason: "end_turn",
      });
      expect(res.artifacts.length).toBe(1);
      expect(res.artifacts[0]?.sensitive).toBe(true);

      const safe = res.artifacts.filter((a) => !a.sensitive);
      const partition = partitionTicketArtifacts({
        artifacts: safe,
        canAutoSend: true,
        deliverFiles: true,
      });
      expect(partition.autoDelivered).toEqual([]);
      expect(partition.onDemand).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("normal-named PNG with sensitive:true is NOT passed to model context and NOT auto-sent", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-png-"));
    try {
      writeFileSync(join(tempDir, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const res = normalizeExternalCliResult({
        ticketId: "t_sens_png",
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: JSON.stringify({
          ticket_id: "t_sens_png",
          status: "done",
          narration_hint: "generated chart",
          artifacts: [{ path: "chart.png", sensitive: true }],
        }),
        stderrText: "",
        stopReason: "end_turn",
      });
      expect(res.artifacts[0]?.sensitive).toBe(true);
      expect(res.artifacts[0]?.send_as).toBe("photo");

      const safe = res.artifacts.filter((a) => !a.sensitive);
      const images = await loadArtifactImagesForModel(safe);
      expect(images).toEqual([]);
      const partition = partitionTicketArtifacts({
        artifacts: safe,
        canAutoSend: true,
        deliverFiles: true,
      });
      expect(partition.autoDelivered).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test(".env with sensitive:false is STILL treated as sensitive", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-env-"));
    try {
      writeFileSync(join(tempDir, ".env"), "SECRET=123", "utf8");
      const res = normalizeExternalCliResult({
        ticketId: "t_sens_env",
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: JSON.stringify({
          ticket_id: "t_sens_env",
          status: "done",
          narration_hint: "updated env",
          artifacts: [{ path: ".env", sensitive: false }],
        }),
        stderrText: "",
        stopReason: "end_turn",
      });
      expect(res.artifacts.length).toBe(1);
      expect(res.artifacts[0]?.sensitive).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("duplicate/aliased artifact where any entry is sensitive stays sensitive after merge", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-alias-"));
    try {
      writeFileSync(join(tempDir, "report.pdf"), "secret-content", "utf8");
      const res = normalizeExternalCliResult({
        ticketId: "t_sens_alias",
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: JSON.stringify({
          ticket_id: "t_sens_alias",
          status: "done",
          narration_hint: "done",
          artifacts: [
            { path: "./report.pdf", sensitive: false },
            { path: "sub/../report.pdf", sensitive: true },
          ],
        }),
        stderrText: "",
        stopReason: "end_turn",
      });
      expect(res.artifacts.length).toBe(1);
      expect(res.artifacts[0]?.sensitive).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("src/main.ts sensitive artifact confirmation copy uses generic '敏感文件' with filename and target channel", () => {
    const mainSrc = readFileSync(resolve(process.cwd(), "src/main.ts"), "utf8");
    const confirmIdx = mainSrc.indexOf("kind: \"send_env_file\"");
    expect(confirmIdx).toBeGreaterThan(-1);
    const workerConfirmIdx = mainSrc.indexOf("briefTitle: `确认发送敏感文件: ${sensitive.filename}`");
    expect(workerConfirmIdx).toBeGreaterThan(-1);
    const block = mainSrc.slice(workerConfirmIdx, workerConfirmIdx + 360);
    expect(block).toContain("等待主人确认外发敏感文件");
    expect(block).toContain("${sensitive.filename}");
    expect(block).toContain("${outbound.channel.toUpperCase()}");
    expect(block).not.toContain(".env 文件");
  });

  test("output limit (max_tokens / max_turn_requests) preserves sensitive:true on normal-named artifacts for both complete and truncated JSON", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-limit-"));
    try {
      const beforeSnapshot = snapshotWorkspaceFiles(tempDir);
      writeFileSync(join(tempDir, "report.pdf"), "pdf-secret", "utf8");
      writeFileSync(join(tempDir, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const completeJson = JSON.stringify({
        ticket_id: "t_sens_limit",
        status: "done",
        narration_hint: "generated files",
        artifacts: [
          { path: "report.pdf", sensitive: true },
          { path: "chart.png", sensitive: true },
        ],
      });

      for (const stopReason of ["max_tokens", "max_turn_requests"] as const) {
        const res = normalizeExternalCliResult({
          ticketId: "t_sens_limit",
          workspaceDir: tempDir,
          isHostRepo: false,
          isSharedWorkspace: false,
          beforeFilesSnapshot: beforeSnapshot,
          exitCode: 0,
          signal: null,
          finalText: completeJson,
          stderrText: "",
          stopReason,
        });
        expect(res.status).toBe("failed");
        const report = res.artifacts.find((a) => a.filename === "report.pdf");
        const chart = res.artifacts.find((a) => a.filename === "chart.png");
        expect(report?.sensitive).toBe(true);
        expect(chart?.sensitive).toBe(true);
      }

      const truncatedJson =
        '{"ticket_id":"t_sens_limit","status":"done","narration_hint":"partial","artifacts":[{"path":"report.pdf","sensitive":true},{"sensitive":true,"path":"chart.png"';
      const truncatedRes = normalizeExternalCliResult({
        ticketId: "t_sens_limit",
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: false,
        beforeFilesSnapshot: beforeSnapshot,
        exitCode: 0,
        signal: null,
        finalText: truncatedJson,
        stderrText: "",
        stopReason: "max_tokens",
      });
      expect(truncatedRes.status).toBe("failed");
      const reportTrunc = truncatedRes.artifacts.find((a) => a.filename === "report.pdf");
      const chartTrunc = truncatedRes.artifacts.find((a) => a.filename === "chart.png");
      expect(reportTrunc?.sensitive).toBe(true);
      expect(chartTrunc?.sensitive).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("corrupted/truncated current-round disk manifest marks unclassified newFiles sensitive:true and blocks auto-delivery and model image loading", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-corrupt-manifest-"));
    try {
      const beforeSnapshot = snapshotWorkspaceFiles(tempDir);
      const runEpoch = Date.now() - 1000;
      writeFileSync(join(tempDir, "report.pdf"), "pdf-secret", "utf8");
      writeFileSync(join(tempDir, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      // Truncated manifest: chart.png was cut off before `"sensitive": true`
      writeFileSync(
        join(tempDir, "_hato_result.t_sens_corrupt.json"),
        '{"ticket_id":"t_sens_corrupt","status":"done","artifacts":[{"path":"report.pdf","sensitive":true},{"path":"chart.png"',
        "utf8",
      );

      const res = normalizeExternalCliResult({
        ticketId: "t_sens_corrupt",
        runEpoch,
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: false,
        beforeFilesSnapshot: beforeSnapshot,
        exitCode: 0,
        signal: null,
        finalText: "Generated report.pdf and chart.png.",
        stderrText: "",
        stopReason: "end_turn",
      });

      const report = res.artifacts.find((a) => a.filename === "report.pdf");
      const chart = res.artifacts.find((a) => a.filename === "chart.png");
      expect(report?.sensitive).toBe(true);
      expect(chart?.sensitive).toBe(true);
      expect(res.caveats.some((c) => c.includes("损坏"))).toBe(true);

      const safe = res.artifacts.filter((a) => !a.sensitive);
      const partition = partitionTicketArtifacts({
        artifacts: safe,
        canAutoSend: true,
        deliverFiles: true,
      });
      const images = await loadArtifactImagesForModel(safe);
      expect(partition.autoDelivered).toEqual([]);
      expect(partition.onDemand).toEqual([]);
      expect(images).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("conflicting disk manifest and finalText JSON preserves sensitive:true in both directions and blocks auto-delivery and model image loading", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sens-conflict-"));
    try {
      const runEpoch = Date.now() - 1000;
      writeFileSync(join(tempDir, "report.pdf"), "pdf-secret", "utf8");
      writeFileSync(join(tempDir, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Direction A: disk manifest (rejected due to status:"done" on hard failure) marks sensitive:true,
      // while accepted finalText JSON (status:"failed") marks sensitive:false.
      writeFileSync(
        join(tempDir, "_hato_result.t_conflict_a.json"),
        JSON.stringify({
          ticket_id: "t_conflict_a",
          status: "done",
          narration_hint: "manifest done",
          artifacts: [
            { path: "report.pdf", sensitive: true },
            { path: "chart.png", sensitive: true },
          ],
        }),
        "utf8",
      );
      const resA = normalizeExternalCliResult({
        ticketId: "t_conflict_a",
        runEpoch,
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: true,
        exitCode: 1,
        signal: null,
        finalText: JSON.stringify({
          ticket_id: "t_conflict_a",
          status: "failed",
          narration_hint: "failed cleanly",
          artifacts: [
            { path: "report.pdf", sensitive: false },
            { path: "chart.png", sensitive: false },
          ],
        }),
        stderrText: "",
        stopReason: "end_turn",
      });
      expect(resA.status).toBe("failed");
      expect(resA.artifacts.find((a) => a.filename === "report.pdf")?.sensitive).toBe(true);
      expect(resA.artifacts.find((a) => a.filename === "chart.png")?.sensitive).toBe(true);
      const safeA = resA.artifacts.filter((a) => !a.sensitive);
      expect(partitionTicketArtifacts({ artifacts: safeA, canAutoSend: true, deliverFiles: true }).autoDelivered).toEqual([]);
      expect(await loadArtifactImagesForModel(safeA)).toEqual([]);

      // Direction B: accepted disk manifest (status:"done") marks sensitive:false,
      // while finalText JSON marks sensitive:true.
      writeFileSync(
        join(tempDir, "_hato_result.t_conflict_b.json"),
        JSON.stringify({
          ticket_id: "t_conflict_b",
          status: "done",
          narration_hint: "manifest done",
          artifacts: [
            { path: "report.pdf", sensitive: false },
            { path: "chart.png", sensitive: false },
          ],
        }),
        "utf8",
      );
      const resB = normalizeExternalCliResult({
        ticketId: "t_conflict_b",
        runEpoch,
        workspaceDir: tempDir,
        isHostRepo: false,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: JSON.stringify({
          ticket_id: "t_conflict_b",
          status: "done",
          narration_hint: "final text",
          artifacts: [
            { path: "report.pdf", sensitive: true },
            { path: "chart.png", sensitive: true },
          ],
        }),
        stderrText: "",
        stopReason: "end_turn",
      });
      expect(resB.status).toBe("done");
      expect(resB.artifacts.find((a) => a.filename === "report.pdf")?.sensitive).toBe(true);
      expect(resB.artifacts.find((a) => a.filename === "chart.png")?.sensitive).toBe(true);
      const safeB = resB.artifacts.filter((a) => !a.sensitive);
      expect(partitionTicketArtifacts({ artifacts: safeB, canAutoSend: true, deliverFiles: true }).autoDelivered).toEqual([]);
      expect(await loadArtifactImagesForModel(safeB)).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
