import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { BrowserStatus, BrowserStreamEvent } from "../src/browser/controller.js";
import type { BrowserRuntime } from "../src/browser/runtime.js";
import { ActorLock, EventBus } from "../src/bus/actor-bus.js";
import { loadHatoConfig } from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { reloadSecretEnv } from "../src/config/secrets.js";
import { readEnvMap, updateModelSlotInFile, writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { TicketCoordinator } from "../src/dispatch/coordinator.js";
import type { NeutralRouter } from "../src/dispatch/router.js";
import type { WorkerExecutionDispatcher } from "../src/contracts/worker.js";
import { CompactionManager } from "../src/memory/compaction.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { fetchTelegramUserProfiles } from "../src/setup/probe.js";
import { LiveTraceTracker } from "../src/stats/live-trace.js";
import { WebConsoleServer } from "../src/web-console/server.js";

function closedBrowserStatus(): BrowserStatus {
  return {
    open: false, pendingTakeover: false, takeoverReason: null, displayMode: "closed",
    xvfbDisplay: null, proxyKey: null, url: null, title: null,
    viewport: { width: 1280, height: 800 }, tabs: [],
  };
}

function parseSseFrames(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n\n")
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith("data:"))
    .map((chunk) => JSON.parse(chunk.slice(5).trim()) as Record<string, unknown>);
}

function assertCleanChatSse(events: Array<Record<string, unknown>>): void {
  const errorEvents = events.filter((e) => e.type === "error");
  assert.equal(
    errorEvents.length,
    0,
    `expected no error SSE frames, got: ${JSON.stringify(errorEvents)}`,
  );
  const doneEvents = events.filter((e) => e.type === "done");
  assert.equal(
    doneEvents.length,
    1,
    `expected exactly 1 done SSE frame, got ${doneEvents.length}: ${JSON.stringify(events)}`,
  );
  assert.equal(
    events[events.length - 1]?.type,
    "done",
    `expected final SSE frame to be done, got: ${JSON.stringify(events[events.length - 1])}`,
  );
}

let consoleFixtureCount = 0;

async function startConsoleFixture(
  t: TestContext,
  options: {
    host?: string;
    missingToken?: boolean;
    anonymous?: boolean;
    personaAgy?: boolean;
    isolateDataDir?: boolean;
  } = {},
) {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
    tokensPerSecond: 10000,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-console-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });

  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>HATO_SPA_OK</body></html>", "utf8");

  const fixtureId = ++consoleFixtureCount;
  const tokenEnvName = `HATO_TEST_WEB_TOKEN_${fixtureId}`;
  const secretToken = "console-secret-987654";
  const tgTokenEnv = `HATO_TEST_TG_SECRET_${fixtureId}`;
  const rawTgToken = "123456:super-secret-tg-token-9999";
  const previousTavily = process.env.TAVILY_API_KEY;
  if (!options.missingToken) process.env[tokenEnvName] = secretToken;
  process.env[tgTokenEnv] = rawTgToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n${tgTokenEnv}=${rawTgToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  if (options.isolateDataDir) {
    cfg.paths.sqlite = join(tempDir, "data", "hato.sqlite");
  }
  cfg.gateway.telegram.bot_token_env = tgTokenEnv;
  if (options.personaAgy) {
    cfg.persona = {
      loop: "agy",
      agy: {
        command: "agy",
        model: "gemini-4-hydrogen-low",
        effort: "high",
      },
    };
  }
  cfg.web = {
    ...cfg.web,
    console: {
      enabled: true,
      host: options.host ?? "127.0.0.1",
      port: 0,
      auth_token_env: options.anonymous ? undefined : tokenEnvName,
    },
  };
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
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
  let currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  let modelRegistry = new ModelRegistry(modelsTomlPath, {
    extraProviders: [faux.provider],
  });
  let proxyRouter = new ScopedProxyRouter(currentConfig.network?.proxies ?? []);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const runtime = new PersonaRuntime(() => currentConfig, modelRegistry, proxyRouter, repo);
  runtime.setLiveTraceTracker(liveTraceTracker);
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );

  const recordedMouse: unknown[] = [];
  const recordedKeyboard: unknown[] = [];
  let browserOpen = false;
  let pendingTakeover = true;
  let browserUrl = "https://example.com";
  let viewportSize = { width: 1280, height: 800 };
  const streamListeners = new Set<(event: BrowserStreamEvent) => void>();

  const fakeBrowserStatus = (): BrowserStatus & { busy: boolean } => ({
    open: browserOpen,
    pendingTakeover,
    takeoverReason: pendingTakeover ? "需要登录验证码" : null,
    displayMode: browserOpen ? "xvfb" : "closed",
    xvfbDisplay: browserOpen ? ":99" : null,
    proxyKey: "http://127.0.0.1:7890",
    url: browserOpen ? browserUrl : null,
    title: browserOpen ? "Test Xvfb Browser" : null,
    viewport: { ...viewportSize },
    tabs: browserOpen ? [{ index: 0, title: "Test Xvfb Browser", url: browserUrl, active: true }] : [],
    busy: false,
  });

  const fakeBrowserRuntime = {
    isPendingTakeover: () => pendingTakeover,
    isBusy: () => false,
    getInteractiveStatus: async () => fakeBrowserStatus(),
    openBrowser: async () => {
      browserOpen = true;
      return fakeBrowserStatus();
    },
    closeBrowser: async () => {
      browserOpen = false;
      pendingTakeover = false;
      return fakeBrowserStatus();
    },
    navigateManual: async (url: string) => {
      browserOpen = true;
      browserUrl = url;
      return fakeBrowserStatus();
    },
    goBackManual: async () => fakeBrowserStatus(),
    goForwardManual: async () => fakeBrowserStatus(),
    reloadManual: async () => fakeBrowserStatus(),
    newTabManual: async (url?: string) => {
      browserOpen = true;
      if (url) browserUrl = url;
      return fakeBrowserStatus();
    },
    switchTabManual: async () => fakeBrowserStatus(),
    closeTabManual: async () => fakeBrowserStatus(),
    resumeTakeover: async () => {
      pendingTakeover = false;
      return fakeBrowserStatus();
    },
    beginManualControl: async () => fakeBrowserStatus(),
    endManualControl: async () => fakeBrowserStatus(),
    resizeViewportManual: async (width: number, height: number) => {
      viewportSize = { width, height };
      return fakeBrowserStatus();
    },
    dispatchMouse: async (input: unknown) => {
      recordedMouse.push(input);
    },
    dispatchKeyboard: async (input: unknown) => {
      recordedKeyboard.push(input);
    },
    captureScreenshot: async () => (browserOpen ? Buffer.from("fake-jpeg") : null),
    subscribeStream: (listener: (event: BrowserStreamEvent) => void) => {
      streamListeners.add(listener);
      listener({ type: "status", status: fakeBrowserStatus() });
      listener({ type: "frame", dataUrl: "data:image/jpeg;base64,QUJD", width: 1280, height: 800 });
      return () => {
        streamListeners.delete(listener);
      };
    },
  } as unknown as BrowserRuntime;

  const reloadAll = async () => {
    currentConfig = loadHatoConfig(hatoTomlPath);
    server.refreshStreamAuthorization();
    modelRegistry.reload();
    proxyRouter.reload(currentConfig.network?.proxies ?? []);
    runtime.onConfigReloaded();
    return {
      slots: modelRegistry.listSlots().map((s) => ({
        slot: s.slot,
        target: s.target,
        api: String(s.model.api),
        baseUrl: s.model.baseUrl,
      })),
      proxyCount: currentConfig.network?.proxies?.length ?? 0,
      changes: ["已测试触发热重载"],
    };
  };

  const server: WebConsoleServer = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => runtime,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getCompactionManager: () => compaction,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    getSlashDeps: () => ({
      repo,
      listModelSlots: () =>
        modelRegistry.listSlots().map((s) => ({
          slot: s.slot,
          target: s.target,
          api: String(s.model.api),
          baseUrl: s.model.baseUrl,
        })),
      listAvailableModels: () => modelRegistry.listTargets(),
      setModelSlot: (slot, target) => {
        const { resolved: updated } = updateModelSlotInFile(modelRegistry, slot, target);
        return {
          slot: updated.slot,
          target: updated.target,
          api: String(updated.model.api),
          baseUrl: updated.model.baseUrl,
        };
      },
      reloadAll: async () => reloadAll(),
      forceCompact: async (uid) => compaction.runIdleCommit(uid),
      resetContext: async (uid) => {
        runtime.resetSession();
        return repo.resetWorkingContext(uid);
      },
    }),
    reloadAll,
  });

  t.after(async () => {
    await server.stop();
    compaction.dispose();
    dbHandle.close();
    delete process.env[tokenEnvName];
    delete process.env[tgTokenEnv];
    if (previousTavily === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previousTavily;
    rmSync(tempDir, { recursive: true, force: true });
  });
  const addr = await server.start();
  assert.ok(addr && addr.port > 0);
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    authHeaders: { Authorization: `Bearer ${secretToken}` },
    tempDir,
    promptsDir, envPath, tgTokenEnv, rawTgToken, tokenEnvName,
    faux, repo, liveTraceTracker, recordedKeyboard, recordedMouse,
  };
}

test("WebConsoleServer serves the SPA and reports console health", async (t) => {
  const { baseUrl } = await startConsoleFixture(t);
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(await htmlRes.text(), /HATO_SPA_OK/);

  const healthRes = await fetch(`${baseUrl}/api/health`);
  const healthJson = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.authRequired, true);
  assert.equal(healthJson.pendingTakeover, true);
});

test("WebConsoleServer requires authentication and masks configured secrets", async (t) => {
  const { baseUrl, authHeaders, rawTgToken, tgTokenEnv } = await startConsoleFixture(t);
  const unauthRes = await fetch(`${baseUrl}/api/config`);
  assert.equal(unauthRes.status, 401);

  const cfgRes = await fetch(`${baseUrl}/api/config`, { headers: authHeaders });
  assert.equal(cfgRes.status, 200);
  const cfgRaw = await cfgRes.text();
  assert.equal(cfgRaw.includes(rawTgToken), false, "raw secret must never leak to frontend");
  const cfgJson = JSON.parse(cfgRaw) as {
    ok: boolean;
    promptText: string;
    secretStates: Array<{ key: string; configured: boolean; masked: string }>;
  };
  assert.equal(cfgJson.promptText, "你是 Hato 测试人设");
  const tgEntry = cfgJson.secretStates.find((s) => s.key === tgTokenEnv);
  assert.ok(tgEntry?.configured);
  assert.match(tgEntry.masked, /\*\*\*/);
});

test("WebConsoleServer saves and reloads ordered prompt blocks", async (t) => {
  const { baseUrl, authHeaders, promptsDir } = await startConsoleFixture(t);
  const savePromptRes = await fetch(`${baseUrl}/api/config/prompt`, {
    method: "PUT",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ promptText: "更新后的 Hato 人设" }),
  });
  const savePromptJson = (await savePromptRes.json()) as { ok: boolean; error?: string; changes?: string[] };
  assert.equal(savePromptJson.ok, true, savePromptJson.error ?? "savePrompt failed");
  assert.match(readFileSync(join(promptsDir, "soul.md"), "utf8"), /更新后的/);

  const addBlockRes = await fetch(`${baseUrl}/api/config/prompts/block`, {
    method: "PUT",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "01-rules",
      content: "CUSTOM_RULE_BLOCK",
      enabled: true,
    }),
  });
  const addBlockJson = (await addBlockRes.json()) as {
    ok: boolean;
    promptLayers: {
      blocks: Array<{ name: string; content: string }>;
      combinedText: string;
    };
  };
  assert.equal(addBlockJson.ok, true);
  assert.equal(addBlockJson.promptLayers.blocks.some((b) => b.name === "01-rules.md"), true);
  assert.match(addBlockJson.promptLayers.combinedText, /CUSTOM_RULE_BLOCK/);

  const orderRes = await fetch(`${baseUrl}/api/config/prompts/order`, {
    method: "PUT",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      order: ["soul", "block:01-rules.md", "system"],
      disabled: ["block:01-rules.md"],
    }),
  });
  const orderJson = (await orderRes.json()) as {
    ok: boolean;
    promptLayers: { order: string[]; disabled: string[]; combinedText: string };
  };
  assert.equal(orderJson.ok, true);
  assert.deepEqual(orderJson.promptLayers.order, ["soul", "block:01-rules.md", "system"]);
  assert.deepEqual(orderJson.promptLayers.disabled, ["block:01-rules.md"]);
  assert.equal(orderJson.promptLayers.combinedText.includes("CUSTOM_RULE_BLOCK"), false);
  assert.match(orderJson.promptLayers.combinedText, /更新后的 Hato 人设/);

  const delBlockRes = await fetch(`${baseUrl}/api/config/prompts/block?name=01-rules.md`, {
    method: "DELETE",
    headers: authHeaders,
  });
  const delBlockJson = (await delBlockRes.json()) as {
    ok: boolean;
    promptLayers: { blocks: Array<{ name: string }>; order: string[] };
  };
  assert.equal(delBlockJson.ok, true);
  assert.equal(delBlockJson.promptLayers.blocks.length, 0);
  assert.equal(delBlockJson.promptLayers.order.includes("block:01-rules.md"), false);
});

test("WebConsoleServer updates secrets in the configuration file", async (t) => {
  const { baseUrl, authHeaders, envPath } = await startConsoleFixture(t);
  const saveSecretRes = await fetch(`${baseUrl}/api/config/secrets`, {
    method: "PUT",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ updates: { TAVILY_API_KEY: "tvly-new-secret-8888" } }),
  });
  assert.equal(saveSecretRes.status, 200);
  assert.equal(readEnvMap(envPath).TAVILY_API_KEY, "tvly-new-secret-8888");
});

test("WebConsoleServer probes the configured model", async (t) => {
  const { baseUrl, authHeaders, faux } = await startConsoleFixture(t);
  faux.setResponses([() => fauxAssistantMessage("hello")]);
  const modelTestRes = await fetch(`${baseUrl}/api/config/models/test`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      providerSlug: "faux-provider",
      api: "hato-faux-api",
      baseUrl: "http://127.0.0.1:0/faux",
      model: {
        id: "faux-persona-1",
        name: "Faux Persona",
      },
    }),
  });
  assert.equal(modelTestRes.status, 200);
  const modelTestJson = (await modelTestRes.json()) as {
    ok: boolean;
    result: { ok: boolean; target: string; replyPreview?: string };
  };
  assert.equal(modelTestJson.ok, true);
  assert.equal(modelTestJson.result.ok, true);
  assert.equal(modelTestJson.result.target, "faux-provider/faux-persona-1");
  assert.equal(modelTestJson.result.replyPreview, "hello");
});

test("WebConsoleServer streams a chat turn and archives its messages and traces on /new", async (t) => {
  const { baseUrl, authHeaders, faux } = await startConsoleFixture(t);
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("calc", { expression: "6 * 7" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("算出来了\n[SPLIT]\n答案是 42"),
  ]);

  const chatRes = await fetch(`${baseUrl}/api/chat/send`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "6乘以7是多少" }),
  });
  assert.equal(chatRes.status, 200);
  const chatEvents = parseSseFrames(await chatRes.text());
  assertCleanChatSse(chatEvents);
  const assistantEvt = chatEvents.find((e) => e.type === "assistant_bubbles");
  assert.ok(assistantEvt);
  assert.deepEqual(assistantEvt.bubbles, ["算出来了", "答案是 42"]);

  const slashRes = await fetch(`${baseUrl}/api/chat/send`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "/trace" }),
  });
  assert.equal(slashRes.status, 200);
  const slashEvents = parseSseFrames(await slashRes.text());
  assertCleanChatSse(slashEvents);
  assert.equal(slashEvents.some((e) => e.type === "slash_reply"), true);

  const historyRes = await fetch(`${baseUrl}/api/chat/history`, { headers: authHeaders });
  assert.equal(historyRes.status, 200);
  const historyJson = (await historyRes.json()) as {
    ok: boolean;
    messages: Array<{ role: string; createdAt: number; content: string; bubbles?: string[] }>;
  };
  assert.equal(historyJson.ok, true);
  const lastAssistant = [...historyJson.messages].reverse().find((m) => m.role === "assistant");
  assert.ok(lastAssistant);
  assert.equal(typeof lastAssistant.createdAt, "number");
  assert.ok(lastAssistant.createdAt > 0);
  assert.deepEqual(lastAssistant.bubbles, ["算出来了", "答案是 42"]);

  const staticsRes = await fetch(`${baseUrl}/api/statics`, { headers: authHeaders });
  assert.equal(staticsRes.status, 200);
  const staticsJson = (await staticsRes.json()) as {
    ok: boolean;
    traces: Array<{ stepsJson?: string }>;
  };
  assert.equal(staticsJson.ok, true);
  assert.ok(staticsJson.traces[0]?.stepsJson);
  const parsedSteps = JSON.parse(staticsJson.traces[0]!.stepsJson!) as Array<{
    kind: string;
    text?: string;
    name?: string;
    args?: unknown;
    output?: string;
  }>;
  assert.ok(parsedSteps.some((s) => s.kind === "tool" && s.name === "calc" && JSON.stringify(s.args).includes("6 * 7") && (s.output ?? "").includes("42")));
  assert.ok(parsedSteps.some((s) => s.kind === "assistant" && (s.text ?? "").includes("答案是 42")));

  // 5b. /new clears both chat context and active-session trajectory/statics
  const newRes = await fetch(`${baseUrl}/api/chat/send`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "/new" }),
  });
  assert.equal(newRes.status, 200);
  const staticsAfterNew = (await (await fetch(`${baseUrl}/api/statics`, { headers: authHeaders })).json()) as {
    ok: boolean;
    summary: { turns: number };
    traces: unknown[];
  };
  assert.equal(staticsAfterNew.ok, true);
  assert.equal(staticsAfterNew.traces.length, 0);
  assert.equal(staticsAfterNew.summary.turns, 0);

  // 5c. Archived session appears in /api/sessions and supports read-only chat + statics lookup
  const sessionsRes = await fetch(`${baseUrl}/api/sessions`, { headers: authHeaders });
  assert.equal(sessionsRes.status, 200);
  const sessionsJson = (await sessionsRes.json()) as {
    ok: boolean;
    sessions: Array<{ id: string; title: string; messageCount: number; traceCount: number }>;
  };
  assert.equal(sessionsJson.ok, true);
  assert.equal(sessionsJson.sessions.length, 1);
  const archived = sessionsJson.sessions[0]!;
  assert.match(archived.title, /6乘以7是多少/);
  assert.equal(archived.messageCount, 2);
  assert.equal(archived.traceCount, 1);

  const archivedHistoryJson = (await (
    await fetch(`${baseUrl}/api/chat/history?sessionId=${encodeURIComponent(archived.id)}`, {
      headers: authHeaders,
    })
  ).json()) as { ok: boolean; readonly: boolean; messages: Array<{ content: string }> };
  assert.equal(archivedHistoryJson.ok, true);
  assert.equal(archivedHistoryJson.readonly, true);
  assert.equal(archivedHistoryJson.messages.length, 2);

  const archivedStaticsJson = (await (
    await fetch(`${baseUrl}/api/statics?sessionId=${encodeURIComponent(archived.id)}`, {
      headers: authHeaders,
    })
  ).json()) as { ok: boolean; summary: { turns: number }; traces: unknown[] };
  assert.equal(archivedStaticsJson.ok, true);
  assert.equal(archivedStaticsJson.summary.turns, 1);
  assert.equal(archivedStaticsJson.traces.length, 1);
});

test("WebConsoleServer controls the remote browser and streams its viewport", async (t) => {
  const { baseUrl, authHeaders, recordedKeyboard, recordedMouse } = await startConsoleFixture(t);
  const openRes = await fetch(`${baseUrl}/api/browser/action`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "open", url: "https://hato.test/login" }),
  });
  const openJson = (await openRes.json()) as { ok: boolean; status: BrowserStatus };
  assert.equal(openJson.ok, true);
  assert.equal(openJson.status.open, true);
  assert.equal(openJson.status.displayMode, "xvfb");
  assert.equal(openJson.status.xvfbDisplay, ":99");
  assert.equal(openJson.status.url, "https://hato.test/login");

  const mouseRes = await fetch(`${baseUrl}/api/browser/input`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "mouse", action: "click", x: 320, y: 240, button: "left" }),
  });
  assert.equal(mouseRes.status, 200);

  const kbRes = await fetch(`${baseUrl}/api/browser/input`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "keyboard", action: "insertText", text: "hello" }),
  });
  assert.equal(kbRes.status, 200);
  assert.equal(recordedMouse.length, 1);
  assert.equal(recordedKeyboard.length, 1);

  const shotRes = await fetch(`${baseUrl}/api/browser/screenshot`, { headers: authHeaders });
  assert.equal(shotRes.status, 200);
  assert.equal(shotRes.headers.get("content-type"), "image/jpeg");

  const streamCtrl = new AbortController();
  const streamRes = await fetch(`${baseUrl}/api/browser/stream`, {
    headers: authHeaders,
    signal: streamCtrl.signal,
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  let decoded = "";
  while (!(decoded.includes('"type":"status"') && decoded.includes('"type":"frame"'))) {
    const nextChunk = await reader.read();
    if (nextChunk.done) break;
    decoded += decoder.decode(nextChunk.value, { stream: true });
  }
  streamCtrl.abort();
  assert.match(decoded, /"type":"status"/);
  assert.match(decoded, /"type":"frame"/);

  const resizeRes = await fetch(`${baseUrl}/api/browser/action`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "resize", width: 1680, height: 960 }),
  });
  const resizeJson = (await resizeRes.json()) as { ok: boolean; status: BrowserStatus };
  assert.deepEqual(resizeJson.status.viewport, { width: 1680, height: 960 });

  const takeoverRes = await fetch(`${baseUrl}/api/browser/action`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "takeover" }),
  });
  assert.equal(takeoverRes.status, 200);

  const resumeRes = await fetch(`${baseUrl}/api/browser/action`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "resume_takeover" }),
  });
  const resumeJson = (await resumeRes.json()) as { ok: boolean; status: BrowserStatus };
  assert.equal(resumeJson.status.pendingTakeover, false);
});

test("WebConsoleServer reports the Worker CLI probes", async (t) => {
  const { baseUrl, authHeaders } = await startConsoleFixture(t);
  const cliProbeRes = await fetch(`${baseUrl}/api/worker/cli-probe`, {
    headers: authHeaders,
  });
  assert.equal(cliProbeRes.status, 200);
  const cliProbeJson = (await cliProbeRes.json()) as {
    ok: boolean;
    hatoOnlyScope: boolean;
    probes: Array<{ backend: string }>;
  };
  assert.equal(cliProbeJson.ok, true);
  assert.equal(cliProbeJson.hatoOnlyScope, true);
  assert.deepEqual(
    cliProbeJson.probes.map((p) => p.backend),
    ["codex-cli", "antigravity-cli", "opencode-v2", "external-pi", "claude-code"],
  );
});

test("WebConsoleServer lists tickets and hides internal execution logs from chat history", async (t) => {
  const { baseUrl, authHeaders, repo } = await startConsoleFixture(t);
  repo.createTicket({
    id: "t_web_1",
    canonicalUserId: "owner",
    status: "running",
    backend: "opencode-v2",
    briefTitle: "查天气 Python 脚本",
    originChannel: "web",
    progressNote: "正在编写脚本",
  });
  const ticketsRes = await fetch(`${baseUrl}/api/tickets`, { headers: authHeaders });
  assert.equal(ticketsRes.status, 200);
  const ticketsJson = (await ticketsRes.json()) as {
    ok: boolean;
    tickets: Array<{ id: string; status: string; backend: string; originChannel: string }>;
  };
  assert.equal(ticketsJson.ok, true);
  assert.equal(ticketsJson.tickets.length, 1);
  assert.equal(ticketsJson.tickets[0]?.id, "t_web_1");
  assert.equal(ticketsJson.tickets[0]?.originChannel, "web");

  repo.appendRawMessage({
    canonicalUserId: "owner",
    channel: "web",
    role: "executed_event",
    content: "[工单 t_web_1 · 查天气 Python 脚本] (done): 内部执行日志",
    createdAt: Date.now() + 100,
  });
  const historyAfterTicketRes = await fetch(`${baseUrl}/api/chat/history`, { headers: authHeaders });
  const historyAfterTicketJson = (await historyAfterTicketRes.json()) as {
    ok: boolean;
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(historyAfterTicketJson.ok, true);
  assert.equal(
    historyAfterTicketJson.messages.some((m) => m.content.includes("内部执行日志")),
    false,
  );
});

test("WebConsoleServer streams only the owner’s live traces and new trace records", async (t) => {
  const { baseUrl, authHeaders, repo, liveTraceTracker } = await startConsoleFixture(t);
  const traceEventsReceived: string[] = [];
  const repoSubEvents: string[] = [];
  const unsubRepo = repo.subscribeTurnTrace((info) => repoSubEvents.push(info.id));

  const traceStreamCtrl = new AbortController();
  const traceStreamRes = await fetch(`${baseUrl}/api/traces/stream`, {
    headers: authHeaders,
    signal: traceStreamCtrl.signal,
  });
  assert.equal(traceStreamRes.status, 200);
  const traceReader = traceStreamRes.body!.getReader();
  const traceDecoder = new TextDecoder();
  let traceDecoded = "";

  const firstTraceChunk = await traceReader.read();
  traceDecoded += traceDecoder.decode(firstTraceChunk.value, { stream: true });
  assert.match(traceDecoded, /"type":"snapshot"/);

  liveTraceTracker.start({
    id: "live_test_1",
    canonicalUserId: "owner",
    slot: "worker",
    provider: "faux",
    modelId: "w1",
    api: "hato-faux",
    userPreview: "实时运行测试",
    startedAt: Date.now(),
    progressNote: "正在执行工具",
  });
  liveTraceTracker.start({
    id: "live_other_user",
    canonicalUserId: "someone_else",
    slot: "worker",
    provider: "faux",
    modelId: "w1",
    api: "hato-faux",
    userPreview: "不应泄漏给当前用户",
    startedAt: Date.now(),
  });
  liveTraceTracker.finish("live_test_1");
  liveTraceTracker.finish("live_other_user");

  const insertedTraceId = repo.insertTurnTrace({
    canonicalUserId: "owner",
    slot: "worker",
    provider: "builtin-pi",
    modelId: "w1",
    api: "hato-faux",
    inputTokens: 12,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    userPreview: "完成测试",
    recalledIds: [],
    timeCardText: "ok",
    toolCalls: ["run_command"],
    steps: [],
    latencyMs: 42,
  });

  while (
    !(
      traceDecoded.includes('"type":"active_update"') &&
      traceDecoded.includes('"type":"trace_inserted"')
    )
  ) {
    const next = await traceReader.read();
    if (next.done) break;
    traceDecoded += traceDecoder.decode(next.value, { stream: true });
  }
  traceStreamCtrl.abort();
  unsubRepo();

  for (const frame of parseSseFrames(traceDecoded)) {
    traceEventsReceived.push(String(frame.type));
  }
  assert.ok(traceEventsReceived.includes("snapshot"));
  assert.ok(traceEventsReceived.includes("active_update"));
  assert.ok(traceEventsReceived.includes("trace_inserted"));
  assert.equal(traceDecoded.includes("不应泄漏给当前用户"), false);
  assert.ok(traceDecoded.includes(insertedTraceId));
  assert.deepEqual(repoSubEvents, [insertedTraceId]);
});

test("anonymous console access is available only on a loopback listener", async (t) => {
  await assert.rejects(startConsoleFixture(t, { host: "0.0.0.0", anonymous: true }), /authentication/);
  const { baseUrl } = await startConsoleFixture(t, { anonymous: true });
  assert.equal((await fetch(`${baseUrl}/api/config`)).status, 200);
});

test("configured console authentication fails closed when its token is missing at startup or removed on reload", async (t) => {
  await assert.rejects(startConsoleFixture(t, { host: "0.0.0.0", missingToken: true }), /authentication/);
  const { baseUrl, authHeaders, tokenEnvName, envPath } = await startConsoleFixture(t);
  delete process.env[tokenEnvName];
  reloadSecretEnv(envPath);
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: authHeaders })).status, 200);
  writeFileSync(envPath, "");
  reloadSecretEnv(envPath);
  const denied = await fetch(`${baseUrl}/api/config`, { headers: authHeaders });
  assert.equal(denied.status, 401);
  const health = await (await fetch(`${baseUrl}/api/health`)).json() as { authRequired: boolean };
  assert.equal(health.authRequired, true);
});

test("rotating the console token closes established SSE subscriptions and allows reconnection with the new token", async (t) => {
  const { baseUrl, authHeaders, tokenEnvName, repo, liveTraceTracker } = await startConsoleFixture(t);
  repo.createTicket({ id: "t_rotate", status: "running", canonicalUserId: "owner", originChannel: "web", briefTitle: "rotation", backend: "builtin-pi" });
  const signal = AbortSignal.timeout(4_000);
  const paths = ["chat/events", "traces/stream", "logs/stream", "browser/stream", "tickets/stream?ticketId=t_rotate"];
  const responses = await Promise.all(paths.map((path) => fetch(`${baseUrl}/api/${path}`, { headers: authHeaders, signal })));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  }

  const reloaded = await fetch(`${baseUrl}/api/config/reload`, { method: "POST", headers: authHeaders });
  assert.equal(reloaded.status, 200);
  const publish = (id: string) => liveTraceTracker.start({
    id, canonicalUserId: "owner", slot: "worker", provider: "faux", modelId: "w1",
    api: "faux", userPreview: id, startedAt: Date.now(), progressNote: id,
  });
  publish("before_rotation");
  const newToken = "new-test-session-token";
  const rotated = await fetch(`${baseUrl}/api/config/secrets`, {
    method: "PUT", headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ updates: { [tokenEnvName]: newToken } }),
  });
  assert.equal(rotated.status, 200);
  publish("after_rotation");
  const bodies = await Promise.all(responses.map((response) => response.text()));
  assert.match(bodies[1]!, /before_rotation/);
  assert.doesNotMatch(bodies[1]!, /after_rotation/);
  assert.equal((await fetch(`${baseUrl}/api/traces/stream`, { headers: authHeaders, signal })).status, 401);
  const fresh = await fetch(`${baseUrl}/api/traces/stream`, { headers: { Authorization: `Bearer ${newToken}` }, signal });
  assert.equal(fresh.status, 200);
  const reader = fresh.body!.getReader();
  try {
    let received = "";
    while (!received.includes("after_rotation")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += new TextDecoder().decode(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
});

test("token revocation ends an in-flight chat stream and cancels its model turn", async (t) => {
  const { baseUrl, authHeaders, tokenEnvName, faux } = await startConsoleFixture(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let modelSignal: AbortSignal | undefined;
  faux.setResponses([async (_ctx, options) => {
    modelSignal = options?.signal;
    modelSignal?.addEventListener("abort", () => release.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return fauxAssistantMessage("post_revocation_message");
  }]);
  const deadline = AbortSignal.timeout(4_000);
  const chat = fetch(`${baseUrl}/api/chat/send`, {
    method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hello" }), signal: deadline,
  }).then((res) => res.text());
  try {
    await started.promise;
    const cleared = await fetch(`${baseUrl}/api/config/secrets`, {
      method: "PUT", headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ updates: { [tokenEnvName]: null } }), signal: deadline,
    });
    assert.equal(cleared.status, 200);
    const frames = await chat;
    assert.equal(modelSignal?.aborted, true);
    assert.doesNotMatch(frames, /post_revocation_message/);
  } finally {
    release.resolve();
  }
});

test("fetchTelegramUserProfiles fetches displayName, username, and avatarDataUrl via Bot API", async () => {
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const mockTg = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/botMOCK_TOKEN/getChat?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            id: 123456789,
            first_name: "Alice",
            last_name: "Hato",
            username: "alice_hato",
            photo: { small_file_id: "file_small_1" },
          },
        }),
      );
      return;
    }
    if (url.startsWith("/botMOCK_TOKEN/getFile?file_id=file_small_1")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { file_path: "photos/avatar.png" } }));
      return;
    }
    if (url === "/file/botMOCK_TOKEN/photos/avatar.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(tinyPng);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, description: "Not found" }));
  });

  await new Promise<void>((resolveListen) => mockTg.listen(0, "127.0.0.1", () => resolveListen()));
  const addr = mockTg.address() as { port: number };
  const proxyRouter = new ScopedProxyRouter([]);

  try {
    const profiles = await fetchTelegramUserProfiles({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      botToken: "MOCK_TOKEN",
      userIds: ["123456789", "123456789"],
      proxyRouter,
    });
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.ok, true);
    assert.equal(profiles[0]?.displayName, "Alice Hato");
    assert.equal(profiles[0]?.username, "alice_hato");
    assert.equal(profiles[0]?.avatarDataUrl, `data:image/png;base64,${tinyPng.toString("base64")}`);

    const noToken = await fetchTelegramUserProfiles({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      botToken: "",
      userIds: ["123456789"],
      proxyRouter,
    });
    assert.equal(noToken[0]?.ok, false);
    assert.match(noToken[0]?.error ?? "", /Bot Token/);
  } finally {
    await new Promise<void>((resolveClose) => mockTg.close(() => resolveClose()));
  }
});

test("WebConsoleServer manages slot thinking levels via GET /api/chat/history, PUT /api/config/thinking, GET /api/config, and PUT /api/config/models", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-thinking-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_THINK_TOKEN";
  const secretToken = "think-secret-1234";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      auth_token_env: tokenEnvName,
    },
  };
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `
[slots]
persona = "relay/m1"
router = "relay/m1"
curator = "relay/m1"
worker = "relay/m1"
hindsight_llm = "relay/m1"

[providers.relay]
api = "openai-completions"
base_url = "https://relay.example.com/v1"

[[providers.relay.models]]
id = "m1"
name = "Relay Reasoning"
reasoning = true
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  let currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter(currentConfig.network?.proxies ?? []);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const runtime = new PersonaRuntime(() => currentConfig, modelRegistry, proxyRouter, repo);
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  const reloadAll = async () => {
    currentConfig = loadHatoConfig(hatoTomlPath);
    modelRegistry.reload();
    proxyRouter.reload(currentConfig.network?.proxies ?? []);
    runtime.onConfigReloaded();
    return {
      slots: modelRegistry.listSlots().map((s) => ({
        slot: s.slot,
        target: s.target,
        api: String(s.model.api),
        baseUrl: s.model.baseUrl,
      })),
      proxyCount: currentConfig.network?.proxies?.length ?? 0,
      changes: [],
    };
  };

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => runtime,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getCompactionManager: () => compaction,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    getSlashDeps: () => ({
      repo,
      listModelSlots: () => [],
      listAvailableModels: () => modelRegistry.listTargets(),
      setModelSlot: () => ({ slot: "persona", target: "relay/m1", api: "openai-completions", baseUrl: "" }),
      reloadAll: async () => reloadAll(),
      forceCompact: async (uid) => compaction.runIdleCommit(uid),
      resetContext: async (uid) => repo.resetWorkingContext(uid),
    }),
    reloadAll,
  });

  try {
    const addr = await server.start();
    assert.ok(addr);
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const authHeaders = {
      Authorization: `Bearer ${secretToken}`,
      "Content-Type": "application/json",
    };

    const histRes = await fetch(`${baseUrl}/api/chat/history`, { headers: authHeaders });
    assert.equal(histRes.status, 200);
    const histBody = (await histRes.json()) as {
      slots: Array<{ slot: string; thinkingLevel?: string; reasoning?: boolean }>;
    };
    const personaSlot = histBody.slots.find((s) => s.slot === "persona");
    assert.equal(personaSlot?.reasoning, true);
    assert.equal(personaSlot?.thinkingLevel, "medium");

    // PUT /api/config/thinking updates slot thinking override
    const setRes = await fetch(`${baseUrl}/api/config/thinking`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ slot: "persona", level: "high" }),
    });
    assert.equal(setRes.status, 200);
    const setBody = (await setRes.json()) as {
      ok: boolean;
      effective: string;
      slots: Array<{ slot: string; thinkingLevel?: string }>;
    };
    assert.equal(setBody.effective, "high");
    assert.equal(setBody.slots.find((s) => s.slot === "persona")?.thinkingLevel, "high");

    // Invalid slot or level rejected with 400
    const badRes = await fetch(`${baseUrl}/api/config/thinking`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ slot: "persona", level: "bogus" }),
    });
    assert.equal(badRes.status, 400);

    // GET /api/config exposes effective slot_thinking
    const cfgRes = await fetch(`${baseUrl}/api/config`, { headers: authHeaders });
    assert.equal(cfgRes.status, 200);
    const cfgBody = (await cfgRes.json()) as {
      modelsConfig: {
        slots: Record<string, string>;
        slot_thinking?: Record<string, string>;
        providers: Record<string, unknown>;
      };
    };
    assert.equal(cfgBody.modelsConfig.slot_thinking?.persona, "high");

    // PUT /api/config/models persists [slot_thinking] and clears runtime overrides
    const putModelsRes = await fetch(`${baseUrl}/api/config/models`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        config: {
          ...cfgBody.modelsConfig,
          slot_thinking: { persona: "low" },
        },
      }),
    });
    assert.equal(putModelsRes.status, 200);
    assert.equal(modelRegistry.resolveSlotThinkingLevel("persona"), "low");

    const cfgAfterRes = await fetch(`${baseUrl}/api/config`, { headers: authHeaders });
    const cfgAfterBody = (await cfgAfterRes.json()) as {
      modelsConfig: { slot_thinking?: Record<string, string> };
    };
    assert.equal(cfgAfterBody.modelsConfig.slot_thinking?.persona, "low");

    // Reject forbidden secret env names (LD_PRELOAD / NODE_OPTIONS) with 400
    const forbiddenRes = await fetch(`${baseUrl}/api/config/secrets`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ updates: { LD_PRELOAD: "/tmp/evil.so", NODE_OPTIONS: "--require /tmp/evil.js" } }),
    });
    assert.equal(forbiddenRes.status, 400);

    // Delete an existing secret via null
    const setTavilyRes = await fetch(`${baseUrl}/api/config/secrets`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ updates: { TAVILY_API_KEY: "tvly-secret-123456" } }),
    });
    assert.equal(setTavilyRes.status, 200);
    assert.equal(process.env.TAVILY_API_KEY, "tvly-secret-123456");

    const delTavilyRes = await fetch(`${baseUrl}/api/config/secrets`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ updates: { TAVILY_API_KEY: null } }),
    });
    assert.equal(delTavilyRes.status, 200);
    const delTavilyBody = (await delTavilyRes.json()) as { deletedKeys: string[] };
    assert.ok(delTavilyBody.deletedKeys.includes("TAVILY_API_KEY"));
    assert.equal(process.env.TAVILY_API_KEY, undefined);

    // GET /api/health returns 403 on spoofed Host header (DNS rebinding defense)
    const parsed = new URL(baseUrl);
    const spoofedHealthStatus = await new Promise<number>((resolveStatus, reject) => {
      const http = require("node:http") as typeof import("node:http");
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: "/api/health",
          method: "GET",
          headers: { Host: "evil.attacker.com" },
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(spoofedHealthStatus, 403);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("assertCleanChatSse rejects streams where assistant_bubbles succeeded but server finalization emitted error without done", async () => {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
    tokensPerSecond: 10000,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-console-neg-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_TOKEN_NEG";
  const secretToken = "console-secret-neg-123";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: { enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName },
  };
  writeHatoConfig(hatoTomlPath, cfg);
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const runtime = new PersonaRuntime(currentConfig, modelRegistry, proxyRouter, repo);
  const brokenCompaction = {
    markTurnStarted: () => {},
    checkHighWatermark: async () => false,
    recordInteraction: () => {
      throw new Error("simulated finalization failure");
    },
  } as unknown as CompactionManager;
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => runtime,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getCompactionManager: () => brokenCompaction,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    getSlashDeps: () => ({
      repo,
      listModelSlots: () => [],
      listAvailableModels: () => [],
      setModelSlot: () => ({ slot: "persona", target: "faux-provider/faux-persona-1", api: "hato-faux-api", baseUrl: "" }),
      reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
      forceCompact: async () => false,
      resetContext: async (uid) => repo.resetWorkingContext(uid),
    }),
    reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
  });

  const addr = await server.start();
  assert.ok(addr);
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${secretToken}` };

  try {
    faux.setResponses([() => fauxAssistantMessage("气泡已经发出")]);
    const res = await fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    assert.equal(res.status, 200);
    const events = parseSseFrames(await res.text());
    assert.equal(events.some((e) => e.type === "assistant_bubbles"), true);
    assert.equal(events.some((e) => e.type === "error"), true);
    assert.equal(events.some((e) => e.type === "done"), false);
    assert.throws(() => assertCleanChatSse(events));
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer per-turn stop cancels queued/running turns without affecting other tabs, Telegram turns, or completed turns", async () => {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
    tokensPerSecond: 20,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-console-stop-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_TOKEN_STOP";
  const secretToken = "console-secret-stop-456";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: { enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName },
  };
  writeHatoConfig(hatoTomlPath, cfg);
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const uid = currentConfig.owner.canonical_user_id;
  const repo = new HatoRepository(dbHandle.db);
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const runtime = new PersonaRuntime(currentConfig, modelRegistry, proxyRouter, repo);
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  let stopTicketCalls = 0;
  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => runtime,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getCompactionManager: () => compaction,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    stopTicket: async () => {
      stopTicketCalls += 1;
      return { message: "stopped" };
    },
    getSlashDeps: () => ({
      repo,
      listModelSlots: () => [],
      listAvailableModels: () => [],
      setModelSlot: () => ({ slot: "persona", target: "faux-provider/faux-persona-1", api: "hato-faux-api", baseUrl: "" }),
      reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
      forceCompact: async () => false,
      resetContext: async (uid) => repo.resetWorkingContext(uid),
    }),
    reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
  });

  const addr = await server.start();
  assert.ok(addr);
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${secretToken}` };

  try {
    // 0. Auth and validation checks on /api/chat/stop
    const unauthStop = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "t1" }),
    });
    assert.equal(unauthStop.status, 401);

    const badStop = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(badStop.status, 400);

    // 1. Stopping while queued behind another turn on actorLock => skipped before Persona runs
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const lockReady = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    const blockerPromise = actorLock.run(uid, async () => {
      lockAcquired();
      await lockHeld;
    });
    await lockReady;

    // Set a response that would fail the test if Persona were ever called for the queued-cancelled turn
    let personaCalledForQueued = false;
    faux.setResponses([
      () => {
        personaCalledForQueued = true;
        return fauxAssistantMessage("不应该执行");
      },
    ]);

    const queuedReq = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "queued turn", turnId: "turn-queued-1" }),
    });
    // Give the server a tick to register turn-queued-1 before actorLock
    await new Promise((r) => setTimeout(r, 30));

    const stopQueuedRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "turn-queued-1" }),
    });
    assert.equal(stopQueuedRes.status, 200);
    const stopQueuedJson = (await stopQueuedRes.json()) as { ok: boolean; stopped: boolean; status: string };
    assert.equal(stopQueuedJson.ok, true);
    assert.equal(stopQueuedJson.stopped, true);
    assert.equal(stopQueuedJson.status, "cancelled");

    releaseLock();
    await blockerPromise;
    const queuedRes = await queuedReq;
    assert.equal(queuedRes.status, 200);
    const queuedEvents = parseSseFrames(await queuedRes.text());
    assertCleanChatSse(queuedEvents);
    assert.equal(queuedEvents.some((e) => e.type === "aborted" && e.turnId === "turn-queued-1"), true);
    assert.equal(queuedEvents.some((e) => e.type === "assistant_bubbles"), false);
    assert.equal(personaCalledForQueued, false);

    // 2. Stopping while generating => aborts the running Persona turn cleanly
    const longText = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    faux.setResponses([() => fauxAssistantMessage(longText)]);

    const runningReq = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "long running turn", turnId: "turn-running-1" }),
    });
    // Wait until Persona is actively streaming (~100ms at 20 tok/s for 40 words = 2s total)
    await new Promise((r) => setTimeout(r, 120));

    const stopRunningRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "turn-running-1" }),
    });
    assert.equal(stopRunningRes.status, 200);
    const stopRunningJson = (await stopRunningRes.json()) as { ok: boolean; stopped: boolean; status: string };
    assert.equal(stopRunningJson.ok, true);
    assert.equal(stopRunningJson.stopped, true);

    const runningRes = await runningReq;
    assert.equal(runningRes.status, 200);
    const runningEvents = parseSseFrames(await runningRes.text());
    assertCleanChatSse(runningEvents);
    assert.equal(runningEvents.some((e) => e.type === "aborted" && e.turnId === "turn-running-1"), true);
    assert.equal(runningEvents.some((e) => e.type === "assistant_bubbles"), false);

    // 3. Two tabs + completed turn + Telegram isolation:
    // Complete Tab A's turn first
    faux.setResponses([() => fauxAssistantMessage("Tab A 完成")]);
    const tabARes = await fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "tab a", turnId: "turn-tab-a" }),
    });
    assertCleanChatSse(parseSseFrames(await tabARes.text()));

    // Start Tab B's slower turn
    const tabBText = Array.from({ length: 15 }, (_, i) => `tabB${i}`).join(" ");
    faux.setResponses([() => fauxAssistantMessage(tabBText)]);
    const tabBReq = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "tab b", turnId: "turn-tab-b" }),
    });
    await new Promise((r) => setTimeout(r, 80));

    // Tab A sends a late stop for its already-completed turn while Tab B is running
    const lateStopRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "turn-tab-a" }),
    });
    assert.equal(lateStopRes.status, 200);
    const lateStopJson = (await lateStopRes.json()) as { ok: boolean; stopped: boolean; status: string };
    assert.equal(lateStopJson.ok, true);
    assert.equal(lateStopJson.stopped, false);
    assert.equal(lateStopJson.status, "already_completed");

    // Tab B MUST complete normally!
    const tabBRes = await tabBReq;
    const tabBEvents = parseSseFrames(await tabBRes.text());
    assertCleanChatSse(tabBEvents);
    assert.equal(tabBEvents.some((e) => e.type === "aborted"), false);
    const tabBBubbles = tabBEvents.find((e) => e.type === "assistant_bubbles");
    assert.ok(tabBBubbles);
    assert.deepEqual(tabBBubbles.bubbles, [tabBText]);

    // Telegram turn running on actorLock is also NOT affected by a stale Web stop
    const tgText = Array.from({ length: 12 }, (_, i) => `tg${i}`).join(" ");
    faux.setResponses([() => fauxAssistantMessage(tgText)]);
    const tgTurnPromise = actorLock.run(uid, () =>
      runtime.handleUserBatch({
        canonicalUserId: uid,
        originChannel: "tg",
        originPlatformUserId: "tg_123",
        platformMsgIds: ["tg_m1"],
        latestPlatformMsgId: "tg_m1",
        combinedText: "hello from tg",
        attachments: [],
        firstTimestampMs: Date.now(),
        lastTimestampMs: Date.now(),
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    const staleStopDuringTg = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "turn-tab-b" }),
    });
    assert.equal(staleStopDuringTg.status, 200);
    const tgOut = await tgTurnPromise;
    assert.equal(tgOut.abortedByStop ?? false, false);
    assert.deepEqual(tgOut.bubbles, [tgText]);

    // Background tickets were never touched
    assert.equal(stopTicketCalls, 0);

    // Subsequent normal Web turn succeeds cleanly
    faux.setResponses([() => fauxAssistantMessage("一切正常")]);
    const nextRes = await fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "after stop", turnId: "turn-next-1" }),
    });
    const nextEvents = parseSseFrames(await nextRes.text());
    assertCleanChatSse(nextEvents);
    const nextBubbles = nextEvents.find((e) => e.type === "assistant_bubbles");
    assert.deepEqual(nextBubbles?.bubbles, ["一切正常"]);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer stop during needs_input ticket classification aborts cleanly without claiming or resuming ticket", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-stop-p1-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_TOKEN_P1";
  const secretToken = "console-secret-p1";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: { enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName },
  };
  writeHatoConfig(hatoTomlPath, cfg);
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const uid = currentConfig.owner.canonical_user_id;
  const repo = new HatoRepository(dbHandle.db);
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  let workerStartCount = 0;
  let personaCallCount = 0;
  let resolveClassifierEntered!: () => void;
  const classifierEntered = new Promise<void>((r) => {
    resolveClassifierEntered = r;
  });
  let resolveClassifierDecision!: (decision: {
    route: "reply_ticket";
    ticket_id: string;
    objective_reply: string;
  }) => void;
  const classifierGate = new Promise<{
    route: "reply_ticket";
    ticket_id: string;
    objective_reply: string;
  }>((r) => {
    resolveClassifierDecision = r;
  });

  const dispatcher: WorkerExecutionDispatcher = {
    execute: async () => {
      workerStartCount += 1;
      return {
        ticket_id: "t_web_stop_p1",
        status: "done",
        narration_hint: "done",
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
      };
    },
    resume: async () => {
      workerStartCount += 1;
      return {
        ticket_id: "t_web_stop_p1",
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
    routeDelegation: async () => ({
      decision: "needs_input",
      brief_title: "测试工单",
      question: "请确认路径",
    }),
    classifyNeedsInputReply: async () => {
      resolveClassifierEntered();
      return classifierGate;
    },
  } as unknown as NeutralRouter;

  const coordinator = new TicketCoordinator({
    getHatoConfig: () => currentConfig,
    repo,
    router,
    dispatcher,
    bus: new EventBus(),
  });

  repo.createTicket({
    id: "t_web_stop_p1",
    canonicalUserId: uid,
    status: "needs_input",
    backend: "builtin-pi",
    briefTitle: "等待回复工单",
    originChannel: "web",
    mandateJson: JSON.stringify({
      workspace_mode: "isolated",
      workspace_dir: tempDir,
      is_host_repo: false,
      network: "egress",
      timeout_ms: 60000,
      skills: [],
      allowed_mcp_servers: [],
      confirm_before: [],
    }),
  });

  repo.updateTicket("t_web_stop_p1", { resultJson: JSON.stringify({ question: "请提供参数" }) });

  const fakeRuntime = {
    refreshTranscriptFromDb: () => {},
    handleUserBatch: async () => {
      personaCallCount += 1;
      return {
        bubbles: ["不应该到达这里"],
        latencyMs: 1,
        ttftMs: 1,
        cacheHitRate: 0,
        tps: 0,
        toolCalls: [],
      };
    },
  } as unknown as PersonaRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => fakeRuntime,
    getCompactionManager: () => compaction,
    getActorLock: () => actorLock,
    getTicketCoordinator: () => coordinator,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getLiveTraceTracker: () => liveTraceTracker,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0 }),
  });

  try {
    const addr = await server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${secretToken}` };

    const sendPromise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "这是补充参数", turnId: "turn-p1-classify" }),
    });

    await classifierEntered;

    const stopRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "turn-p1-classify" }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = (await stopRes.json()) as { ok: boolean; stopped: boolean; status: string };
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.status, "cancelled");

    resolveClassifierDecision({
      route: "reply_ticket",
      ticket_id: "t_web_stop_p1",
      objective_reply: "这是补充参数",
    });

    const sendRes = await sendPromise;
    assert.equal(sendRes.status, 200);
    const events = parseSseFrames(await sendRes.text());
    assertCleanChatSse(events);
    assert.equal(
      events.some((e) => e.type === "aborted" && e.turnId === "turn-p1-classify"),
      true,
    );
    assert.equal(
      events.some((e) => e.type === "assistant_bubbles"),
      false,
    );
    assert.equal(repo.getTicket("t_web_stop_p1")?.status, "needs_input");
    assert.equal(workerStartCount, 0);
    assert.equal(personaCallCount, 0);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer early stop during slow streaming upload cancels before body finishes and never invokes Persona", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-stop-upload-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_TOKEN_UPLOAD";
  const secretToken = "console-secret-upload";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: { enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName },
  };
  writeHatoConfig(hatoTomlPath, cfg);
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  let personaCallCount = 0;
  const fakeRuntime = {
    refreshTranscriptFromDb: () => {},
    handleUserBatch: async () => {
      personaCallCount += 1;
      return {
        bubbles: ["不应该调用 Persona"],
        latencyMs: 1,
        ttftMs: 1,
        cacheHitRate: 0,
        tps: 0,
        toolCalls: [],
      };
    },
  } as unknown as PersonaRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => fakeRuntime,
    getCompactionManager: () => compaction,
    getActorLock: () => actorLock,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getLiveTraceTracker: () => liveTraceTracker,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0 }),
  });

  const sendChunkedUpload = (
    host: string,
    port: number,
    turnId: string,
    sendHeader: boolean,
  ): Promise<{ status: number; events: Array<Record<string, unknown>> }> =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        text: "带大图片的请求",
        images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
        turnId,
      });
      const splitIdx = Math.floor(payload.length / 2);
      const firstHalf = payload.slice(0, splitIdx);
      const secondHalf = payload.slice(splitIdx);

      const headers: Record<string, string> = {
        Authorization: `Bearer ${secretToken}`,
        "Content-Type": "application/json",
      };
      if (sendHeader) {
        headers["X-Hato-Turn-Id"] = turnId;
      }

      const req = http.request(
        { host, port, path: "/api/chat/send", method: "POST", headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              events: parseSseFrames(Buffer.concat(chunks).toString("utf8")),
            });
          });
        },
      );
      req.on("error", reject);

      req.write(firstHalf);
      setTimeout(() => {
        void fetch(`http://${host}:${port}/api/chat/stop`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${secretToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ turnId }),
        })
          .then(async (stopRes) => {
            assert.equal(stopRes.status, 200);
            const stopJson = (await stopRes.json()) as {
              ok: boolean;
              stopped: boolean;
              status: string;
            };
            assert.equal(stopJson.ok, true);
            assert.equal(stopJson.stopped, true);
            assert.equal(stopJson.status, "cancelled");
            req.write(secondHalf);
            req.end();
          })
          .catch(reject);
      }, 60);
    });

  try {
    const addr = await server.start();
    assert.ok(addr);

    const headerRes = await sendChunkedUpload(addr.host, addr.port, "turn-upload-hdr", true);
    assert.equal(headerRes.status, 200);
    assertCleanChatSse(headerRes.events);
    assert.equal(
      headerRes.events.some(
        (e) => e.type === "aborted" && e.turnId === "turn-upload-hdr" && e.queued === true,
      ),
      true,
    );

    const bodyRes = await sendChunkedUpload(addr.host, addr.port, "turn-upload-body", false);
    assert.equal(bodyRes.status, 200);
    assertCleanChatSse(bodyRes.events);
    assert.equal(
      bodyRes.events.some(
        (e) => e.type === "aborted" && e.turnId === "turn-upload-body" && e.queued === true,
      ),
      true,
    );

    assert.equal(personaCallCount, 0);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer stop() waits for active generating turns to abort and finish before resolving", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-stop-drain-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_TOKEN_DRAIN";
  const secretToken = "console-secret-drain";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: { enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName },
  };
  writeHatoConfig(hatoTomlPath, cfg);
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  let resolveHandlerEntered!: () => void;
  const handlerEntered = new Promise<void>((r) => {
    resolveHandlerEntered = r;
  });
  let handlerExited = false;
  let handlerExitedAt = 0;
  let stopResolvedAt = 0;

  const fakeRuntime = {
    refreshTranscriptFromDb: () => {},
    handleUserBatch: async (_batch: unknown, _images: unknown, opts?: { signal?: AbortSignal }) => {
      resolveHandlerEntered();
      try {
        await new Promise<void>((resolve) => {
          if (opts?.signal?.aborted) {
            setTimeout(resolve, 60);
            return;
          }
          opts?.signal?.addEventListener(
            "abort",
            () => {
              setTimeout(resolve, 60);
            },
            { once: true },
          );
        });
        return {
          abortedByStop: true,
          bubbles: [],
          latencyMs: 60,
          ttftMs: 0,
          cacheHitRate: 0,
          tps: 0,
          toolCalls: [],
        };
      } finally {
        handlerExited = true;
        handlerExitedAt = Date.now();
      }
    },
  } as unknown as PersonaRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => fakeRuntime,
    getCompactionManager: () => compaction,
    getActorLock: () => actorLock,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getLiveTraceTracker: () => liveTraceTracker,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0 }),
  });

  try {
    const addr = await server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${secretToken}` };

    const sendPromise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "slow generation", turnId: "turn-shutdown-drain" }),
    });

    await handlerEntered;
    assert.equal(handlerExited, false);

    const stopPromise = server.stop().then(() => {
      stopResolvedAt = Date.now();
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopResolvedAt, 0);

    await stopPromise;
    assert.equal(handlerExited, true);
    assert.ok(stopResolvedAt >= handlerExitedAt);

    const sendRes = await sendPromise;
    const events = parseSseFrames(await sendRes.text());
    assertCleanChatSse(events);
    assert.equal(
      events.some((e) => e.type === "aborted" && e.turnId === "turn-shutdown-drain"),
      true,
    );
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer aborts paused upload POST /api/chat/send immediately on /api/chat/stop and allows subsequent turns", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-paused-upload-"));
  const envPath = join(tempDir, ".env");
  const hatoTomlPath = join(tempDir, "hato.toml");
  const staticDir = join(tempDir, "web-dist");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<html><body>Hato</body></html>", "utf8");

  const tokenEnvName = "TEST_WEB_PAUSED_UPLOAD_TOKEN";
  const secretToken = "paused-upload-token";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const currentConfig = createDefaultHatoConfig();
  currentConfig.owner.timezone = "UTC";
  currentConfig.web = { ...currentConfig.web, console: {
    enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName,
  } };
  writeHatoConfig(hatoTomlPath, currentConfig);

  const dbHandle = openDatabase(":memory:");
  const repo = new HatoRepository(dbHandle.db);
  const modelsTomlPath = join(tempDir, "models.toml");
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const liveTraceTracker = new LiveTraceTracker();
  const fakeBrowserRuntime = {
    getStatus: closedBrowserStatus,
    isPendingTakeover: () => false,
    onEvent: () => () => {},
  } as unknown as BrowserRuntime;

  let personaCalls = 0;
  const fakeRuntime = {
    handleUserBatch: async (batch: { combinedText: string }) => {
      personaCalls++;
      return {
        abortedByStop: false,
        bubbles: [`reply:${batch.combinedText}`],
        latencyMs: 5,
        ttftMs: 2,
        cacheHitRate: 0,
        tps: 100,
        toolCalls: [],
      };
    },
  } as unknown as PersonaRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => fakeRuntime,
    getCompactionManager: () => compaction,
    getActorLock: () => actorLock,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getLiveTraceTracker: () => liveTraceTracker,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0 }),
  });

  try {
    const addr = await server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${secretToken}` };

    const turnId = "turn-paused-upload-1";
    const startMs = Date.now();
    const pausedReq = http.request(
      `${baseUrl}/api/chat/send`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          "X-Hato-Turn-Id": turnId,
        },
      },
    );
    const responsePromise = new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      pausedReq.on("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      });
      pausedReq.on("error", () => {
        // Ignore socket close after response ends
      });
    });

    // Write partial JSON body and pause indefinitely
    pausedReq.write('{"text":"slow image upload","images":[{"data":"abc');
    await new Promise((r) => setTimeout(r, 40));

    const stopRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = (await stopRes.json()) as { ok: boolean; stopped: boolean };
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.stopped, true);

    const abortedResp = await responsePromise;
    assert.ok(Date.now() - startMs < 1000, "paused upload should abort well under 1s");
    assert.equal(abortedResp.statusCode, 200);
    const events = parseSseFrames(abortedResp.body);
    assertCleanChatSse(events);
    assert.equal(
      events.some((e) => e.type === "aborted" && e.turnId === turnId),
      true,
    );
    assert.equal(personaCalls, 0);
    pausedReq.destroy();

    // Subsequent turn succeeds cleanly
    const nextRes = await fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "next message", turnId: "turn-after-paused-upload" }),
    });
    assert.equal(nextRes.status, 200);
    const nextEvents = parseSseFrames(await nextRes.text());
    assertCleanChatSse(nextEvents);
    assert.equal(personaCalls, 1);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer aborts queued turn waiting on actorLock immediately on /api/chat/stop", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-actor-lock-abort-"));
  const envPath = join(tempDir, ".env");
  const hatoTomlPath = join(tempDir, "hato.toml");
  const staticDir = join(tempDir, "web-dist");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<html><body>Hato</body></html>", "utf8");

  const tokenEnvName = "TEST_WEB_ACTOR_LOCK_ABORT_TOKEN";
  const secretToken = "actor-lock-abort-token";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const currentConfig = createDefaultHatoConfig();
  currentConfig.owner.timezone = "UTC";
  currentConfig.web = { ...currentConfig.web, console: {
    enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName,
  } };
  writeHatoConfig(hatoTomlPath, currentConfig);

  const dbHandle = openDatabase(":memory:");
  const repo = new HatoRepository(dbHandle.db);
  const modelsTomlPath = join(tempDir, "models.toml");
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const liveTraceTracker = new LiveTraceTracker();
  const fakeBrowserRuntime = {
    getStatus: closedBrowserStatus,
    isPendingTakeover: () => false,
    onEvent: () => () => {},
  } as unknown as BrowserRuntime;

  let releaseTurn1!: () => void;
  const turn1Done = new Promise<void>((r) => {
    releaseTurn1 = r;
  });
  let turn1Started!: () => void;
  const waitTurn1Started = new Promise<void>((r) => {
    turn1Started = r;
  });
  const handledTexts: string[] = [];

  const fakeRuntime = {
    handleUserBatch: async (batch: { combinedText: string }) => {
      handledTexts.push(batch.combinedText);
      if (batch.combinedText === "slow-turn-1") {
        turn1Started();
        await turn1Done;
      }
      return {
        abortedByStop: false,
        bubbles: [`ok:${batch.combinedText}`],
        latencyMs: 5,
        ttftMs: 2,
        cacheHitRate: 0,
        tps: 100,
        toolCalls: [],
      };
    },
  } as unknown as PersonaRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => fakeRuntime,
    getCompactionManager: () => compaction,
    getActorLock: () => actorLock,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getLiveTraceTracker: () => liveTraceTracker,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0 }),
  });

  try {
    const addr = await server.start();
    assert.ok(addr);
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = { Authorization: `Bearer ${secretToken}` };

    const turn1Promise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "slow-turn-1", turnId: "turn-lock-1" }),
    });
    await waitTurn1Started;

    const startTurn2 = Date.now();
    const turn2Promise = fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", "X-Hato-Turn-Id": "turn-lock-2" },
      body: JSON.stringify({ text: "queued-turn-2", turnId: "turn-lock-2" }),
    });
    await new Promise((r) => setTimeout(r, 30));

    const stopRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: "turn-lock-2" }),
    });
    assert.equal(stopRes.status, 200);

    const turn2Res = await turn2Promise;
    assert.ok(Date.now() - startTurn2 < 1000, "queued turn should abort without waiting for turn 1");
    const turn2Events = parseSseFrames(await turn2Res.text());
    assertCleanChatSse(turn2Events);
    assert.equal(
      turn2Events.some((e) => e.type === "aborted" && e.turnId === "turn-lock-2"),
      true,
    );

    releaseTurn1();
    const turn1Res = await turn1Promise;
    const turn1Events = parseSseFrames(await turn1Res.text());
    assertCleanChatSse(turn1Events);
    assert.deepEqual(handledTexts, ["slow-turn-1"]);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer stop() aborts slow PersonaRuntime auto-recall cleanly and guards lingering callbacks after forced timeout", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-recall-shutdown-"));
  const envPath = join(tempDir, ".env");
  const hatoTomlPath = join(tempDir, "hato.toml");
  const staticDir = join(tempDir, "web-dist");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<html><body>Hato</body></html>", "utf8");

  const tokenEnvName = "TEST_WEB_RECALL_SHUTDOWN_TOKEN";
  const secretToken = "recall-shutdown-token";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const currentConfig = createDefaultHatoConfig();
  currentConfig.owner.timezone = "UTC";
  currentConfig.web = { ...currentConfig.web, console: {
    enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName,
  } };
  const promptsDir = join(tempDir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  currentConfig.paths.prompts_dir = promptsDir;
  currentConfig.memory = {
    ...currentConfig.memory,
    recall: {
      mode: "auto",
      max_results: 5,
      min_query_chars: 1,
    },
  };
  writeHatoConfig(hatoTomlPath, currentConfig);

  const dbHandle = openDatabase(":memory:");
  const repo = new HatoRepository(dbHandle.db);
  repo.ensureOwner({
    canonicalUserId: "owner",
    tgUserId: "1",
    qqOpenId: null,
    timezone: "UTC",
    proactiveChannel: "web",
  });
  const modelsTomlPath = join(tempDir, "models.toml");
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-recall/p1"
router = "faux-recall/p1"
curator = "faux-recall/p1"
compactor = "faux-recall/p1"
subagent = "faux-recall/p1"
worker = "faux-recall/p1"
hindsight_llm = "faux-recall/p1"

[providers]
`,
    "utf8",
  );
  const fauxRecall = fauxProvider({
    api: "hato-faux-recall",
    provider: "faux-recall",
    models: [{ id: "p1" }],
  });
  fauxRecall.setResponses([fauxAssistantMessage("ok")]);
  const modelRegistry = new ModelRegistry(modelsTomlPath, {
    extraProviders: [fauxRecall.provider],
  });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const compaction = new CompactionManager(
    {
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 10,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 50,
      idleCommitAfterMinutes: 60,
    },
    repo,
    actorLock,
    { summarizeBlock: async () => "summary" },
  );
  const liveTraceTracker = new LiveTraceTracker();
  const fakeBrowserRuntime = {
    getStatus: closedBrowserStatus,
    isPendingTakeover: () => false,
    onEvent: () => () => {},
  } as unknown as BrowserRuntime;

  let recallEntered!: () => void;
  const waitRecallEntered = new Promise<void>((r) => {
    recallEntered = r;
  });
  let observedRecallSignal: AbortSignal | undefined;
  let cooperativeMode = true;
  let releaseNonCooperative!: () => void;
  const nonCooperativePromise = new Promise<void>((r) => {
    releaseNonCooperative = r;
  });

  const mockMemoryStore = {
    providerName: "mock-slow",
    isConfigured: () => true,
    resolveVaultId: async () => "v1",
    retain: async () => ({ ok: true, id: "r1" }),
    erase: async () => ({ ok: true, deleted: 0 }),
    recall: async (_uid: string, params: { signal?: AbortSignal }) => {
      observedRecallSignal = params.signal;
      recallEntered();
      if (cooperativeMode) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 15_000);
          params.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
      } else {
        await nonCooperativePromise;
      }
      return { ok: true, items: [] };
    },
  };

  const personaRuntime = new PersonaRuntime(
    currentConfig,
    modelRegistry,
    proxyRouter,
    repo,
    undefined,
    mockMemoryStore as never,
    hatoTomlPath,
  );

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
    getCompactionManager: () => compaction,
    getActorLock: () => actorLock,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getLiveTraceTracker: () => liveTraceTracker,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0 }),
  });

  try {
    // 1. Cooperative slow auto-recall aborts promptly and drains cleanly
    const addr1 = await server.start();
    assert.ok(addr1);
    const baseUrl1 = `http://${addr1.host}:${addr1.port}`;
    const authHeaders = { Authorization: `Bearer ${secretToken}` };

    const send1 = fetch(`${baseUrl1}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello slow recall", turnId: "turn-recall-coop" }),
    });
    await waitRecallEntered;
    const stopStart1 = Date.now();
    const stopRes1 = await server.stop();
    assert.equal(stopRes1.drained, true);
    assert.ok(Date.now() - stopStart1 < 1000);
    assert.equal(observedRecallSignal?.aborted, true);
    const res1 = await send1;
    const events1 = parseSseFrames(await res1.text());
    assertCleanChatSse(events1);

    // 2. Non-cooperative slow auto-recall (ignores signal) STILL aborts promptly via PersonaRuntime race and drains cleanly
    cooperativeMode = false;
    let recallEntered2!: () => void;
    const waitRecallEntered2 = new Promise<void>((r) => {
      recallEntered2 = r;
    });
    recallEntered = recallEntered2;

    const addr2 = await server.start();
    assert.ok(addr2);
    const baseUrl2 = `http://${addr2.host}:${addr2.port}`;
    const send2 = fetch(`${baseUrl2}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello non-coop recall", turnId: "turn-recall-noncoop" }),
    });
    await waitRecallEntered2;

    const stopStart2 = Date.now();
    const stopRes2 = await server.stop();
    assert.equal(stopRes2.drained, true);
    assert.ok(Date.now() - stopStart2 < 1000);
    const res2 = await send2;
    const events2 = parseSseFrames(await res2.text());
    assertCleanChatSse(events2);
    releaseNonCooperative();

    // 3. Forced-timeout close: a turn that outlives drainTimeoutMs must not touch closed DB when it later finishes
    let stuckEntered!: () => void;
    const waitStuckEntered = new Promise<void>((r) => {
      stuckEntered = r;
    });
    let releaseStuck!: () => void;
    const stuckPromise = new Promise<void>((r) => {
      releaseStuck = r;
    });
    let activeRuntime: PersonaRuntime = personaRuntime;
    const stuckRuntime = {
      handleUserBatch: async () => {
        stuckEntered();
        await stuckPromise;
        return {
          abortedByStop: false,
          bubbles: ["late bubble"],
          latencyMs: 100,
          ttftMs: 50,
          cacheHitRate: 0,
          tps: 10,
          toolCalls: [],
        };
      },
    } as unknown as PersonaRuntime;
    activeRuntime = stuckRuntime;
    const server3 = new WebConsoleServer({
      hatoConfigPath: hatoTomlPath,
      modelsConfigPath: modelsTomlPath,
      envPath,
      staticDir,
      getConfig: () => currentConfig,
      getModelRegistry: () => modelRegistry,
      getProxyRouter: () => proxyRouter,
      getRepo: () => repo,
      getPersonaRuntime: () => activeRuntime,
      getCompactionManager: () => compaction,
      getActorLock: () => actorLock,
      getBrowserRuntime: () => fakeBrowserRuntime,
      getLiveTraceTracker: () => liveTraceTracker,
      getSlashDeps: () => ({} as never),
      reloadAll: async () => ({ slots: [], proxyCount: 0 }),
    });
    const addr3 = await server3.start();
    assert.ok(addr3);
    const baseUrl3 = `http://${addr3.host}:${addr3.port}`;
    const send3 = fetch(`${baseUrl3}/api/chat/send`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello stuck turn", turnId: "turn-stuck-timeout" }),
    }).catch(() => undefined);
    await waitStuckEntered;

    const stopRes3 = await server3.stop({ drainTimeoutMs: 50 });
    assert.equal(stopRes3.drained, false);
    dbHandle.close();

    releaseStuck();
    await send3;
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    delete process.env[tokenEnvName];
    delete process.env.FAUX_RECALL_KEY;
    await server.stop();
    try {
      dbHandle.close();
    } catch {
      // already closed
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer rejects PUT /api/config/thinking on persona slot when persona.loop='agy' and returns effective slot", async (t) => {
  const { baseUrl, authHeaders } = await startConsoleFixture(t, { personaAgy: true });

  const rejectRes = await fetch(`${baseUrl}/api/config/thinking`, {
    method: "PUT",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ slot: "persona", level: "low" }),
  });
  assert.equal(rejectRes.status, 400);
  const rejectBody = (await rejectRes.json()) as { ok: boolean; error: string };
  assert.equal(rejectBody.ok, false);
  assert.match(rejectBody.error, /persona\.agy/);

  const okRes = await fetch(`${baseUrl}/api/config/thinking`, {
    method: "PUT",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ slot: "worker", level: "low" }),
  });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as {
    ok: boolean;
    slots: Array<{ slot: string; target: string; api: string; managedBy?: string }>;
  };
  const personaSlot = okBody.slots.find((s) => s.slot === "persona");
  assert.equal(personaSlot?.target, "agy/gemini-4-hydrogen-low");
  assert.equal(personaSlot?.api, "agy-acp");
  assert.equal(personaSlot?.managedBy, "persona_agy");
});

test("WebConsoleServer filters [NO_REPLY] variants from early_bubbles and assistant_bubbles SSE events", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-web-noreply-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  const envPath = join(tempDir, ".env");
  const staticDir = join(tempDir, "static");
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(promptsDir, "soul.md"), "你是 Hato 测试人设", "utf8");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

  const tokenEnvName = "HATO_TEST_WEB_TOKEN_NOREPLY";
  const secretToken = "console-secret-noreply-123";
  process.env[tokenEnvName] = secretToken;
  writeFileSync(envPath, `${tokenEnvName}=${secretToken}\n`, "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.web = {
    ...cfg.web,
    console: { enabled: true, host: "127.0.0.1", port: 0, auth_token_env: tokenEnvName },
  };
  writeHatoConfig(hatoTomlPath, cfg);
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "faux-provider/faux-persona-1"
router = "faux-provider/faux-persona-1"
curator = "faux-provider/faux-persona-1"
compactor = "faux-provider/faux-persona-1"
subagent = "faux-provider/faux-persona-1"
worker = "faux-provider/faux-persona-1"
hindsight_llm = "faux-provider/faux-persona-1"

[providers]
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  const currentConfig = loadHatoConfig(hatoTomlPath);
  const repo = new HatoRepository(dbHandle.db);
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-persona-1", name: "Faux Persona" }],
  });
  const modelRegistry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
  const proxyRouter = new ScopedProxyRouter([]);
  const actorLock = new ActorLock();
  const liveTraceTracker = new LiveTraceTracker();
  const fakeRuntime = {
    handleUserBatch: async (_batch: unknown, _images: unknown, opts?: { sendBubblesToUser?: (b: string[]) => Promise<void> }) => {
      await opts?.sendBubblesToUser?.(["`[NO_REPLY]`", "早期正常气泡"]);
      await opts?.sendBubblesToUser?.(["[NO_REPLY]"]);
      return {
        rawText: "",
        bubbles: ["[NO_REPLY]", "NO_REPLY", "最终正常气泡"],
        earlyBubbles: ["早期正常气泡"],
        silent: false,
        superseded: false,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        toolCalls: [],
        latencyMs: 5,
        ttftMs: 1,
        cacheHitRate: 0,
        tps: null,
      };
    },
    refreshTranscriptFromDb: () => {},
  } as unknown as PersonaRuntime;
  const fakeCompaction = {
    markTurnStarted: () => {},
    checkHighWatermark: async () => false,
    recordInteraction: () => {},
  } as unknown as CompactionManager;
  const fakeBrowserRuntime = {
    isPendingTakeover: () => false,
    isBusy: () => false,
  } as unknown as BrowserRuntime;

  const server = new WebConsoleServer({
    hatoConfigPath: hatoTomlPath,
    modelsConfigPath: modelsTomlPath,
    envPath,
    staticDir,
    getConfig: () => currentConfig,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => fakeRuntime,
    getBrowserRuntime: () => fakeBrowserRuntime,
    getCompactionManager: () => fakeCompaction,
    getLiveTraceTracker: () => liveTraceTracker,
    getActorLock: () => actorLock,
    getSlashDeps: () => ({} as never),
    reloadAll: async () => ({ slots: [], proxyCount: 0, changes: [] }),
  });

  const addr = await server.start();
  assert.ok(addr);
  const baseUrl = `http://${addr.host}:${addr.port}`;
  try {
    const res = await fetch(`${baseUrl}/api/chat/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secretToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    assert.equal(res.status, 200);
    const events = parseSseFrames(await res.text());
    assertCleanChatSse(events);
    const earlyEvents = events.filter((e) => e.type === "early_bubbles");
    assert.equal(earlyEvents.length, 1);
    assert.deepEqual(earlyEvents[0]?.bubbles, ["早期正常气泡"]);
    const finalEvt = events.find((e) => e.type === "assistant_bubbles");
    assert.deepEqual(finalEvt?.bubbles, ["最终正常气泡"]);
  } finally {
    delete process.env[tokenEnvName];
    await server.stop();
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("WebConsoleServer persists inbound WebUI images to disk and serves them via /api/chat/media", async (t) => {
  const { baseUrl, authHeaders, faux, repo, tempDir } = await startConsoleFixture(t, {
    isolateDataDir: true,
  });
  faux.setResponses([() => fauxAssistantMessage("收到图片啦")]);

  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
    "base64",
  );
  const sendRes = await fetch(`${baseUrl}/api/chat/send`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "帮我看下这张图",
      images: [{ data: pngBytes.toString("base64"), mimeType: "image/png" }],
    }),
  });
  assert.equal(sendRes.status, 200);
  const events = parseSseFrames(await sendRes.text());
  assertCleanChatSse(events);

  const histRes = await fetch(`${baseUrl}/api/chat/history`, { headers: authHeaders });
  assert.equal(histRes.status, 200);
  const histJson = (await histRes.json()) as {
    ok: boolean;
    messages: Array<{ id: string; role: string; images?: string[]; attachments?: Array<{ localPath?: string }> }>;
  };
  const userMsg = histJson.messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  assert.equal(userMsg.images?.length, 1);
  assert.match(userMsg.images![0]!, /^\/api\/chat\/media\?msgId=/);

  const rawMsg = repo.getRawMessageById("owner", userMsg.id);
  const localPath = rawMsg?.attachments[0]?.localPath;
  assert.ok(localPath);
  assert.ok(localPath.startsWith(join(tempDir, "data", "media", "inbound")));
  assert.equal(existsSync(localPath), true);

  const mediaRes = await fetch(`${baseUrl}${userMsg.images![0]!}`, { headers: authHeaders });
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get("content-type"), "image/png");
  const mediaBuf = Buffer.from(await mediaRes.arrayBuffer());
  assert.deepEqual(mediaBuf, pngBytes);
});
