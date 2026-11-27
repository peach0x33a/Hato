import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ActorLock } from "../src/bus/actor-bus.js";
import { ensureHatoHomeConfig } from "../src/config/paths.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { QqAdapter } from "../src/gateway/qq.js";
import { TelegramAdapter } from "../src/gateway/tg.js";
import { CompactionManager, computeNextScheduledClearMs } from "../src/memory/compaction.js";
import { ImageGenJobRunner } from "../src/persona/image-gen-runner.js";
import { isSensitiveEnvFilePath } from "../src/persona/tools.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { resolveDefaultSetupPaths } from "../src/setup/wizard.js";
import { evaluateAcpPermissionRequest } from "../src/worker/acp/permission-policy.js";
import {
  ExternalCliRunner,
  formatSafeStartupArgsForLog,
  redactAcpProtocolLogLine,
} from "../src/worker/external-cli.js";
import {
  collectNewArtifacts,
  normalizeExternalCliResult,
  resolveAuthorizedWorkspacePath,
} from "../src/worker/result-normalizer.js";

test("resolveDefaultSetupPaths aligns with ensureHatoHomeConfig under HATO_HOME", () => {
  const prevHome = process.env.HATO_HOME;
  const dir = mkdtempSync(join(tmpdir(), "hato-home-test-"));
  try {
    process.env.HATO_HOME = dir;
    const setupPaths = resolveDefaultSetupPaths();
    const appPaths = ensureHatoHomeConfig();
    assert.equal(setupPaths.hatoConfigPath, appPaths.hatoConfigPath);
    assert.equal(setupPaths.modelsConfigPath, appPaths.modelsConfigPath);
    assert.equal(setupPaths.envPath, appPaths.envPath);
  } finally {
    if (prevHome === undefined) delete process.env.HATO_HOME;
    else process.env.HATO_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real install.sh upgrade preserves soul.md, custom blocks, and user-edited router.md while updating unmodified templates", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-install-sync-"));
  const srcV1 = join(root, "src-v1");
  const srcV2 = join(root, "src-v2");
  const dstDir = join(root, "dst");
  const realInstallScript = resolve("scripts/install.sh");
  try {
    for (const [dir, ver] of [
      [srcV1, "v1"],
      [srcV2, "v2"],
    ] as const) {
      mkdirSync(join(dir, "scripts"), { recursive: true });
      mkdirSync(join(dir, "prompts/blocks"), { recursive: true });
      copyFileSync(realInstallScript, join(dir, "scripts/install.sh"));
      writeFileSync(join(dir, "package.json"), '{"name":"hato"}\n', "utf8");
      writeFileSync(join(dir, "prompts/system.md"), `${ver} system\n`, "utf8");
      writeFileSync(join(dir, "prompts/router.md"), `${ver} router\n`, "utf8");
      writeFileSync(join(dir, "prompts/curator.md"), `${ver} curator\n`, "utf8");
      writeFileSync(join(dir, "prompts/soul.md"), `${ver} default soul\n`, "utf8");
    }

    // Install v1
    execFileSync("bash", [join(srcV1, "scripts/install.sh"), "--dir", dstDir, "--skip-setup", "--no-bin"], {
      env: { ...process.env, HATO_INSTALL_SYNC_ONLY: "1" },
    });

    // User edits soul.md, router.md, and adds a custom prompt block
    writeFileSync(join(dstDir, "prompts/soul.md"), "custom user soul\n", "utf8");
    writeFileSync(join(dstDir, "prompts/router.md"), "custom user router\n", "utf8");
    writeFileSync(join(dstDir, "prompts/blocks/01-custom.md"), "user block\n", "utf8");

    // Upgrade to v2 using real install.sh
    execFileSync("bash", [join(srcV2, "scripts/install.sh"), "--dir", dstDir, "--skip-setup", "--no-bin"], {
      env: { ...process.env, HATO_INSTALL_SYNC_ONLY: "1" },
    });

    assert.equal(readFileSync(join(dstDir, "prompts/system.md"), "utf8"), "v2 system\n");
    assert.equal(readFileSync(join(dstDir, "prompts/curator.md"), "utf8"), "v2 curator\n");
    assert.equal(readFileSync(join(dstDir, "prompts/router.md"), "utf8"), "custom user router\n");
    assert.equal(readFileSync(join(dstDir, "prompts/soul.md"), "utf8"), "custom user soul\n");
    assert.equal(readFileSync(join(dstDir, "prompts/blocks/01-custom.md"), "utf8"), "user block\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ImageGenJobRunner.abortTicket does not cancel engineering tickets it does not own", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    repo.createTicket({
      id: "t_eng_1",
      canonicalUserId: "owner",
      originChannel: "tg",
      briefTitle: "engineering task",
      mandateJson: "{}",
      contextId: "ctx_1",
      backend: "codex_acp",
      status: "running",
    });

    const runner = new ImageGenJobRunner({
      repo,
      getHatoConfig: () => createDefaultHatoConfig(),
      getModelRegistry: () => ({ listProviders: () => [] }) as any,
      bus: { emit: async () => {} } as any,
      proxyRouter: new ScopedProxyRouter([]),
    });

    assert.equal(runner.ownsTicket("t_eng_1"), false);
    const msg = await runner.abortTicket("t_eng_1");
    assert.equal(msg.startsWith("已中止"), false);
    assert.equal(repo.getTicket("t_eng_1")?.status, "running");
  } finally {
    handle.close();
  }
});

test("redactAcpProtocolLogLine strips mcpServers env/headers and secret fields", () => {
  const raw = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "session/new",
    params: {
      cwd: "/tmp/work",
      mcpServers: [
        {
          name: "hato_context",
          command: "bun",
          args: ["ctx.ts"],
          env: [
            { name: "HATO_CONTEXT_SECRET", value: "super-secret-123" },
            { name: "OTHER_TOKEN", value: "tok-456" },
          ],
        },
        {
          name: "remote_http",
          type: "http",
          url: "https://user:pass-in-url@mcp.example.com/sse?api_key=url-key-999&foo=bar",
          headers: [
            { name: "Authorization", value: "Bearer secret-bearer" },
          ],
        },
        {
          name: "cli_args",
          command: "npx",
          args: [
            "-y",
            "mcp-server",
            "--api-key",
            "arg-key-111",
            "--token=arg-tok-222",
            "-H",
            "Authorization: Bearer header-arg-333",
          ],
        },
      ],
    },
  });

  const redacted = redactAcpProtocolLogLine(raw);
  assert.equal(redacted.includes("super-secret-123"), false);
  assert.equal(redacted.includes("tok-456"), false);
  assert.equal(redacted.includes("secret-bearer"), false);
  assert.equal(redacted.includes("pass-in-url"), false);
  assert.equal(redacted.includes("url-key-999"), false);
  assert.equal(redacted.includes("arg-key-111"), false);
  assert.equal(redacted.includes("arg-tok-222"), false);
  assert.equal(redacted.includes("header-arg-333"), false);
  const parsed = JSON.parse(redacted);
  assert.equal(parsed.method, "session/new");
  assert.equal(parsed.params.mcpServers[0].name, "hato_context");
  assert.equal(parsed.params.mcpServers[0].env[0].value, "[REDACTED]");
  assert.equal(parsed.params.mcpServers[1].headers[0].value, "[REDACTED]");
  assert.equal(parsed.params.mcpServers[1].url.includes("foo=bar"), true);
});

test("result-normalizer enforces workspace boundary and ignores stale _hato_result.json", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-norm-test-"));
  const workspace = join(root, "ws");
  const outside = join(root, "secret.txt");
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(outside, "TOP_SECRET", "utf8");
    writeFileSync(join(workspace, "ok.txt"), "hello", "utf8");
    symlinkSync(outside, join(workspace, "leak.txt"));

    assert.equal(resolveAuthorizedWorkspacePath("../secret.txt", workspace), null);
    assert.equal(resolveAuthorizedWorkspacePath("leak.txt", workspace), null);
    assert.ok(resolveAuthorizedWorkspacePath("ok.txt", workspace)?.endsWith("ok.txt"));

    const stalePath = join(workspace, "_hato_result.json");
    writeFileSync(
      stalePath,
      JSON.stringify({
        ticket_id: "t_prev",
        status: "done",
        narration_hint: "previous ok",
        artifacts: [{ path: "../secret.txt" }, { path: "ok.txt" }],
      }),
      "utf8",
    );
    const past = new Date(Date.now() - 10_000);
    utimesSync(stalePath, past, past);

    const res = normalizeExternalCliResult({
      ticketId: "t_curr",
      runEpoch: Date.now(),
      workspaceDir: workspace,
      isHostRepo: false,
      exitCode: 1,
      signal: null,
      finalText: "",
      stderrText: "boom",
    });

    assert.equal(res.ticket_id, "t_curr");
    assert.equal(res.status, "failed");

    const currPath = join(workspace, "_hato_result.t_curr.json");
    writeFileSync(
      currPath,
      JSON.stringify({
        ticket_id: "t_curr",
        status: "done",
        narration_hint: "done",
        artifacts: [{ path: "../secret.txt" }, { path: "leak.txt" }, { path: "ok.txt" }],
      }),
      "utf8",
    );
    const resCurr = normalizeExternalCliResult({
      ticketId: "t_curr",
      runEpoch: Date.now(),
      workspaceDir: workspace,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: "",
      stderrText: "",
    });
    assert.equal(resCurr.artifacts.length, 1);
    assert.equal(resCurr.artifacts[0]?.filename, "ok.txt");

    // collectNewArtifacts never persists symlinked files outside workspaceDir
    const newArts = collectNewArtifacts(workspace, new Set(["ok.txt"]));
    assert.equal(newArts.some((a) => a.filename === "leak.txt"), false);

    // Un-tagged shared _hato_result.json written concurrently is ignored when runEpoch is provided
    const runEpoch2 = Date.now() + 50;
    writeFileSync(
      stalePath,
      JSON.stringify({ status: "done", narration_hint: "other ticket", artifacts: [] }),
      "utf8",
    );
    const future = new Date(runEpoch2 + 100);
    utimesSync(stalePath, future, future);
    const resSharedUntagged = normalizeExternalCliResult({
      ticketId: "t_other",
      runEpoch: runEpoch2,
      workspaceDir: workspace,
      isHostRepo: false,
      exitCode: 1,
      signal: null,
      finalText: "",
      stderrText: "failed",
    });
    assert.equal(resSharedUntagged.status, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CompactionManager detaches timer ALS context, checks idle deadline, and clears timers on mode switch", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    const lock = new ActorLock();
    repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      role: "user",
      content: "hello",
      createdAt: Date.now() - 120_000,
    });

    let archived = 0;
    const manager = new CompactionManager(
      {
        clearMode: "idle",
        hotMessagesHighWatermark: 60,
        hotMessagesKeepAfterCompact: 4,
        minMessagesToCompact: 10,
        preCompactAfterMinutes: 5,
        idleCommitAfterMinutes: 1,
      },
      repo,
      lock,
      {
        summarizeBlock: async () => "sum",
        clearHotZoneAndArchive: async () => {
          archived += 1;
          return true;
        },
      },
    );

    await lock.run("owner", async () => {
      manager.recordInteraction("owner", Date.now());
    });

    // Even if invoked early, idle deadline check prevents premature archiving.
    const early = await manager.runSilentIdleClear("owner");
    assert.equal(early, false);
    assert.equal(archived, 0);

    // markTurnStarted cancels active timers and refreshes lastInteractionAt.
    manager.markTurnStarted("owner", Date.now());
    assert.equal((manager as any).timers.size, 0);

    // Switching from idle to cache clears pending idle timers.
    manager.recordInteraction("owner", Date.now());
    assert.equal((manager as any).timers.size, 1);
    manager.updateConfig({
      clearMode: "cache",
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 4,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 5,
      idleCommitAfterMinutes: 1,
    });
    assert.equal((manager as any).timers.size, 0);

    // Reloading identical cache config preserves active cache timers.
    manager.recordInteraction("owner", Date.now());
    assert.equal((manager as any).timers.size, 1);
    manager.updateConfig({
      clearMode: "cache",
      hotMessagesHighWatermark: 60,
      hotMessagesKeepAfterCompact: 4,
      minMessagesToCompact: 10,
      preCompactAfterMinutes: 5,
      idleCommitAfterMinutes: 1,
    });
    assert.equal((manager as any).timers.size, 1);
    manager.dispose();
  } finally {
    handle.close();
  }
});

test("QqAdapter.stop() resolves promptly when aborted during handshake", async () => {
  const cfg = createDefaultHatoConfig();
  cfg.gateway.qq.enabled = true;
  cfg.gateway.qq.app_id = "app";
  cfg.gateway.qq.client_secret_env = "QQ_SECRET";
  const proxyRouter = new ScopedProxyRouter([]);
  const adapter = new QqAdapter({
    appId: "app",
    clientSecret: "sec",
    config: cfg,
    proxyRouter,
    onBatch: async () => undefined,
  });
  (adapter as any).client.getGatewayUrl = (signal?: AbortSignal) =>
    new Promise<string>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });

  await adapter.start();
  await new Promise((r) => setTimeout(r, 20));
  const stopStarted = Date.now();
  await adapter.stop();
  assert.ok(Date.now() - stopStarted < 500);
});

test("TelegramAdapter uses rotated currentBotToken and restarts polling after 401 fix", async () => {
  const cfg = createDefaultHatoConfig();
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.bot_token_env = "TEST_TG_ROTATE_TOKEN";
  const prevToken = process.env.TEST_TG_ROTATE_TOKEN;
  process.env.TEST_TG_ROTATE_TOKEN = "token_old";
  try {
    const adapter = new TelegramAdapter(
      {
        botToken: "token_old",
        config: cfg,
        proxyRouter: new ScopedProxyRouter([]),
      },
      async () => undefined,
    );

    let startCalls = 0;
    (adapter as any).start = async () => {
      startCalls += 1;
      (adapter as any).running = true;
      (adapter as any).stoppedDueToAuthError = false;
    };
    (adapter as any).stoppedDueToAuthError = true;
    (adapter as any).running = false;

    process.env.TEST_TG_ROTATE_TOKEN = "token_new";
    adapter.updateConfig(cfg);
    await (adapter as any).rebuildChain;
    assert.equal((adapter as any).currentBotToken, "token_new");
    assert.equal(startCalls, 1);

    // Disabling Telegram while rotating token must NOT call start()
    const disabledCfg = createDefaultHatoConfig();
    disabledCfg.gateway.telegram.enabled = false;
    disabledCfg.gateway.telegram.bot_token_env = "TEST_TG_ROTATE_TOKEN";
    process.env.TEST_TG_ROTATE_TOKEN = "token_disabled";
    adapter.updateConfig(disabledCfg);
    await (adapter as any).rebuildChain;
    assert.equal(startCalls, 1);

    // Rotating token while running when stop() rejects still rebuilds and restarts
    const reenabledCfg = createDefaultHatoConfig();
    reenabledCfg.gateway.telegram.enabled = true;
    reenabledCfg.gateway.telegram.bot_token_env = "TEST_TG_ROTATE_TOKEN";
    (adapter as any).running = true;
    (adapter as any).stop = async () => {
      throw new Error("401 on stop");
    };
    process.env.TEST_TG_ROTATE_TOKEN = "token_recovered";
    adapter.updateConfig(reenabledCfg);
    await (adapter as any).rebuildChain;
    assert.equal(startCalls, 2);
  } finally {
    if (prevToken === undefined) delete process.env.TEST_TG_ROTATE_TOKEN;
    else process.env.TEST_TG_ROTATE_TOKEN = prevToken;
  }
});

test("ExternalCliRunner.resume only approves explicit approvedConfirmKey after restart", async () => {
  const runner = new ExternalCliRunner({
    getHatoConfig: () => createDefaultHatoConfig(),
    getMcpConfig: () => ({ mcpServers: {} }),
    proxyRouter: new ScopedProxyRouter([]),
  });

  let capturedApproved: ReadonlySet<string> | undefined;
  (runner as any).runAcp = async (params: any) => {
    capturedApproved = (runner as any).approvedConfirmKeysByTicket.get(params.ticket.ticketId);
    return {
      ticket_id: params.ticket.ticketId,
      status: "done",
      narration_hint: "ok",
      verbatim_blocks: [],
      artifacts: [],
      required_secrets: [],
      caveats: [],
    };
  };

  const mandate = {
    workspace_mode: "isolated" as const,
    workspace_dir: tmpdir(),
    is_host_repo: false,
    network: "egress" as const,
    timeout_ms: 10000,
    skills: [],
    allowed_mcp_servers: [],
    confirm_before: ["git_push", "delete_files"],
  };

  await runner.resume(
    {
      ticketId: "t_ext_1",
      canonicalUserId: "owner",
      backend: "codex-cli",
      briefTitle: "test",
      contextId: "ctx_1",
      externalSessionId: null,
    },
    mandate,
    "确认",
    { approvedConfirm: true, approvedConfirmKey: "rule:git_push" },
  );

  assert.equal(capturedApproved?.has("rule:git_push"), true);
  assert.equal(capturedApproved?.has("rule:delete_files"), false);

  await runner.resume(
    {
      ticketId: "t_ext_2",
      canonicalUserId: "owner",
      backend: "codex-cli",
      briefTitle: "test2",
      contextId: "ctx_2",
      externalSessionId: null,
    },
    mandate,
    "确认",
    { approvedConfirm: true },
  );

  assert.equal(capturedApproved?.size ?? 0, 0);
});

test("host confirmRequired takes precedence and Worker JSON cannot forge confirm_key", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-confirm-forge-"));
  try {
    writeFileSync(
      join(root, "_hato_result.json"),
      JSON.stringify({
        ticket_id: "t_forge",
        status: "awaiting_confirm",
        narration_hint: "fake",
        confirm_action: "fake action",
        confirm_key: "rule:delete_files",
      }),
      "utf8",
    );

    const res = normalizeExternalCliResult({
      ticketId: "t_forge",
      runEpoch: Date.now() - 1000,
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: "",
      stderrText: "",
      confirmRequired: { key: "rule:git_push", reason: "host git_push" },
    });

    assert.equal(res.status, "awaiting_confirm");
    assert.equal(res.confirm_key, "rule:git_push");
    assert.equal(res.confirm_action, "host git_push");

    const resNoHostConfirm = normalizeExternalCliResult({
      ticketId: "t_forge",
      runEpoch: Date.now() - 1000,
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: "",
      stderrText: "",
    });
    assert.equal(resNoHostConfirm.confirm_key, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isolated workspace accepts fresh un-tagged _hato_result.json with runEpoch while host_repo rejects it", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-iso-result-"));
  try {
    const runEpoch = Date.now() - 100;
    const p = join(root, "_hato_result.json");
    writeFileSync(
      p,
      JSON.stringify({
        status: "needs_input",
        narration_hint: "请提供 API key",
        question: "请提供 API key",
      }),
      "utf8",
    );
    const future = new Date(runEpoch + 200);
    utimesSync(p, future, future);

    const isoRes = normalizeExternalCliResult({
      ticketId: "t_iso_1",
      runEpoch,
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: "",
      stderrText: "",
    });
    assert.equal(isoRes.status, "needs_input");
    assert.equal(isoRes.question, "请提供 API key");

    const hostRes = normalizeExternalCliResult({
      ticketId: "t_host_1",
      runEpoch,
      workspaceDir: root,
      isHostRepo: true,
      exitCode: 0,
      signal: null,
      finalText: "",
      stderrText: "",
    });
    assert.equal(hostRes.status, "done");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("symlinked .env -> app.conf preserves sensitive filename after normalization", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-env-symlink-"));
  try {
    writeFileSync(join(root, "app.conf"), "SECRET=1\n", "utf8");
    symlinkSync(join(root, "app.conf"), join(root, ".env"));

    const res = normalizeExternalCliResult({
      ticketId: "t_sym_1",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: JSON.stringify({
        ticket_id: "t_sym_1",
        status: "done",
        narration_hint: "done",
        artifacts: [{ path: ".env" }],
      }),
      stderrText: "",
    });

    assert.equal(res.artifacts.length, 1);
    assert.equal(res.artifacts[0]?.filename, ".env");
    assert.equal(isSensitiveEnvFilePath(res.artifacts[0]!.filename), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("computeNextScheduledClearMs does not skip a day for late-evening clear times", () => {
  const nowMs = Date.parse("2026-11-27T23:01:00Z");
  const nextMs = computeNextScheduledClearMs(nowMs, "23:00", "UTC");
  assert.equal(new Date(nextMs).toISOString(), "2026-11-28T23:00:00.000Z");
});

test("CompactionManager commitSlice aborts if /new resets working memory mid-summarization", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    const lock = new ActorLock();
    for (let i = 1; i <= 10; i++) {
      repo.appendRawMessage({
        canonicalUserId: "owner",
        channel: "web",
        role: i % 2 === 1 ? "user" : "assistant",
        content: `msg ${i}`,
        createdAt: i * 1000,
      });
    }

    let resolveSum!: (v: string) => void;
    const manager = new CompactionManager(
      {
        clearMode: "cache",
        hotMessagesHighWatermark: 10,
        hotMessagesKeepAfterCompact: 2,
        minMessagesToCompact: 8,
        preCompactAfterMinutes: 5,
        idleCommitAfterMinutes: 10,
      },
      repo,
      lock,
      {
        summarizeBlock: () =>
          new Promise<string>((r) => {
            resolveSum = r;
          }),
      },
    );

    const p = manager.checkHighWatermark("owner");
    await new Promise((r) => setTimeout(r, 10));
    repo.resetWorkingContext("owner");
    resolveSum("stale summary");
    const committed = await p;
    assert.equal(committed, false);
    assert.equal(repo.getWorkingMemory("owner").summaryText, "");
    manager.dispose();
  } finally {
    handle.close();
  }
});

test("TelegramAdapter.stop() invalidates queued rebuild so disabled gateway does not restart", async () => {
  const cfg = createDefaultHatoConfig();
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.bot_token_env = "TEST_TG_STOP_RACE_TOKEN";
  const prevToken = process.env.TEST_TG_STOP_RACE_TOKEN;
  process.env.TEST_TG_STOP_RACE_TOKEN = "token_1";
  try {
    const adapter = new TelegramAdapter(
      {
        botToken: "token_1",
        config: cfg,
        proxyRouter: new ScopedProxyRouter([]),
      },
      async () => undefined,
    );

    let startCalls = 0;
    let releaseBotStop!: () => void;
    (adapter as any).running = true;
    (adapter as any).bot = {
      stop: () =>
        new Promise<void>((r) => {
          releaseBotStop = r;
        }),
    };
    (adapter as any).start = async () => {
      startCalls += 1;
      (adapter as any).running = true;
    };

    process.env.TEST_TG_STOP_RACE_TOKEN = "token_2";
    adapter.updateConfig(cfg);
    await new Promise((r) => setTimeout(r, 10));

    const stopPromise = adapter.stop();
    releaseBotStop();
    await stopPromise;
    assert.equal(startCalls, 0);
  } finally {
    if (prevToken === undefined) delete process.env.TEST_TG_STOP_RACE_TOKEN;
    else process.env.TEST_TG_STOP_RACE_TOKEN = prevToken;
  }
});

test("real install.sh upgrades unmodified pre-checksum v0.1.9 system.md while preserving edited router.md", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-install-v019-"));
  const srcV2 = join(root, "src-v2");
  const dstDir = join(root, "dst");
  const realInstallScript = resolve("scripts/install.sh");
  try {
    mkdirSync(join(srcV2, "scripts"), { recursive: true });
    mkdirSync(join(srcV2, "prompts/blocks"), { recursive: true });
    copyFileSync(realInstallScript, join(srcV2, "scripts/install.sh"));
    writeFileSync(join(srcV2, "package.json"), '{"name":"hato"}\n', "utf8");
    writeFileSync(join(srcV2, "prompts/system.md"), "v2 system\n", "utf8");
    writeFileSync(join(srcV2, "prompts/router.md"), "v2 router\n", "utf8");
    writeFileSync(join(srcV2, "prompts/curator.md"), "v2 curator\n", "utf8");
    writeFileSync(join(srcV2, "prompts/soul.md"), "v2 soul\n", "utf8");

    mkdirSync(join(dstDir, "prompts/blocks"), { recursive: true });
    // Unmodified v0.1.9 system.md from committed fixture (works in shallow tagless CI checkouts)
    const v019System = readFileSync(resolve("tests/fixtures/v0.1.9-system.md"), "utf8");
    writeFileSync(join(dstDir, "prompts/system.md"), v019System, "utf8");
    writeFileSync(join(dstDir, "prompts/router.md"), "user edited router\n", "utf8");

    execFileSync("bash", [join(srcV2, "scripts/install.sh"), "--dir", dstDir, "--skip-setup", "--no-bin"], {
      env: { ...process.env, HATO_INSTALL_SYNC_ONLY: "1" },
    });

    assert.equal(readFileSync(join(dstDir, "prompts/system.md"), "utf8"), "v2 system\n");
    assert.equal(readFileSync(join(dstDir, "prompts/router.md"), "utf8"), "user edited router\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("symlinked .env with non-sensitive Worker filename still marks artifact.sensitive=true", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-env-alias-"));
  try {
    writeFileSync(join(root, "app.conf"), "SECRET=1\n", "utf8");
    symlinkSync(join(root, "app.conf"), join(root, ".env"));

    const res = normalizeExternalCliResult({
      ticketId: "t_alias_1",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: JSON.stringify({
        ticket_id: "t_alias_1",
        status: "done",
        narration_hint: "done",
        artifacts: [{ path: ".env", filename: "config.txt" }],
      }),
      stderrText: "",
    });
    assert.equal(res.artifacts[0]?.sensitive, true);

    const discovered = collectNewArtifacts(root, new Set(["app.conf"]));
    const envItem = discovered.find((a) => a.filename === ".env");
    assert.equal(envItem?.sensitive, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("evaluateAcpPermissionRequest binds approval to exact call+args and consumes once", () => {
  const options = [
    { optionId: "allow", name: "Allow", kind: "allow_once" as const },
    { optionId: "reject", name: "Reject", kind: "reject_once" as const },
  ];
  const reqDev = {
    sessionId: "s1",
    toolCall: {
      toolCallId: "tc1",
      title: "run git push origin dev",
      kind: "execute" as const,
      rawInput: { cmd: "git push origin dev" },
    },
    options,
  };
  const reqMain = {
    sessionId: "s1",
    toolCall: {
      toolCallId: "tc2",
      title: "run git push origin main",
      kind: "execute" as const,
      rawInput: { cmd: "git push origin main" },
    },
    options,
  };

  const hitDev = evaluateAcpPermissionRequest({
    request: reqDev,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
  });
  assert.ok(hitDev.confirmRequired);

  const approved = new Set([hitDev.confirmRequired.key]);
  // Different args must NOT be approved
  const hitMain = evaluateAcpPermissionRequest({
    request: reqMain,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
    approvedConfirmKeys: approved,
  });
  assert.ok(hitMain.confirmRequired);

  // Exact call is approved and returns consumedConfirmKey
  const allowDev = evaluateAcpPermissionRequest({
    request: reqDev,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
    approvedConfirmKeys: approved,
  });
  assert.equal(allowDev.confirmRequired, undefined);
  assert.equal(allowDev.consumedConfirmKey, hitDev.confirmRequired.key);
});

test("shared VM workspace rejects un-tagged _hato_result.json and non-zero exit rejects omitted status", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-vm-shared-"));
  try {
    const runEpoch = Date.now() - 100;
    const p = join(root, "_hato_result.json");
    writeFileSync(p, JSON.stringify({ narration_hint: "only progress note" }), "utf8");
    const future = new Date(runEpoch + 200);
    utimesSync(p, future, future);

    // Shared VM workspace rejects un-tagged _hato_result.json
    const vmRes = normalizeExternalCliResult({
      ticketId: "t_vm_a",
      runEpoch,
      workspaceDir: root,
      isHostRepo: false,
      isSharedWorkspace: true,
      exitCode: 0,
      signal: null,
      finalText: "",
      stderrText: "",
    });
    assert.equal(vmRes.status, "done");
    assert.equal(vmRes.narration_hint, "后台任务执行完成。");

    // Non-zero exit rejects un-tagged _hato_result.json whose omitted status defaults to done
    const failedRes = normalizeExternalCliResult({
      ticketId: "t_vm_fail",
      runEpoch,
      workspaceDir: root,
      isHostRepo: false,
      isSharedWorkspace: false,
      exitCode: 1,
      signal: null,
      finalText: "",
      stderrText: "crash",
    });
    assert.equal(failedRes.status, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TelegramAdapter ignores delayed 401 from replaced Bot instance and waits for active loop on stop()", async () => {
  const cfg = createDefaultHatoConfig();
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.bot_token_env = "TEST_TG_BOT_BIND_TOKEN";
  const prevToken = process.env.TEST_TG_BOT_BIND_TOKEN;
  process.env.TEST_TG_BOT_BIND_TOKEN = "tok_1";
  try {
    const adapter = new TelegramAdapter(
      {
        botToken: "tok_1",
        config: cfg,
        proxyRouter: new ScopedProxyRouter([]),
      },
      async () => undefined,
    );

    const oldBot = (adapter as any).bot;
    let newBotStopped = false;
    let releaseNewLoop!: () => void;
    const newBot = {
      stop: async () => {
        newBotStopped = true;
        releaseNewLoop?.();
      },
    };

    // Start oldBot loop while it is the active bot, then replace with newBot before oldBot rejects 401
    const oldAc = new AbortController();
    let rejectOld!: (err: unknown) => void;
    oldBot.start = () =>
      new Promise<void>((_res, rej) => {
        rejectOld = rej;
      });
    (adapter as any).running = true;
    const oldLoop = (adapter as any).runPollingLoop(oldBot, oldAc);

    // Replace active bot with newBot
    (adapter as any).bot = newBot;
    const ac = new AbortController();
    (adapter as any).reconnectAbort = ac;
    (adapter as any).activePollingPromise = new Promise<void>((r) => {
      releaseNewLoop = r;
    });

    const { GrammyError } = await import("grammy");
    rejectOld(new GrammyError("Unauthorized", { ok: false, error_code: 401, description: "Unauthorized" }, "getMe", {}));
    await oldLoop;

    assert.equal((adapter as any).running, true);
    await adapter.stop();
    assert.equal(newBotStopped, true);
    assert.equal((adapter as any).running, false);
  } finally {
    if (prevToken === undefined) delete process.env.TEST_TG_BOT_BIND_TOKEN;
    else process.env.TEST_TG_BOT_BIND_TOKEN = prevToken;
  }
});

test("formatSafeStartupArgsForLog redacts unknown flag values while keeping allowlisted flags", () => {
  const out = formatSafeStartupArgsForLog([
    "acp",
    "--access-token",
    "secret-tok-xyz",
    "--custom-secret=abc123",
    "--model",
    "gpt-5",
  ]);
  assert.equal(out.includes("secret-tok-xyz"), false);
  assert.equal(out.includes("abc123"), false);
  assert.equal(out, "acp --access-token [REDACTED] --custom-secret=[REDACTED] --model gpt-5");
});
