import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { AGENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import type { WorkerMandate } from "../src/dispatch/schema.js";
import { MemoryEchoStore } from "../src/memory/memoryecho.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { getRuntimeLogs } from "../src/utils/logger.js";
import { WorkerDispatcher } from "../src/worker/backend.js";
import { BuiltinPiRunner } from "../src/worker/builtin-pi.js";
import { ExternalCliRunner } from "../src/worker/external-cli.js";

function makeBaseMandate(
  ticketId: string,
  workspaceDir: string,
  overrides?: Partial<WorkerMandate>,
): WorkerMandate {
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
  mkdirSync(cfg.paths.workspaces_dir, { recursive: true });
  const dbHandle = openDatabase(":memory:");
  const repo = new HatoRepository(dbHandle.db);
  const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
    extraProviders: [faux.provider],
  });
  const runner = new BuiltinPiRunner({
    getHatoConfig: () => cfg,
    modelRegistry,
    proxyRouter: new ScopedProxyRouter([]),
    repo,
  });
  return { faux, dbHandle, repo, runner, cfg };
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

async function waitForNumberFile(filePath: string, timeoutMs = 8_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf8").trim();
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) return num;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for pid file ${filePath}`);
}

describe("P1-2: BuiltinPiRunner Shutdown Keepalive & Unconfirmed Exit Reporting", () => {
  test("releases cleanup handles immediately when inherited-pipe child exits early without waiting full graceMs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-early-exit-"));
    const { faux, dbHandle, repo, runner } = setupBuiltinPi(tempDir);
    try {
      const ws = join(tempDir, "workspaces", "t_early");
      mkdirSync(ws, { recursive: true });
      const pidFile = join(ws, "pid.txt");
      repo.createTicket({
        id: "t_early",
        canonicalUserId: "owner",
        status: "running",
        backend: "builtin-pi",
        briefTitle: "Early exit test",
        originChannel: "qq",
      });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("run_command", { command: `echo $$ > "${pidFile}"; sleep 30` }),
        ]),
        fauxAssistantMessage("aborted"),
      ]);

      const execPromise = runner.execute(
        { ticketId: "t_early", contextId: "ctx_early", briefTitle: "Early exit test", backend: "builtin-pi" },
        makeBaseMandate("t_early", ws, { execution_mode: "vm_unrestricted", timeout_ms: 15_000 }),
      );
      const pid = await waitForNumberFile(pidFile);

      const t0 = Date.now();
      const summary = await runner.abortAllDetailed();
      const elapsedMs = Date.now() - t0;
      const result = await execPromise;

      expect(result.status).toBe("failed");
      expect(elapsedMs).toBeLessThan(1000);
      expect(summary).toEqual({
        confirmedCount: 1,
        unconfirmedPgs: [],
        unconfirmedPids: [],
      });
      expect(isPidAlive(pid)).toBe(false);
    } finally {
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("standalone Bun parent keeps event loop alive through SIGTERM -> abortAll() even when descendant redirects all stdio", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-sigterm-keepalive-"));
    const repoRoot = resolve(process.cwd());
    const wsDir = join(tempDir, "workspaces", "t_sigterm_redirect");
    mkdirSync(wsDir, { recursive: true });

    const shPidFile = join(tempDir, "sh.pid");
    const descPidFile = join(tempDir, "desc.pid");
    const markerFile = join(tempDir, "after-abortAll.marker");
    const parentScript = join(tempDir, "parent-runner.ts");

    writeFileSync(
      parentScript,
      `
import { mkdirSync, writeFileSync } from "node:fs";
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
const descPidFile = ${JSON.stringify(descPidFile)};
const markerFile = ${JSON.stringify(markerFile)};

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
  modelRegistry,
  proxyRouter: new ScopedProxyRouter([]),
  repo,
});

const ticketId = "t_sigterm_redirect";
repo.createTicket({
  id: ticketId,
  canonicalUserId: "owner",
  status: "running",
  backend: "builtin-pi",
  briefTitle: "SIGTERM keepalive test",
  originChannel: "qq",
});

// Shell exits immediately on SIGTERM (closing its stdio pipes!), while the grandchild
// redirects stdout/stderr/stdin to /dev/null and ignores SIGTERM for 12s (> graceMs).
// Before the fix, Bun exited naturally at ~186ms with code 0 before abortAll() finished.
faux.setResponses([
  fauxAssistantMessage([
    fauxToolCall("run_command", {
      command: \`trap 'exit 0' TERM; bun -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 12000)' > /dev/null 2>&1 < /dev/null & echo $! > "\${descPidFile}"; echo $$ > "\${shPidFile}"; wait\`,
    }),
  ]),
  fauxAssistantMessage("aborted"),
]);

process.once("SIGTERM", () => {
  void (async () => {
    await runner.abortAll();
    writeFileSync(markerFile, "after-abortAll", "utf8");
    dbHandle.close();
    process.exit(0);
  })();
});

void runner.execute(
  { ticketId, contextId: "ctx_sigterm", briefTitle: "SIGTERM keepalive test", backend: "builtin-pi" },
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
    timeout_ms: 20_000,
  },
);
`,
      "utf8",
    );

    let shPid = 0;
    let descPid = 0;
    const parentProc = Bun.spawn(["bun", parentScript], {
      cwd: repoRoot,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      shPid = await waitForNumberFile(shPidFile);
      descPid = await waitForNumberFile(descPidFile);

      expect(isProcessGroupAlive(shPid)).toBe(true);
      expect(isPidAlive(descPid)).toBe(true);

      // Give bash a brief moment to settle into `wait` before SIGTERM.
      await new Promise((r) => setTimeout(r, 50));
      parentProc.kill("SIGTERM");

      const exitCode = await Promise.race([
        parentProc.exited,
        new Promise<number>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for parent process exit")), 10_000),
        ),
      ]);

      expect(exitCode).toBe(0);
      expect(existsSync(markerFile)).toBe(true);
      expect(readFileSync(markerFile, "utf8")).toBe("after-abortAll");
      expect(isProcessGroupAlive(shPid)).toBe(false);
      expect(isPidAlive(descPid)).toBe(false);
    } finally {
      if (shPid > 0) {
        try {
          process.kill(-shPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      if (descPid > 0) {
        try {
          process.kill(descPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      try {
        parentProc.kill("SIGKILL");
      } catch {
        // already gone
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("logs warning and reports unconfirmed outcome when process group stays alive past postKillWaitMs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-unconfirmed-"));
    const { dbHandle, runner } = setupBuiltinPi(tempDir);
    const child = spawn("bun", ["-e", "setTimeout(() => {}, 20)"], {
      detached: process.platform !== "win32",
      stdio: "ignore",
    });

    try {
      const pgid = child.pid!;
      expect(pgid).toBeGreaterThan(0);

      // Wait for real child to exit cleanly, then simulate stubborn/unkillable process group
      // in `isProcessGroupAlive` so terminateChildProcess reaches the post-SIGKILL timeout branch.
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null) {
          resolveExit();
          return;
        }
        child.once("exit", () => resolveExit());
      });

      const runnerAny = runner as unknown as {
        isProcessGroupAlive: (p: number) => boolean;
        terminateChildProcess: (
          c: typeof child,
          opts?: { graceMs?: number; postKillWaitMs?: number },
        ) => {
          cleanup: () => void;
          done: Promise<{
            confirmed: boolean;
            pgid?: number;
            pid?: number;
            forceKilled: boolean;
          }>;
        };
        activeChildren: Map<string, Set<typeof child>>;
      };

      const originalIsAlive = runnerAny.isProcessGroupAlive.bind(runnerAny);
      runnerAny.isProcessGroupAlive = (p: number) => (p === pgid ? true : originalIsAlive(p));

      const logStartId = (getRuntimeLogs({ limit: 1 }).at(-1)?.id ?? 0);
      const { done } = runnerAny.terminateChildProcess(child, {
        graceMs: 30,
        postKillWaitMs: 60,
      });
      const outcome = await done;

      expect(outcome.confirmed).toBe(false);
      expect(outcome.forceKilled).toBe(true);
      expect(outcome.pgid).toBe(pgid);
      expect(outcome.pid).toBe(pgid);

      const newLogs = getRuntimeLogs({ scope: "WORKER" }).filter((e) => e.id > logStartId);
      expect(newLogs.some((e) => e.message.includes(String(pgid)) && e.category === "WARN")).toBe(true);

      // Also verify abortAllDetailed surfaces unconfirmedPgs/unconfirmedPids
      runnerAny.activeChildren.set("t_unconfirmed", new Set([child]));
      const summary = await runner.abortAllDetailed();
      expect(summary.confirmedCount).toBe(0);
      expect(summary.unconfirmedPgs).toContain(pgid);
      expect(summary.unconfirmedPids).toContain(pgid);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("P2-3: MemoryEchoStore Vault Discovery Cancellation & Shutdown Guard", () => {
  function createDelayedVaultServer() {
    let vaultGetCount = 0;
    let queryCount = 0;
    let createCount = 0;
    const pendingVaultResponses: Array<() => void> = [];

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;

      res.setHeader("Content-Type", "application/json");

      if (req.method === "GET" && req.url === "/api/v1/memory/vaults") {
        vaultGetCount += 1;
        await new Promise<void>((resolveGate) => {
          pendingVaultResponses.push(resolveGate);
        });
        if (res.writableEnded || res.destroyed) return;
        res.statusCode = 200;
        res.end(
          JSON.stringify([
            {
              id: "vault-persona-1",
              name: "hato-owner-persona",
              description: "persona vault",
              vault_type: "normal",
              memory_count: 1,
              storage_bytes: 128,
              created_at: "2026-11-29T00:00:00Z",
              updated_at: "2026-11-29T00:00:00Z",
            },
          ]),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/api/v1/memory/vaults") {
        createCount += 1;
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            id: "vault-created-1",
            name: String(parsed?.name ?? "hato-owner-persona"),
            description: parsed?.description ?? null,
            vault_type: "normal",
            memory_count: 0,
            storage_bytes: 0,
            created_at: "2026-11-29T00:00:00Z",
            updated_at: "2026-11-29T00:00:00Z",
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/api/v1/memory/query-readonly") {
        queryCount += 1;
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            results: [
              {
                id: "mem-1",
                content: "用户喜欢乌龙茶",
                created_at: "2026-11-29T00:00:00Z",
              },
            ],
            degraded: false,
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });

    return {
      server,
      getStats: () => ({ vaultGetCount, queryCount, createCount }),
      releaseAllVaultGets: () => {
        while (pendingVaultResponses.length > 0) {
          const fn = pendingVaultResponses.shift();
          fn?.();
        }
      },
      waitForVaultGetCount: async (target: number) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (vaultGetCount >= target) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for vaultGetCount >= ${target}`);
      },
    };
  }

  function createSpyProxyRouter() {
    const proxyRouter = new ScopedProxyRouter([]);
    const observedSignals: AbortSignal[] = [];
    const origScopedFetch = proxyRouter.scopedFetch.bind(proxyRouter);
    proxyRouter.scopedFetch = (input, init, scope) => {
      if (init?.signal) {
        observedSignals.push(init.signal);
      }
      return origScopedFetch(input, init, scope);
    };
    return { proxyRouter, observedSignals };
  }

  test("single caller abort() + store.close() + dbHandle.close() before delayed vault response performs 0 DB writes and never throws", async () => {
    const delayed = createDelayedVaultServer();
    await new Promise<void>((r) => delayed.server.listen(0, "127.0.0.1", r));
    const addr = delayed.server.address();
    expect(addr && typeof addr !== "string").toBe(true);
    const baseUrl = `http://127.0.0.1:${(addr as { port: number }).port}`;

    const dbHandle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(dbHandle.db);
      let setRuntimeCalls = 0;
      const origSetRuntime = repo.setRuntimeSetting.bind(repo);
      repo.setRuntimeSetting = (key, value) => {
        setRuntimeCalls += 1;
        return origSetRuntime(key, value);
      };

      const { proxyRouter, observedSignals } = createSpyProxyRouter();
      const store = new MemoryEchoStore(
        {
          enabled: true,
          baseUrl,
          apiKeyEnv: "MEMORYECHO_API_KEY",
          timeoutMs: 10_000,
          autoCreateVaults: false,
          vaults: { persona: "", tech: "" },
        },
        proxyRouter,
        repo,
        "as_test_secret",
      );

      const ac = new AbortController();
      const recallPromise = store.recall("owner", {
        bank: "persona",
        query: "用户喝什么茶",
        signal: ac.signal,
      });

      await delayed.waitForVaultGetCount(1);
      expect(observedSignals.length).toBe(1);
      expect(observedSignals[0]!.aborted).toBe(false);

      ac.abort();
      const res = await recallPromise;
      expect(res.ok).toBe(false);
      expect(res.degraded).toBe(true);
      expect(res.items).toEqual([]);
      expect(observedSignals[0]!.aborted).toBe(true);

      store.close();
      dbHandle.close();

      delayed.releaseAllVaultGets();
      await new Promise((r) => setTimeout(r, 80));

      expect(setRuntimeCalls).toBe(0);
      expect(delayed.getStats().queryCount).toBe(0);
    } finally {
      try {
        dbHandle.close();
      } catch {
        // already closed
      }
      delayed.releaseAllVaultGets();
      await new Promise<void>((r) => delayed.server.close(() => r()));
    }
  });

  test("single caller abort() WITHOUT calling store.close() still aborts underlying request and skips DB write after dbHandle.close()", async () => {
    const delayed = createDelayedVaultServer();
    await new Promise<void>((r) => delayed.server.listen(0, "127.0.0.1", r));
    const addr = delayed.server.address();
    const baseUrl = `http://127.0.0.1:${(addr as { port: number }).port}`;

    const dbHandle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(dbHandle.db);
      let setRuntimeCalls = 0;
      const origSetRuntime = repo.setRuntimeSetting.bind(repo);
      repo.setRuntimeSetting = (key, value) => {
        setRuntimeCalls += 1;
        return origSetRuntime(key, value);
      };

      const { proxyRouter, observedSignals } = createSpyProxyRouter();
      const store = new MemoryEchoStore(
        {
          enabled: true,
          baseUrl,
          apiKeyEnv: "MEMORYECHO_API_KEY",
          timeoutMs: 10_000,
          autoCreateVaults: false,
          vaults: { persona: "", tech: "" },
        },
        proxyRouter,
        repo,
        "as_test_secret",
      );

      const ac = new AbortController();
      const recallPromise = store.recall("owner", {
        bank: "persona",
        query: "用户喝什么茶",
        signal: ac.signal,
      });

      await delayed.waitForVaultGetCount(1);
      ac.abort();
      const res = await recallPromise;
      expect(res.ok).toBe(false);
      expect(observedSignals[0]!.aborted).toBe(true);

      // Intentionally close DB without calling store.close()
      dbHandle.close();
      delayed.releaseAllVaultGets();
      await new Promise((r) => setTimeout(r, 80));

      expect(setRuntimeCalls).toBe(0);
      expect(delayed.getStats().queryCount).toBe(0);
    } finally {
      try {
        dbHandle.close();
      } catch {
        // already closed
      }
      delayed.releaseAllVaultGets();
      await new Promise<void>((r) => delayed.server.close(() => r()));
    }
  });

  test("multi-caller shared discovery: A aborts while B waits -> A exits immediately, underlying request stays alive, B succeeds and caches once", async () => {
    const delayed = createDelayedVaultServer();
    await new Promise<void>((r) => delayed.server.listen(0, "127.0.0.1", r));
    const addr = delayed.server.address();
    const baseUrl = `http://127.0.0.1:${(addr as { port: number }).port}`;

    const dbHandle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(dbHandle.db);
      let setRuntimeCalls = 0;
      const origSetRuntime = repo.setRuntimeSetting.bind(repo);
      repo.setRuntimeSetting = (key, value) => {
        setRuntimeCalls += 1;
        return origSetRuntime(key, value);
      };

      const { proxyRouter, observedSignals } = createSpyProxyRouter();
      const store = new MemoryEchoStore(
        {
          enabled: true,
          baseUrl,
          apiKeyEnv: "MEMORYECHO_API_KEY",
          timeoutMs: 10_000,
          autoCreateVaults: false,
          vaults: { persona: "", tech: "" },
        },
        proxyRouter,
        repo,
        "as_test_secret",
      );

      const acA = new AbortController();
      const acB = new AbortController();

      const pA = store.recall("owner", {
        bank: "persona",
        query: "用户喜欢什么茶",
        signal: acA.signal,
      });
      const pB = store.recall("owner", {
        bank: "persona",
        query: "用户喜欢什么茶",
        signal: acB.signal,
      });

      await delayed.waitForVaultGetCount(1);
      expect(delayed.getStats().vaultGetCount).toBe(1);
      expect(observedSignals.length).toBe(1);

      // Abort A only: A resolves immediately, underlying HTTP request is NOT aborted.
      acA.abort();
      const resA = await pA;
      expect(resA.ok).toBe(false);
      expect(resA.degraded).toBe(true);
      expect(observedSignals[0]!.aborted).toBe(false);

      // Now release server response so B finishes discovery, caches once, and queries readonly.
      delayed.releaseAllVaultGets();
      const resB = await pB;
      expect(resB.ok).toBe(true);
      expect(resB.items.length).toBe(1);
      expect(resB.items[0]?.content).toBe("用户喜欢乌龙茶");
      expect(setRuntimeCalls).toBe(1);
      expect(delayed.getStats().vaultGetCount).toBe(1);
      expect(delayed.getStats().queryCount).toBe(1);
    } finally {
      dbHandle.close();
      delayed.releaseAllVaultGets();
      await new Promise<void>((r) => delayed.server.close(() => r()));
    }
  });

  test("multi-caller shared discovery: A aborts then last waiter B aborts -> underlying request aborts immediately and 0 DB writes after close", async () => {
    const delayed = createDelayedVaultServer();
    await new Promise<void>((r) => delayed.server.listen(0, "127.0.0.1", r));
    const addr = delayed.server.address();
    const baseUrl = `http://127.0.0.1:${(addr as { port: number }).port}`;

    const dbHandle = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(dbHandle.db);
      let setRuntimeCalls = 0;
      const origSetRuntime = repo.setRuntimeSetting.bind(repo);
      repo.setRuntimeSetting = (key, value) => {
        setRuntimeCalls += 1;
        return origSetRuntime(key, value);
      };

      const { proxyRouter, observedSignals } = createSpyProxyRouter();
      const store = new MemoryEchoStore(
        {
          enabled: true,
          baseUrl,
          apiKeyEnv: "MEMORYECHO_API_KEY",
          timeoutMs: 10_000,
          autoCreateVaults: false,
          vaults: { persona: "", tech: "" },
        },
        proxyRouter,
        repo,
        "as_test_secret",
      );

      const acA = new AbortController();
      const acB = new AbortController();

      const pA = store.recall("owner", {
        bank: "persona",
        query: "用户喜欢什么茶",
        signal: acA.signal,
      });
      const pB = store.recall("owner", {
        bank: "persona",
        query: "用户喜欢什么茶",
        signal: acB.signal,
      });

      await delayed.waitForVaultGetCount(1);
      expect(observedSignals.length).toBe(1);

      acA.abort();
      const resA = await pA;
      expect(resA.ok).toBe(false);
      expect(observedSignals[0]!.aborted).toBe(false);

      // Last waiter B aborts -> underlying request immediately aborts!
      acB.abort();
      const resB = await pB;
      expect(resB.ok).toBe(false);
      expect(observedSignals[0]!.aborted).toBe(true);

      dbHandle.close();
      delayed.releaseAllVaultGets();
      await new Promise((r) => setTimeout(r, 80));

      expect(setRuntimeCalls).toBe(0);
      expect(delayed.getStats().queryCount).toBe(0);
    } finally {
      try {
        dbHandle.close();
      } catch {
        // already closed
      }
      delayed.releaseAllVaultGets();
      await new Promise<void>((r) => delayed.server.close(() => r()));
    }
  });
});

describe("P1: ExternalCliRunner ACP Process Cleanup & WorkerAbortOutcome", () => {
  test(
    "standalone Bun parent receiving SIGTERM awaits ACP cancel + SIGTERM/SIGKILL cleanup before exit so stubborn ACP child and descendant are gone",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-sigterm-parent-"));
      const repoRoot = resolve(process.cwd());
      const wsDir = join(tempDir, "workspaces", "t_acp_sigterm");
      mkdirSync(wsDir, { recursive: true });

      const acpPidFile = join(tempDir, "acp.pid");
      const acpDescPidFile = join(tempDir, "acp-desc.pid");
      const promptSeenFile = join(tempDir, "prompt-seen.txt");
      const cancelSeenFile = join(tempDir, "cancel-seen.txt");
      const markerFile = join(tempDir, "parent-after-abortAll.json");
      const acpAgentScript = join(tempDir, "stubborn-acp-agent.ts");
      const parentScript = join(tempDir, "acp-parent-runner.ts");

      writeFileSync(
        acpAgentScript,
        `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AGENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(join(repoRoot, "node_modules/@agentclientprotocol/sdk"))};

// Self-destruct safety cap (15s) to prevent orphan leaks if anything fails
setTimeout(() => process.exit(99), 15_000).unref();

// Ignore SIGTERM so ExternalCliRunner/AcpSessionConnection must escalate to SIGKILL
process.on("SIGTERM", () => {});

const desc = spawn(
  process.execPath,
  ["-e", 'process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 15000)'],
  { stdio: "ignore" },
);
writeFileSync(${JSON.stringify(acpDescPidFile)}, String(desc.pid), "utf8");
writeFileSync(${JSON.stringify(acpPidFile)}, String(process.pid), "utf8");

const writable = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
const readable = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(writable, readable);

const app = agent({ name: "stubborn-acp-agent" })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false, mcpCapabilities: { http: false, sse: false } },
    agentInfo: { name: "stubborn-acp-agent", version: "1.0.0" },
  }))
  .onRequest(AGENT_METHODS.session_new, async () => ({
    sessionId: "sess-stubborn-1",
    modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] },
    configOptions: [],
  }))
  .onNotification(AGENT_METHODS.session_cancel, async () => {
    writeFileSync(${JSON.stringify(cancelSeenFile)}, "cancelled", "utf8");
    // Intentionally do NOT exit or resolve session_prompt on session/cancel!
  })
  .onRequest(AGENT_METHODS.session_prompt, async () => {
    writeFileSync(${JSON.stringify(promptSeenFile)}, "1", "utf8");
    await new Promise((r) => setTimeout(r, 14_000));
    return { stopReason: "end_turn" };
  });

app.connect(stream);
`,
        "utf8",
      );

      writeFileSync(
        parentScript,
        `
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ScopedProxyRouter } from ${JSON.stringify(join(repoRoot, "src/config/proxy.ts"))};
import { createDefaultHatoConfig } from ${JSON.stringify(join(repoRoot, "src/setup/presets.ts"))};
import { ExternalCliRunner } from ${JSON.stringify(join(repoRoot, "src/worker/external-cli.ts"))};

const tempDir = ${JSON.stringify(tempDir)};
const wsDir = ${JSON.stringify(wsDir)};
const acpAgentScript = ${JSON.stringify(acpAgentScript)};
const markerFile = ${JSON.stringify(markerFile)};

const cfg = createDefaultHatoConfig();
cfg.paths.workspaces_dir = join(tempDir, "workspaces");
mkdirSync(cfg.paths.workspaces_dir, { recursive: true });

const runner = new ExternalCliRunner({
  getHatoConfig: () => cfg,
  getMcpConfig: () => ({ mcpServers: {} }),
  proxyRouter: new ScopedProxyRouter([]),
  verifyBackendCapabilities: async () => ({ ok: true }),
  spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) =>
    spawn(process.execPath, [acpAgentScript], opts)) as unknown as typeof spawn,
});

const handleShutdown = () => {
  void (async () => {
    const outcome = await runner.abortAll();
    writeFileSync(markerFile, JSON.stringify({ afterAbortAll: true, outcome }), "utf8");
    process.exit(0);
  })();
};
process.once("SIGTERM", handleShutdown);
process.once("SIGINT", handleShutdown);

void runner.execute(
  {
    ticketId: "t_acp_sigterm",
    canonicalUserId: "owner",
    contextId: "ctx_acp_sigterm",
    briefTitle: "ACP SIGTERM cleanup test",
    backend: "codex-cli",
    externalSessionId: null,
  },
  {
    workspace_mode: "isolated",
    workspace_dir: wsDir,
    is_host_repo: false,
    deliver_files: true,
    network: "none",
    allowed_mcp_servers: [],
    skills: [],
    confirm_before: [],
    timeout_ms: 20_000,
  },
);
`,
        "utf8",
      );

      let acpPid = 0;
      let acpDescPid = 0;
      const parentProc = Bun.spawn(["bun", parentScript], {
        cwd: repoRoot,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      try {
        acpPid = await waitForNumberFile(acpPidFile);
        acpDescPid = await waitForNumberFile(acpDescPidFile);

        expect(isPidAlive(acpPid)).toBe(true);
        expect(isProcessGroupAlive(acpPid)).toBe(true);
        expect(isPidAlive(acpDescPid)).toBe(true);

        // Wait until initialize + session_new + session_prompt are active
        await waitForNumberFile(promptSeenFile);
        parentProc.kill("SIGTERM");

        const exitCode = await Promise.race([
          parentProc.exited,
          new Promise<number>((_, reject) =>
            setTimeout(
              () => reject(new Error("Timed out waiting for simulated Hato parent process exit")),
              15_000,
            ),
          ),
        ]);

        expect(exitCode).toBe(0);
        expect(existsSync(cancelSeenFile)).toBe(true);
        expect(existsSync(markerFile)).toBe(true);
        const marker = JSON.parse(readFileSync(markerFile, "utf8")) as {
          afterAbortAll: boolean;
          outcome: { processExitUnconfirmed?: boolean };
        };
        expect(marker.afterAbortAll).toBe(true);
        expect(marker.outcome.processExitUnconfirmed).toBe(false);

        // Immediately upon parent exit, both ACP child and its spawned descendant must be dead!
        expect(isPidAlive(acpPid)).toBe(false);
        expect(isProcessGroupAlive(acpPid)).toBe(false);
        expect(isPidAlive(acpDescPid)).toBe(false);
      } finally {
        if (acpPid > 0) {
          try {
            process.kill(-acpPid, "SIGKILL");
          } catch {
            // already gone
          }
          try {
            process.kill(acpPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        if (acpDescPid > 0) {
          try {
            process.kill(acpDescPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        try {
          parentProc.kill("SIGKILL");
        } catch {
          // already gone
        }
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test("ExternalCliRunner.abort returns quickly without full CANCEL_GRACE_MS when ACP child exits promptly on session/cancel", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-fast-cancel-"));
    const repoRoot = resolve(process.cwd());
    const wsDir = join(tempDir, "workspaces", "t_acp_fast");
    mkdirSync(wsDir, { recursive: true });
    const acpPidFile = join(tempDir, "fast-acp.pid");
    const promptSeenFile = join(tempDir, "fast-prompt-seen.txt");
    const agentScript = join(tempDir, "fast-acp-agent.ts");

    writeFileSync(
      agentScript,
      `
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AGENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(join(repoRoot, "node_modules/@agentclientprotocol/sdk"))};

setTimeout(() => process.exit(99), 10_000).unref();
writeFileSync(${JSON.stringify(acpPidFile)}, String(process.pid), "utf8");

const writable = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
const readable = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(writable, readable);

const app = agent({ name: "fast-acp-agent" })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false, mcpCapabilities: { http: false, sse: false } },
    agentInfo: { name: "fast-acp-agent", version: "1.0.0" },
  }))
  .onRequest(AGENT_METHODS.session_new, async () => ({
    sessionId: "sess-fast-1",
    modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] },
    configOptions: [],
  }))
  .onNotification(AGENT_METHODS.session_cancel, async () => {
    process.exit(0);
  })
  .onRequest(AGENT_METHODS.session_prompt, async () => {
    writeFileSync(${JSON.stringify(promptSeenFile)}, "1", "utf8");
    await new Promise((r) => setTimeout(r, 10_000));
    return { stopReason: "end_turn" };
  });

app.connect(stream);
`,
      "utf8",
    );

    let acpPid = 0;
    try {
      const cfg = createDefaultHatoConfig();
      cfg.paths.workspaces_dir = join(tempDir, "workspaces");

      const runner = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => ({ ok: true }),
        spawnProcess: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) =>
          spawn(process.execPath, [agentScript], opts)) as unknown as typeof spawn,
      });

      const execPromise = runner.execute(
        {
          ticketId: "t_acp_fast",
          canonicalUserId: "owner",
          contextId: "ctx_fast",
          briefTitle: "Fast ACP cancel",
          backend: "codex-cli",
          externalSessionId: null,
        },
        makeBaseMandate("t_acp_fast", wsDir),
      );

      acpPid = await waitForNumberFile(acpPidFile);
      await waitForNumberFile(promptSeenFile);

      const t0 = Date.now();
      const outcome = await runner.abort("t_acp_fast");
      const elapsed = Date.now() - t0;
      const res = await execPromise;

      expect(res.status).toBe("failed");
      expect(outcome).toEqual({ processExitUnconfirmed: false });
      expect(elapsed).toBeLessThan(1200);
      expect(isPidAlive(acpPid)).toBe(false);
    } finally {
      if (acpPid > 0) {
        try {
          process.kill(-acpPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("unkillable mock child process (never emits exit) causes ExternalCliRunner.abort and WorkerDispatcher.abort to return processExitUnconfirmed: true", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-acp-unkillable-mock-"));
    const { dbHandle, runner: builtinRunner, cfg } = setupBuiltinPi(tempDir);

    function createUnkillableMockChild(fakePid: number) {
      const procEmitter = new EventEmitter() as ChildProcess;
      const stdinPipe = new PassThrough();
      const stdoutPipe = new PassThrough();
      const stderrPipe = new PassThrough();
      const signalsReceived: string[] = [];

      Object.assign(procEmitter, {
        pid: fakePid,
        stdin: stdinPipe,
        stdout: stdoutPipe,
        stderr: stderrPipe,
        exitCode: null,
        signalCode: null,
        killed: false,
        kill: (sig?: NodeJS.Signals | number) => {
          signalsReceived.push(String(sig ?? "SIGTERM"));
          // Intentionally never emit "exit" and keep exitCode === null!
          return true;
        },
      });

      let promptEnteredResolve!: () => void;
      const promptEntered = new Promise<void>((r) => {
        promptEnteredResolve = r;
      });

      const agentStream = ndJsonStream(
        Writable.toWeb(stdoutPipe) as WritableStream<Uint8Array>,
        Readable.toWeb(stdinPipe) as ReadableStream<Uint8Array>,
      );
      const mockAgent = agent({ name: "unkillable-mock-acp" })
        .onRequest(AGENT_METHODS.initialize, async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession: false, mcpCapabilities: { http: false, sse: false } },
          agentInfo: { name: "unkillable-mock-acp", version: "1.0.0" },
        }))
        .onRequest(AGENT_METHODS.session_new, async () => ({
          sessionId: `sess-${fakePid}`,
          modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] },
          configOptions: [],
        }))
        .onNotification(AGENT_METHODS.session_cancel, async () => {
          // Ignore cancel notification
        })
        .onRequest(AGENT_METHODS.session_prompt, async () => {
          promptEnteredResolve();
          return new Promise(() => {
            // Never resolves on its own
          });
        });
      const agentConn = mockAgent.connect(agentStream);
      agentConn.closed.catch(() => undefined);

      return { child: procEmitter, signalsReceived, promptEntered };
    }

    try {
      const mocksByCall: Array<ReturnType<typeof createUnkillableMockChild>> = [];
      let nextPid = 910_001;

      async function waitForMockSpawned(index: number, timeoutMs = 8_000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (mocksByCall.length <= index && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(mocksByCall.length).toBeGreaterThan(index);
        await mocksByCall[index]!.promptEntered;
      }

      const externalRunner = new ExternalCliRunner({
        getHatoConfig: () => cfg,
        getMcpConfig: () => ({ mcpServers: {} }),
        proxyRouter: new ScopedProxyRouter([]),
        verifyBackendCapabilities: async () => ({ ok: true }),
        cancelGraceMs: 40,
        killGraceMs: 40,
        postKillWaitMs: 40,
        spawnProcess: ((_cmd: string, _args: string[], _opts: Parameters<typeof spawn>[2]) => {
          const created = createUnkillableMockChild(nextPid++);
          mocksByCall.push(created);
          return created.child;
        }) as unknown as typeof spawn,
      });

      // 1) Direct ExternalCliRunner.abort(ticketId)
      const ws1 = join(tempDir, "workspaces", "t_unkill_1");
      mkdirSync(ws1, { recursive: true });
      const exec1 = externalRunner.execute(
        {
          ticketId: "t_unkill_1",
          canonicalUserId: "owner",
          contextId: "ctx_u1",
          briefTitle: "Unkillable 1",
          backend: "codex-cli",
          externalSessionId: null,
        },
        makeBaseMandate("t_unkill_1", ws1),
      );

      await waitForMockSpawned(0);
      const abortOutcome1 = await externalRunner.abort("t_unkill_1");
      const res1 = await exec1;

      expect(res1.status).toBe("failed");
      expect(mocksByCall[0]!.signalsReceived).toContain("SIGTERM");
      expect(mocksByCall[0]!.signalsReceived).toContain("SIGKILL");
      expect(abortOutcome1.processExitUnconfirmed).toBe(true);
      expect(abortOutcome1.unconfirmedPids).toEqual([910_001]);

      // 2) WorkerDispatcher.abort(ticketId) and WorkerDispatcher.abortAll()
      const dispatcher = new WorkerDispatcher(builtinRunner, externalRunner);
      const ws2 = join(tempDir, "workspaces", "t_unkill_2");
      mkdirSync(ws2, { recursive: true });
      const exec2 = dispatcher.execute(
        {
          ticketId: "t_unkill_2",
          canonicalUserId: "owner",
          contextId: "ctx_u2",
          briefTitle: "Unkillable 2",
          backend: "codex-cli",
          externalSessionId: null,
        },
        makeBaseMandate("t_unkill_2", ws2),
      );

      await waitForMockSpawned(1);
      const dispatcherOutcome = await dispatcher.abort("t_unkill_2");
      const res2 = await exec2;

      expect(res2.status).toBe("failed");
      expect(mocksByCall[1]!.signalsReceived).toContain("SIGTERM");
      expect(mocksByCall[1]!.signalsReceived).toContain("SIGKILL");
      expect(dispatcherOutcome?.processExitUnconfirmed).toBe(true);
      expect(dispatcherOutcome?.unconfirmedPids).toEqual([910_002]);

      // 3) WorkerDispatcher.abortAll() also propagates processExitUnconfirmed: true
      const ws3 = join(tempDir, "workspaces", "t_unkill_3");
      mkdirSync(ws3, { recursive: true });
      const exec3 = dispatcher.execute(
        {
          ticketId: "t_unkill_3",
          canonicalUserId: "owner",
          contextId: "ctx_u3",
          briefTitle: "Unkillable 3",
          backend: "codex-cli",
          externalSessionId: null,
        },
        makeBaseMandate("t_unkill_3", ws3),
      );

      await waitForMockSpawned(2);
      const abortAllOutcome = await dispatcher.abortAll();
      await exec3;

      expect(abortAllOutcome?.processExitUnconfirmed).toBe(true);
      expect(abortAllOutcome?.unconfirmedPids).toEqual([910_003]);
    } finally {
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
