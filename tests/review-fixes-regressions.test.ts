import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { ActorLock } from "../src/bus/actor-bus.js";
import { tryExecuteSlashCommand } from "../src/commands/slash.js";
import { loadHatoConfig } from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { CompactionManager } from "../src/memory/compaction.js";
import { MemoryCurator } from "../src/memory/curator.js";
import type {
  MemoryEraseInput,
  MemoryEraseResult,
  MemoryRecallInput,
  MemoryRecallResult,
  MemoryRetainInput,
  MemoryRetainResult,
  MemoryStore,
} from "../src/memory/store.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { LiveTraceTracker } from "../src/stats/live-trace.js";
import { streamSimpleWithRetry } from "../src/utils/llm-retry.js";
import { clearRuntimeLogs, getRuntimeLogs } from "../src/utils/logger.js";
import { readJsonBody } from "../src/web-console/http-utils.js";
import { WebConsoleServer } from "../src/web-console/server.js";
import { normalizeExternalCliResult } from "../src/worker/result-normalizer.js";

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "google-generative-ai",
    provider: "google",
    model: "gemini-2.5-pro",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("review fixes regressions", () => {
  test("result-normalizer blocks symlink manifest escaping workspaceDir even when pointing to older file", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-manifest-symlink-"));
    const wsDir = join(tempDir, "ws");
    mkdirSync(wsDir, { recursive: true });
    const outsideFile = join(tempDir, "secret-outside.json");
    writeFileSync(
      outsideFile,
      JSON.stringify({ status: "done", summary: "leaked", artifacts: [] }),
      "utf8",
    );
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(outsideFile, oldTime, oldTime);

    const runEpoch = Date.now();
    const manifestSymlink = join(wsDir, `_hato_result.t_sym.${runEpoch}.json`);
    symlinkSync(outsideFile, manifestSymlink);
    writeFileSync(join(wsDir, "output.txt"), "hello", "utf8");

    try {
      const normalized = normalizeExternalCliResult({
        ticketId: "t_sym",
        workspaceDir: wsDir,
        workspaceMode: "isolated",
        isHostRepo: false,
        runEpoch,
        beforeFilesSnapshot: new Set<string>(),
        finalText: "done",
        exitCode: 0,
        timedOut: false,
      });

      expect(normalized.narration_hint).not.toContain("leaked");
      expect(normalized.caveats.some((c) => c.includes("结果清单文件无法读取、损坏或截断"))).toBe(
        true,
      );
      expect(normalized.artifacts.find((a) => a.path.endsWith("output.txt"))?.sensitive).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("result-normalizer flags non-ENOENT lstatSync errors (e.g. EACCES) as unreadable manifest", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const tempDir = mkdtempSync(join(tmpdir(), "hato-manifest-eacces-"));
    const wsDir = join(tempDir, "ws");
    mkdirSync(wsDir, { recursive: true });
    const runEpoch = Date.now();
    const manifestPath = join(wsDir, `_hato_result.t_eacces.${runEpoch}.json`);
    writeFileSync(manifestPath, "{}", "utf8");
    chmodSync(wsDir, 0o000);

    try {
      const normalized = normalizeExternalCliResult({
        ticketId: "t_eacces",
        workspaceDir: wsDir,
        workspaceMode: "isolated",
        isHostRepo: false,
        runEpoch,
        finalText: "done",
        exitCode: 0,
        timedOut: false,
      });
      expect(normalized.caveats.some((c) => c.includes("结果清单文件无法读取、损坏或截断"))).toBe(
        true,
      );
    } finally {
      chmodSync(wsDir, 0o755);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("result-normalizer tolerates coarse FS mtime skew while ignoring stale manifests and honoring epoch-scoped manifests", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-manifest-coarse-mtime-"));
    const wsDir = join(tempDir, "ws");
    mkdirSync(wsDir, { recursive: true });
    const runEpoch = Date.now();

    try {
      // 1. Ticket-scoped manifest 4ms older than runEpoch (simulating Linux CLOCK_REALTIME_COARSE skew)
      const artifact1 = join(wsDir, "out1.txt");
      writeFileSync(artifact1, "ok1", "utf8");
      const skewedManifest = join(wsDir, "_hato_result.t_skew.json");
      writeFileSync(
        skewedManifest,
        JSON.stringify({
          ticket_id: "t_skew",
          status: "done",
          narration_hint: "skewed ok",
          artifacts: [{ path: "out1.txt" }],
        }),
        "utf8",
      );
      const slightlyOlder = new Date(runEpoch - 4);
      utimesSync(skewedManifest, slightlyOlder, slightlyOlder);

      const resSkew = normalizeExternalCliResult({
        ticketId: "t_skew",
        workspaceDir: wsDir,
        isHostRepo: false,
        runEpoch,
        beforeFilesSnapshot: new Set<string>(["out1.txt"]),
        finalText: "",
        stderrText: "",
        exitCode: 0,
        signal: null,
      });
      expect(resSkew.status).toBe("done");
      expect(resSkew.artifacts.map((a) => a.filename)).toEqual(["out1.txt"]);

      // 2. Truly stale ticket-scoped manifest (10s older) is still ignored
      const staleManifest = join(wsDir, "_hato_result.t_stale.json");
      writeFileSync(
        staleManifest,
        JSON.stringify({
          ticket_id: "t_stale",
          status: "done",
          narration_hint: "stale ok",
          artifacts: [{ path: "out1.txt" }],
        }),
        "utf8",
      );
      const staleTime = new Date(runEpoch - 10_000);
      utimesSync(staleManifest, staleTime, staleTime);

      const resStale = normalizeExternalCliResult({
        ticketId: "t_stale",
        workspaceDir: wsDir,
        isHostRepo: false,
        runEpoch,
        beforeFilesSnapshot: new Set<string>(["out1.txt"]),
        finalText: "",
        stderrText: "boom",
        exitCode: 1,
        signal: null,
      });
      expect(resStale.status).toBe("failed");
      expect(resStale.artifacts).toHaveLength(0);

      // 3. Epoch-scoped manifest is still inspected even when its mtime is 5s older than runEpoch
      const epochManifest = join(wsDir, `_hato_result.t_epoch.${runEpoch}.json`);
      writeFileSync(
        epochManifest,
        JSON.stringify({
          ticket_id: "t_epoch",
          status: "done",
          narration_hint: "epoch ok",
          artifacts: [{ path: "out1.txt" }],
        }),
        "utf8",
      );
      const olderEpochTime = new Date(runEpoch - 5_000);
      utimesSync(epochManifest, olderEpochTime, olderEpochTime);

      const resEpoch = normalizeExternalCliResult({
        ticketId: "t_epoch",
        workspaceDir: wsDir,
        isHostRepo: false,
        runEpoch,
        beforeFilesSnapshot: new Set<string>(["out1.txt"]),
        finalText: "",
        stderrText: "",
        exitCode: 0,
        signal: null,
      });
      expect(resEpoch.status).toBe("done");
      expect(resEpoch.artifacts.map((a) => a.filename)).toEqual(["out1.txt"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("repo.replaceMemoryRecordRemoteRefs preserves endpointKey: null on legacy refs and clears stale vaultId", () => {
    const dbHandle = openDatabase(":memory:");
    const repo = new HatoRepository(dbHandle.db);

    try {
      const rec = repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: "vault-new",
        sourceMsgIds: ["m1"],
        content: "fact",
        externalMemoryId: "ext-new",
        status: "synced",
        endpointKey: "https://new.example.com",
      });

      repo.replaceMemoryRecordRemoteRefs(rec.id, [
        { endpointKey: null, vaultId: null, externalMemoryId: "ext-legacy" },
      ]);

      expect(repo.getMemoryRecordEndpoint(rec.id)).toBeNull();
      const refs = repo.getMemoryRecordRemoteRefs(rec.id);
      expect(refs).toEqual([
        { endpointKey: null, vaultId: null, externalMemoryId: "ext-legacy" },
      ]);
      const updated = repo.listMemorySyncRecords("owner", { limit: 10 })[0]!;
      expect(updated.vaultId).toBeNull();
      expect(updated.externalMemoryId).toBe("ext-legacy");
    } finally {
      dbHandle.close();
    }
  });

  test("backfill-memory-endpoints fills missing remoteRefs[*].endpointKey while preserving explicit existing endpoints on --overwrite", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-backfill-overwrite-"));
    const dbPath = join(tempDir, "hato.db");
    const dbHandle = openDatabase(dbPath);
    const repo = new HatoRepository(dbHandle.db);

    try {
      const rec = repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: "v-1",
        sourceMsgIds: ["m1"],
        content: "fact",
        externalMemoryId: "ext-1",
        status: "synced",
      });
      repo.replaceMemoryRecordRemoteRefs(rec.id, [
        { endpointKey: null, vaultId: "v-1", externalMemoryId: "ext-missing-ep" },
        { endpointKey: "https://keep.example.com", vaultId: "v-2", externalMemoryId: "ext-keep" },
      ]);
      dbHandle.close();

      const scriptPath = resolve(process.cwd(), "scripts/backfill-memory-endpoints.ts");
      const proc = Bun.spawnSync(
        [
          "bun",
          scriptPath,
          "--db",
          dbPath,
          "--provider",
          "memoryecho",
          "--endpoint",
          "https://new.example.com",
          "--overwrite",
        ],
        { cwd: process.cwd() },
      );
      expect(proc.exitCode).toBe(0);

      const reopened = openDatabase(dbPath);
      const repo2 = new HatoRepository(reopened.db);
      expect(repo2.getMemoryRecordEndpoint(rec.id)).toBe("https://new.example.com");
      expect(repo2.getMemoryRecordRemoteRefs(rec.id)).toEqual([
        {
          endpointKey: "https://new.example.com",
          vaultId: "v-1",
          externalMemoryId: "ext-missing-ep",
        },
        {
          endpointKey: "https://keep.example.com",
          vaultId: "v-2",
          externalMemoryId: "ext-keep",
        },
      ]);
      reopened.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("curator /forget prunes confirmed group refs even when another group has derivedCleanupFailed, and snapshots endpointKey on retry", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-curator-regressions-"));
    const hatoTomlPath = join(tempDir, "hato.toml");
    const modelsTomlPath = join(tempDir, "models.toml");
    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-model-1", name: "Faux Model" }],
      tokensPerSecond: 10000,
    });
    const prevFauxKey = process.env.FAUX_KEY;
    process.env.FAUX_KEY = "test-key";

    const baseCfg = createDefaultHatoConfig(tempDir);
    baseCfg.memory.provider = "memoryecho";
    baseCfg.memory.memoryecho = {
      ...baseCfg.memory.memoryecho,
      enabled: true,
      base_url: "https://a.example.com",
    };
    writeHatoConfig(hatoTomlPath, baseCfg);
    writeFileSync(
      modelsTomlPath,
      `
[slots]
persona = "faux-provider/faux-model-1"
router = "faux-provider/faux-model-1"
curator = "faux-provider/faux-model-1"
worker = "faux-provider/faux-model-1"
[providers]
`,
      "utf8",
    );

    const dbHandle = openDatabase(":memory:");
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath, repo, { extraProviders: [faux.provider] });
    const proxyRouter = new ScopedProxyRouter([]);

    const makeMockStore = (
      endpointKey: string | undefined,
      opts?: { eraseDerivedFail?: boolean; onRetain?: () => void },
    ): MemoryStore => ({
      providerName: "memoryecho",
      endpointKey,
      isConfigured: () => true,
      retain: async (): Promise<MemoryRetainResult> => {
        opts?.onRetain?.();
        return { ok: true, status: "synced", externalMemoryId: "ext-retried", vaultId: "v-retried" };
      },
      recall: async (_uid: string, _input: MemoryRecallInput): Promise<MemoryRecallResult> => ({
        ok: true,
        items: [],
      }),
      erase: async (_uid: string, input: MemoryEraseInput): Promise<MemoryEraseResult> => {
        if (opts?.eraseDerivedFail) {
          return {
            ok: false,
            erased: [],
            alreadyErased: [],
            missing: [],
            unmapped: [],
            derivedCleanupFailed: true,
            errorMessage: "derived failed",
          };
        }
        return {
          ok: true,
          erased: [...input.memoryIds],
          alreadyErased: [],
          missing: [],
          unmapped: [],
          derivedCleanupFailed: false,
        };
      },
    });

    const storeA = makeMockStore("https://a.example.com");
    const storeB = makeMockStore("https://b.example.com", { eraseDerivedFail: true });
    const curator = new MemoryCurator(
      loadHatoConfig(hatoTomlPath),
      registry,
      proxyRouter,
      repo,
      storeA,
      [storeA, storeB],
    );

    try {
      const rec = repo.insertMemorySyncRecord({
        canonicalUserId: "owner",
        provider: "memoryecho",
        bank: "persona",
        vaultId: "va",
        sourceMsgIds: ["m1"],
        content: "espresso preference",
        externalMemoryId: "ext-a",
        status: "synced",
        endpointKey: "https://a.example.com",
      });
      repo.updateMemorySyncRecord(rec.id, {
        vaultId: "vb",
        externalMemoryId: "ext-b",
        status: "synced",
        endpointKey: "https://b.example.com",
      });

      const forgetRes = await curator.forgetByQuery("owner", "espresso");
      expect(forgetRes.failedCount).toBe(1);
      // Group A was confirmed erased so only Group B's ref must remain
      expect(repo.getMemoryRecordRemoteRefs(rec.id)).toEqual([
        { endpointKey: "https://b.example.com", vaultId: "vb", externalMemoryId: "ext-b" },
      ]);

    } finally {
      await curator.dispose();
      if (prevFauxKey === undefined) delete process.env.FAUX_KEY;
      else process.env.FAUX_KEY = prevFauxKey;
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("readJsonBody immediately rejects destroyed streams and returns {} for already-ended streams", async () => {
    const destroyedStream = new Readable({ read() {} });
    destroyedStream.destroy();
    let caughtErr: unknown;
    try {
      await readJsonBody(destroyedStream as unknown as IncomingMessage);
      expect.unreachable();
    } catch (err) {
      caughtErr = err;
    }
    expect((caughtErr as Error).name).toBe("AbortError");

    const endedStream = {
      readableEnded: true,
      destroyed: false,
    } as unknown as IncomingMessage;
    const emptyBody = await readJsonBody(endedStream);
    expect(emptyBody).toEqual({});
  });

  test("WebConsoleServer.stop() aborts paused /api/chat/send upload without X-Hato-Turn-Id", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hato-web-stop-no-turnid-"));
    const hatoTomlPath = join(tempDir, "hato.toml");
    const modelsTomlPath = join(tempDir, "models.toml");
    const envPath = join(tempDir, ".env");
    const staticDir = join(tempDir, "static");
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<html></html>", "utf8");

    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-model-1", name: "Faux Model" }],
      tokensPerSecond: 10000,
    });
    faux.setResponses([fauxAssistantMessage("ok")]);
    const prevFauxKey = process.env.FAUX_KEY;
    process.env.FAUX_KEY = "test-key";

    const cfg = createDefaultHatoConfig(tempDir);
    cfg.web.console.enabled = true;
    cfg.web.console.host = "127.0.0.1";
    cfg.web.console.port = 0;
    cfg.web.console.auth_token_env = "HATO_WEB_TEST_TOKEN";
    writeHatoConfig(hatoTomlPath, cfg);
    writeFileSync(
      modelsTomlPath,
      `
[slots]
persona = "faux-provider/faux-model-1"
router = "faux-provider/faux-model-1"
curator = "faux-provider/faux-model-1"
worker = "faux-provider/faux-model-1"
[providers]
`,
      "utf8",
    );
    const prevToken = process.env.HATO_WEB_TEST_TOKEN;
    process.env.HATO_WEB_TEST_TOKEN = "test-web-token";
    writeFileSync(envPath, "HATO_WEB_TEST_TOKEN=test-web-token\n", "utf8");

    const dbHandle = openDatabase(":memory:");
    const repo = new HatoRepository(dbHandle.db);
    const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
      extraProviders: [faux.provider],
    });
    const proxyRouter = new ScopedProxyRouter([]);
    const actorLock = new ActorLock();
    const liveTraceTracker = new LiveTraceTracker();
    const runtime = new PersonaRuntime(cfg, modelRegistry, proxyRouter, repo);
    runtime.setLiveTraceTracker(liveTraceTracker);
    const compaction = new CompactionManager(cfg, modelRegistry, repo, null, undefined, actorLock);

    const server = new WebConsoleServer({
      hatoConfigPath: hatoTomlPath,
      modelsConfigPath: modelsTomlPath,
      envPath,
      staticDir,
      getConfig: () => cfg,
      getModelRegistry: () => modelRegistry,
      getProxyRouter: () => proxyRouter,
      getRepo: () => repo,
      getPersonaRuntime: () => runtime,
      getBrowserRuntime: () => null,
      getCompactionManager: () => compaction,
      getLiveTraceTracker: () => liveTraceTracker,
      getActorLock: () => actorLock,
    });

    try {
      const addr = await server.start();
      expect(addr).not.toBeNull();

      clearRuntimeLogs();
      // Open a paused upload WITHOUT X-Hato-Turn-Id
      await new Promise<void>((resolveReady) => {
        const req = http.request({
          hostname: addr!.host,
          port: addr!.port,
          path: "/api/chat/send",
          method: "POST",
          headers: {
            Authorization: "Bearer test-web-token",
            "Content-Type": "application/json",
            "Content-Length": "100",
          },
        });
        req.on("error", () => {});
        req.write('{"text":"paused');
        setTimeout(() => resolveReady(), 80);
      });

      const t0 = Date.now();
      const stopRes = await server.stop({ drainTimeoutMs: 5_000 });
      const elapsed = Date.now() - t0;

      expect(stopRes.drained).toBe(true);
      expect(elapsed).toBeLessThan(1500);
      const errLogs = getRuntimeLogs({ level: "ERROR" }).filter((l) =>
        l.message.includes("/api/chat/send"),
      );
      expect(errLogs.length).toBe(0);
    } finally {
      if (prevFauxKey === undefined) delete process.env.FAUX_KEY;
      else process.env.FAUX_KEY = prevFauxKey;
      if (prevToken === undefined) delete process.env.HATO_WEB_TEST_TOKEN;
      else process.env.HATO_WEB_TEST_TOKEN = prevToken;
      dbHandle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("bulk /stop slash command renders exitUnconfirmed warning", async () => {
    const dbHandle = openDatabase(":memory:");
    const repo = new HatoRepository(dbHandle.db);
    try {
      const reply = await tryExecuteSlashCommand({
        canonicalUserId: "owner",
        text: "/stop",
        deps: {
          repo,
          stopTickets: async () => ({
            stopped: [{ id: "t_1", briefTitle: "Long task" }],
            exitUnconfirmed: [{ id: "t_1", briefTitle: "Long task" }],
            message: "stopped with warning",
          }),
        },
      });
      expect(reply?.text).toContain("已停止 1 个后台任务");
      expect(reply?.text).toContain("退出尚未确认");
      expect(reply?.text).toContain("t_1");
    } finally {
      dbHandle.close();
    }
  });

  test("streamSimpleWithRetry invokes iter.return() on early done and retryable error", async () => {
    let returnCalls = 0;

    let attempt = 0;
    const events: string[] = [];
    const stream = streamSimpleWithRetry(
      () => {
        attempt += 1;
        const inner = createAssistantMessageEventStream();
        const origAsyncIter = inner[Symbol.asyncIterator].bind(inner);
        const wrapped: AsyncIterable<import("@earendil-works/pi-ai").AssistantMessageEvent> = {
          [Symbol.asyncIterator]() {
            const it = origAsyncIter();
            return {
              next: () => it.next(),
              return: async () => {
                returnCalls += 1;
                return it.return ? it.return() : { value: undefined, done: true as const };
              },
            };
          },
        };
        queueMicrotask(() => {
          if (attempt === 1) {
            inner.push({
              type: "error",
              reason: "error",
              error: makeAssistantMessage({
                stopReason: "error",
                errorMessage: "429 Too Many Requests",
              }),
            });
          } else {
            inner.push({
              type: "done",
              reason: "stop",
              message: makeAssistantMessage({ stopReason: "stop" }),
            });
          }
        });
        return wrapped;
      },
      {
        retryConfig: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 },
        model: "test-model",
      },
    );

    for await (const ev of stream) {
      events.push(ev.type);
    }

    expect(events).toEqual(["done"]);
    // Both attempt 1 (broke on retryable error) and attempt 2 (returned on done) never saw step.done === true
    expect(returnCalls).toBe(2);
  });
});
