import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
import { AcpSessionConnection, mergeAcpToolCall } from "../src/worker/acp/client.js";
import { evaluateAcpPermissionRequest } from "../src/worker/acp/permission-policy.js";
import { buildBuiltinPiArtifact } from "../src/worker/builtin-pi.js";
import {
  buildWorkerStartPrompt,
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

    const currRunEpoch = Date.now();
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
      runEpoch: currRunEpoch,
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
    oldBot.isInited = () => true;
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

test("TelegramAdapter stop() inside inbound /reload handler does not deadlock", async () => {
  let updateDelivered = false;
  let stopPromiseFromHandler: Promise<void> | undefined;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 1, is_bot: true, first_name: "Hato", username: "hato_test_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        if (!updateDelivered) {
          updateDelivered = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              result: [
                {
                  update_id: 1,
                  message: {
                    message_id: 10,
                    date: Math.floor(Date.now() / 1000),
                    chat: { id: 12345, type: "private" },
                    from: { id: 12345, is_bot: false, first_name: "Owner" },
                    text: "/reload",
                  },
                },
              ],
            }),
          );
          return;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }
        }, 50);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const port = (server.address() as AddressInfo).port;
  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [12345];
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.base_url = `http://127.0.0.1:${port}`;

  let adapter!: TelegramAdapter;
  let handlerFinished = false;
  try {
    adapter = new TelegramAdapter({
      config: cfg,
      botToken: "123:test-token",
      proxyRouter: new ScopedProxyRouter([]),
      onInboundMessage: async () => {
        stopPromiseFromHandler = adapter.stop();
        await Promise.race([
          stopPromiseFromHandler,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("stop() deadlocked inside handler")), 1500),
          ),
        ]);
        handlerFinished = true;
      },
    });
    await adapter.start();
    const deadline = Date.now() + 3000;
    while (!handlerFinished && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(handlerFinished, true);
    assert.ok(stopPromiseFromHandler);
    await adapter.stop();
  } finally {
    await adapter?.stop().catch(() => undefined);
    server.close();
  }
});

test("TelegramAdapter aborts persistent 503 initial getMe on endpoint rotation", async () => {
  let healthyHits = 0;
  const badServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 503, description: "Service Unavailable" }));
    });
  });
  const goodServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        healthyHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 2, is_bot: true, first_name: "Hato2", username: "hato_good_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }
        }, 40);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await Promise.all([
    new Promise<void>((r) => badServer.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => goodServer.listen(0, "127.0.0.1", () => r())),
  ]);
  const badPort = (badServer.address() as AddressInfo).port;
  const goodPort = (goodServer.address() as AddressInfo).port;
  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [12345];
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.base_url = `http://127.0.0.1:${badPort}`;

  const adapter = new TelegramAdapter({
    config: cfg,
    botToken: "123:test-token",
    proxyRouter: new ScopedProxyRouter([]),
    onInboundMessage: async () => {},
  });

  try {
    await adapter.start();
    await new Promise((r) => setTimeout(r, 120));
    const nextCfg = createDefaultHatoConfig();
    nextCfg.owner.channels.tg.user_ids = [12345];
    nextCfg.gateway.telegram.enabled = true;
    nextCfg.gateway.telegram.base_url = `http://127.0.0.1:${goodPort}`;
    adapter.updateConfig(nextCfg);

    const deadline = Date.now() + 3000;
    while (healthyHits === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(healthyHits >= 1, "healthy endpoint should receive getMe after aborting bad getMe");
  } finally {
    await adapter.stop();
    badServer.close();
    goodServer.close();
  }
});

test("evaluateAcpPermissionRequest enforces allow_once/reject_once, includes merged locations/content, and merges multi-rule confirmations", () => {
  const onlyAlwaysOptions = [
    { optionId: "allow-always", name: "Allow Always", kind: "allow_always" as const },
    { optionId: "reject-always", name: "Reject Always", kind: "reject_always" as const },
  ];
  const onceAndRejectAlwaysOptions = [
    { optionId: "allow-once", name: "Allow Once", kind: "allow_once" as const },
    { optionId: "reject-always", name: "Reject Always", kind: "reject_always" as const },
  ];
  const mergedToolCall = mergeAcpToolCall(
    {
      toolCallId: "tc-edit",
      kind: "edit",
      title: "edit file",
      locations: [{ path: "/repo/a.ts", line: 10 }],
    },
    {
      toolCallId: "tc-edit",
      rawInput: { patch: "foo" },
      content: [{ type: "diff", path: "/repo/a.ts", text: "+bar" }],
    },
  );
  const reqA = {
    sessionId: "s1",
    toolCall: mergedToolCall as any,
    options: onceAndRejectAlwaysOptions,
  };
  const reqB = {
    sessionId: "s1",
    toolCall: {
      ...mergedToolCall,
      locations: [{ path: "/repo/b.ts", line: 10 }],
    } as any,
    options: onceAndRejectAlwaysOptions,
  };

  // Multi-rule match: hits both MCP confirmTools and confirm_before rule in one card
  const workerMcpPolicies = [
    { name: "fs", allowedTools: [], deniedTools: [], confirmTools: ["edit_file"] },
  ];
  const reqMulti = {
    ...reqA,
    toolCall: { ...reqA.toolCall, name: "fs:edit_file", title: "git push /repo/a.ts" },
  };

  // First request lacking allow_once must fail immediately without issuing an unfulfillable confirmation card
  const noOnceFirstRequest = evaluateAcpPermissionRequest({
    request: { ...reqMulti, options: onlyAlwaysOptions },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
    workerMcpPolicies,
  });
  assert.equal(noOnceFirstRequest.confirmRequired, undefined);
  assert.match(noOnceFirstRequest.deniedReason ?? "", /allow_once/);
  assert.deepEqual(noOnceFirstRequest.response, { outcome: { outcome: "cancelled" } });

  // Request with allow_once + reject_always issues confirmRequired and cancels (never falls back to reject_always)
  const pending = evaluateAcpPermissionRequest({
    request: reqMulti,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
    workerMcpPolicies,
  });
  assert.ok(pending.confirmRequired);
  assert.match(pending.confirmRequired.reason, /fs:edit_file/);
  assert.match(pending.confirmRequired.reason, /git push/);
  assert.deepEqual(pending.response, { outcome: { outcome: "cancelled" } });

  // Approved but CLI lacks allow_once -> must cancel instead of selecting allow_always
  const approvedSet = new Set([pending.confirmRequired.key]);
  const blockedNoOnce = evaluateAcpPermissionRequest({
    request: { ...reqMulti, options: onlyAlwaysOptions },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
    approvedConfirmKeys: approvedSet,
    workerMcpPolicies,
  });
  assert.deepEqual(blockedNoOnce.response, { outcome: { outcome: "cancelled" } });
  assert.match(blockedNoOnce.deniedReason ?? "", /allow_once/);

  // With allow_once present: different location (reqB) is NOT approved, exact match consumes all keys
  const onceOptions = [
    { optionId: "allow-once", name: "Allow Once", kind: "allow_once" as const },
    { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
  ];
  const missB = evaluateAcpPermissionRequest({
    request: { ...reqB, options: onceOptions },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["/repo/"],
    approvedConfirmKeys: approvedSet,
  });
  assert.ok(missB.confirmRequired);

  const allowMulti = evaluateAcpPermissionRequest({
    request: { ...reqMulti, options: onceOptions },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["git push"],
    approvedConfirmKeys: approvedSet,
    workerMcpPolicies,
  });
  assert.deepEqual(allowMulti.response, {
    outcome: { outcome: "selected", optionId: "allow-once" },
  });
  assert.ok((allowMulti.consumedConfirmKeys ?? []).includes(pending.confirmRequired.key));
});

test("shared host_repo drops directory-diff artifacts, finalText progress JSON fails on crash/timeout, builtin-pi keeps symlinked .env sensitivity, and --sandbox does not swallow next arg", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-r5-shared-"));
  try {
    writeFileSync(join(root, "other_ticket_report.md"), "from ticket B", "utf8");
    const sharedRes = normalizeExternalCliResult({
      ticketId: "t_A",
      workspaceDir: root,
      isHostRepo: true,
      isSharedWorkspace: true,
      beforeFilesSnapshot: new Set<string>(),
      exitCode: 0,
      signal: null,
      finalText: "done",
      stderrText: "",
    });
    assert.equal(sharedRes.artifacts.length, 0);

    // P2 #1: finalText progress JSON without explicit status must not mask exitCode=1 or timedOut=true
    const crashRes = normalizeExternalCliResult({
      ticketId: "t_crash",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 1,
      signal: null,
      finalText: JSON.stringify({ narration_hint: "step 1/3 complete" }),
      stderrText: "boom",
    });
    assert.equal(crashRes.status, "failed");

    const timeoutRes = normalizeExternalCliResult({
      ticketId: "t_timeout",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      timedOut: true,
      finalText: JSON.stringify({ status: "done", narration_hint: "almost done" }),
      stderrText: "",
    });
    assert.equal(timeoutRes.status, "failed");

    // P1 #6: builtin-pi preserves sensitive filename from symlinked .env -> app.conf
    const targetConf = join(root, "app.conf");
    const envLink = join(root, ".env");
    writeFileSync(targetConf, "SECRET=1\n", "utf8");
    symlinkSync(targetConf, envLink);
    const artifact = buildBuiltinPiArtifact(".env", () => targetConf);
    assert.equal(artifact.filename, ".env");
    assert.equal(artifact.sensitive, true);

    // P2 #3: antigravity-cli --sandbox boolean flag does not expose next arg
    const logged = formatSafeStartupArgsForLog(
      ["acp", "--sandbox", "--secret=tok123", "-c", "api_key=abc"],
      "antigravity-cli",
    );
    assert.equal(logged.includes("tok123"), false);
    assert.equal(logged.includes("api_key=abc"), false);
    assert.equal(logged, "acp --sandbox --secret=[REDACTED] -c [REDACTED]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TelegramAdapter aborts persistent 503 getMe even when deleteWebhook returns 200 (rotation + direct stop)", async () => {
  let healthyHits = 0;
  const onlyGetMe503Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error_code: 503, description: "Service Unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });
  const goodServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        healthyHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 2, is_bot: true, first_name: "Hato2", username: "hato_good_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }
        }, 40);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await Promise.all([
    new Promise<void>((r) => onlyGetMe503Server.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => goodServer.listen(0, "127.0.0.1", () => r())),
  ]);
  const badPort = (onlyGetMe503Server.address() as AddressInfo).port;
  const goodPort = (goodServer.address() as AddressInfo).port;

  // 1) Rotation when deleteWebhook=200 and only getMe=503
  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [12345];
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.base_url = `http://127.0.0.1:${badPort}`;

  const adapter1 = new TelegramAdapter({
    config: cfg,
    botToken: "123:test-token",
    proxyRouter: new ScopedProxyRouter([]),
    onInboundMessage: async () => {},
  });

  try {
    await adapter1.start();
    await new Promise((r) => setTimeout(r, 120));
    const nextCfg = createDefaultHatoConfig();
    nextCfg.owner.channels.tg.user_ids = [12345];
    nextCfg.gateway.telegram.enabled = true;
    nextCfg.gateway.telegram.base_url = `http://127.0.0.1:${goodPort}`;
    adapter1.updateConfig(nextCfg);

    const deadline = Date.now() + 3000;
    while (healthyHits === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(healthyHits >= 1, "healthy endpoint should receive getMe after aborting 503 getMe");
  } finally {
    await adapter1.stop();
  }

  // 2) Direct stop() while getMe=503 and deleteWebhook=200 must resolve promptly
  const adapter2 = new TelegramAdapter({
    config: cfg,
    botToken: "123:test-token",
    proxyRouter: new ScopedProxyRouter([]),
    onInboundMessage: async () => {},
  });
  try {
    await adapter2.start();
    await new Promise((r) => setTimeout(r, 120));
    await Promise.race([
      adapter2.stop(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("stop() hung during 503 getMe")), 1500),
      ),
    ]);
  } finally {
    await adapter2.stop().catch(() => undefined);
    onlyGetMe503Server.close();
    goodServer.close();
  }
});

test("TelegramAdapter stop() overlapping with in-handler rotation prevents new Bot from polling after stop() returns", async () => {
  let oldUpdateDelivered = false;
  let newBotGetUpdatesAfterStop = 0;
  let newBotMessagesAfterStop = 0;
  let stopCompleted = false;

  const oldServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 1, is_bot: true, first_name: "Old", username: "old_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        if (!oldUpdateDelivered) {
          oldUpdateDelivered = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              result: [
                {
                  update_id: 1,
                  message: {
                    message_id: 1,
                    date: Math.floor(Date.now() / 1000),
                    chat: { id: 12345, type: "private" },
                    from: { id: 12345, is_bot: false, first_name: "Owner" },
                    text: "/rotate",
                  },
                },
              ],
            }),
          );
          return;
        }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }
        }, 120);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  const newServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 2, is_bot: true, first_name: "New", username: "new_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        if (stopCompleted) {
          newBotGetUpdatesAfterStop++;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 2,
                message: {
                  message_id: 2,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: 12345, type: "private" },
                  from: { id: 12345, is_bot: false, first_name: "Owner" },
                  text: "hello after stop",
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await Promise.all([
    new Promise<void>((r) => oldServer.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => newServer.listen(0, "127.0.0.1", () => r())),
  ]);
  const oldPort = (oldServer.address() as AddressInfo).port;
  const newPort = (newServer.address() as AddressInfo).port;

  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [12345];
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.base_url = `http://127.0.0.1:${oldPort}`;

  let adapter!: TelegramAdapter;
  let handlerEntered = false;
  try {
    adapter = new TelegramAdapter({
      config: cfg,
      botToken: "123:old-token",
      proxyRouter: new ScopedProxyRouter([]),
      onInboundMessage: async (msg) => {
        if (msg.text === "/rotate") {
          handlerEntered = true;
          const rotatedCfg = createDefaultHatoConfig();
          rotatedCfg.owner.channels.tg.user_ids = [12345];
          rotatedCfg.gateway.telegram.enabled = true;
          rotatedCfg.gateway.telegram.base_url = `http://127.0.0.1:${newPort}`;
          adapter.updateConfig(rotatedCfg);
          await new Promise((r) => setTimeout(r, 80));
          return;
        }
        if (stopCompleted) {
          newBotMessagesAfterStop++;
        }
      },
    });
    await adapter.start();
    const deadline = Date.now() + 3000;
    while (!handlerEntered && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(handlerEntered, true);
    await adapter.stop();
    stopCompleted = true;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(newBotMessagesAfterStop, 0);
    assert.equal(newBotGetUpdatesAfterStop, 0);
  } finally {
    await adapter?.stop().catch(() => undefined);
    oldServer.close();
    newServer.close();
  }
});

test("TelegramAdapter normal stop() confirms last processed update offset so /reload is not re-executed on restart", async () => {
  let confirmedOffset = 0;
  let reloadCount = 0;
  const pendingUpdates = [
    {
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 12345, type: "private" },
        from: { id: 12345, is_bot: false, first_name: "Owner" },
        text: "/reload",
      },
    },
  ];

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 1, is_bot: true, first_name: "Hato", username: "hato_ack_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        let offset = 0;
        let timeoutSec = 0;
        try {
          const parsed = JSON.parse(body || "{}") as { offset?: number; timeout?: number };
          offset = typeof parsed.offset === "number" ? parsed.offset : 0;
          timeoutSec = typeof parsed.timeout === "number" ? parsed.timeout : 0;
        } catch {
          // ignore
        }
        if (offset > confirmedOffset) {
          confirmedOffset = offset;
        }
        const available = pendingUpdates.filter((u) => u.update_id >= confirmedOffset);
        if (available.length > 0 || timeoutSec === 0) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: available }));
          return;
        }
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }
        }, 400);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [12345];
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.base_url = `http://127.0.0.1:${port}`;

  const adapter1 = new TelegramAdapter({
    config: cfg,
    botToken: "123:test-token",
    proxyRouter: new ScopedProxyRouter([]),
    onInboundMessage: async (msg) => {
      if (msg.text === "/reload") reloadCount++;
    },
  });
  try {
    await adapter1.start();
    const deadline = Date.now() + 3000;
    while (reloadCount === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(reloadCount, 1);
    await new Promise((r) => setTimeout(r, 40));
    await adapter1.stop();
    assert.ok(confirmedOffset >= 2, `expected final offset >= 2, got ${confirmedOffset}`);

    const adapter2 = new TelegramAdapter({
      config: cfg,
      botToken: "123:test-token",
      proxyRouter: new ScopedProxyRouter([]),
      onInboundMessage: async (msg) => {
        if (msg.text === "/reload") reloadCount++;
      },
    });
    try {
      await adapter2.start();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(reloadCount, 1);
    } finally {
      await adapter2.stop();
    }
  } finally {
    await adapter1.stop().catch(() => undefined);
    server.close();
  }
});

test("AcpSessionConnection.loadSession preserves replayed toolCall metadata for permission requests and bare toolCallId pauses", async () => {
  const root = mkdtempSync(join(tmpdir(), "hato-acp-replay-"));
  const agentScript = join(root, "replay-agent.mjs");
  writeFileSync(
    agentScript,
    [
      'import { createInterface } from "node:readline";',
      'const rl = createInterface({ input: process.stdin });',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true }, agentInfo: { name: "replay-agent", version: "1.0.0" } } });',
      '  } else if (msg.method === "session/load") {',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-replayed", kind: "execute", name: "shell", title: "git push origin main", locations: [{ path: "/repo/main.ts" }], rawInput: { command: "git push origin main" } } } });',
      '    setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: {} }), 25);',
      '  } else if (msg.method === "session/prompt") {',
      '    send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: "tc-replayed" }, options: [{ optionId: "allow-once", name: "Allow Once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject Once", kind: "reject_once" }] } });',
      '  } else if (msg.id === "perm-1") {',
      '    send({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });',
      '  }',
      '});',
    ].join("\n"),
    "utf8",
  );

  let seenToolCall: Record<string, unknown> | undefined;
  const conn = new AcpSessionConnection({
    command: process.execPath,
    args: [agentScript],
    cwd: root,
    env: { ...process.env },
    callbacks: {
      onPermissionRequest: (req) => {
        seenToolCall = req.toolCall as unknown as Record<string, unknown>;
        return { outcome: { outcome: "selected", optionId: "allow-once" } };
      },
    },
  });

  try {
    await conn.initialize(5000);
    await conn.loadSession({ sessionId: "sess-replay-1", cwd: root, mcpServers: [] });
    await conn.prompt("continue", 5000);
    assert.ok(seenToolCall, "permission callback should have been invoked");
    assert.equal(seenToolCall.name, "shell");
    assert.equal(seenToolCall.title, "git push origin main");
    assert.deepEqual(seenToolCall.locations, [{ path: "/repo/main.ts" }]);
    assert.deepEqual(seenToolCall.rawInput, { command: "git push origin main" });
  } finally {
    await conn.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }

  // Missing identifying info under auto_safe must require confirmation instead of auto-allowing
  const bareDecision = evaluateAcpPermissionRequest({
    request: {
      sessionId: "s1",
      toolCall: { toolCallId: "tc-bare-only" },
      options: [
        { optionId: "allow-once", name: "Allow Once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject Once", kind: "reject_once" },
      ],
    },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
  });
  assert.ok(bareDecision.confirmRequired);
  assert.deepEqual(bareDecision.response, {
    outcome: { outcome: "selected", optionId: "reject-once" },
  });
});

test("evaluateAcpPermissionRequest matches confirm_before on untruncated locations, rawInput, and content", () => {
  const options = [
    { optionId: "allow-once", name: "Allow Once", kind: "allow_once" as const },
    { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
  ];

  // 1) 8 locations: rule matches the 8th target beyond the 6-item display summary
  const manyLocRes = evaluateAcpPermissionRequest({
    request: {
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-loc",
        kind: "edit",
        title: "batch edit",
        locations: [
          { path: "a1.ts" },
          { path: "a2.ts" },
          { path: "a3.ts" },
          { path: "a4.ts" },
          { path: "a5.ts" },
          { path: "a6.ts" },
          { path: "a7.ts" },
          { path: "prod/secrets/credentials.json" },
        ],
      } as any,
      options,
    },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["credentials.json"],
  });
  assert.ok(manyLocRes.confirmRequired);

  // 2) Long rawInput: rule appears after char 250 (beyond 180-char display slice)
  const longCmd = `echo ${"x".repeat(250)} && rm -rf /tmp/prod-data`;
  const longInputRes = evaluateAcpPermissionRequest({
    request: {
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-raw",
        kind: "execute",
        title: "run script",
        rawInput: { command: longCmd },
      },
      options,
    },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["rm -rf"],
  });
  assert.ok(longInputRes.confirmRequired);

  // 3) 5 content entries + long newText: rule appears in 5th entry beyond 4-item / 80-char summary
  const longContentRes = evaluateAcpPermissionRequest({
    request: {
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-content",
        kind: "edit",
        title: "patch files",
        content: [
          { type: "diff", path: "f1.ts", newText: "const a = 1;" },
          { type: "diff", path: "f2.ts", newText: "const b = 2;" },
          { type: "diff", path: "f3.ts", newText: "const c = 3;" },
          { type: "diff", path: "f4.ts", newText: "const d = 4;" },
          { type: "diff", path: "f5.ts", newText: `${"y".repeat(200)} DROP TABLE users;` },
        ],
      } as any,
      options,
    },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["DROP TABLE"],
  });
  assert.ok(longContentRes.confirmRequired);
});

test("mergeAcpToolCall clears stale locations/content when explicitly replaced with [] or null", () => {
  const initial = {
    toolCallId: "tc-clear",
    kind: "edit",
    title: "edit file",
    locations: [{ path: "/repo/sensitive.env" }],
    content: [{ type: "diff", path: "/repo/sensitive.env", newText: "SECRET=1" }],
  };

  // Omitted fields keep existing values
  const omitted = mergeAcpToolCall(initial, { toolCallId: "tc-clear", status: "in_progress" });
  assert.deepEqual(omitted.locations, initial.locations);
  assert.deepEqual(omitted.content, initial.content);

  // Explicit empty arrays replace previous arrays
  const clearedByEmpty = mergeAcpToolCall(initial, {
    toolCallId: "tc-clear",
    locations: [],
    content: [],
  });
  assert.deepEqual(clearedByEmpty.locations, []);
  assert.deepEqual(clearedByEmpty.content, []);

  // Explicit null deletes fields
  const clearedByNull = mergeAcpToolCall(initial, {
    toolCallId: "tc-clear",
    locations: null,
    content: null,
  });
  assert.equal("locations" in clearedByNull, false);
  assert.equal("content" in clearedByNull, false);

  // Confirmation rule on old target no longer triggers after clearing
  const decision = evaluateAcpPermissionRequest({
    request: {
      sessionId: "s1",
      toolCall: clearedByEmpty as any,
      options: [{ optionId: "allow-once", name: "Allow Once", kind: "allow_once" }],
    },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: ["sensitive.env"],
  });
  assert.equal(decision.confirmRequired, undefined);
});

test("shared workspace deliver_files prompt, git diff isolation, and timeout precedence", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-shared-p2-"));
  try {
    // 1) buildWorkerStartPrompt instructs explicit artifact registration when shared + deliver_files
    const prompt = buildWorkerStartPrompt({
      ticket: {
        ticketId: "t_shared_1",
        contextId: "ctx_1",
        briefTitle: "生成报告",
      } as any,
      mandate: {
        workspace_dir: root,
        workspace_mode: "host_repo",
        is_host_repo: true,
        execution_mode: "isolated",
        deliver_files: true,
        confirm_before: [],
        skills: [],
        allowed_mcp_servers: [],
        network: "egress",
        timeout_ms: 60_000,
      } as any,
      stagedSkillsDir: null,
      skillNames: [],
      runEpoch: 123456,
    });
    assert.match(prompt, /artifacts/);
    assert.match(prompt, /_hato_result\.t_shared_1\.json/);

    // Fenced JSON output delivers artifact in shared workspace
    writeFileSync(join(root, "report.md"), "# Report\n", "utf8");
    const fencedRes = normalizeExternalCliResult({
      ticketId: "t_shared_1",
      workspaceDir: root,
      isHostRepo: true,
      isSharedWorkspace: true,
      exitCode: 0,
      signal: null,
      finalText:
        "```json\n" +
        JSON.stringify({
          ticket_id: "t_shared_1",
          status: "done",
          narration_hint: "报告已生成",
          artifacts: [{ path: "report.md" }],
        }) +
        "\n```",
      stderrText: "",
    });
    assert.equal(fencedRes.status, "done");
    assert.equal(fencedRes.artifacts.length, 1);
    assert.equal(fencedRes.artifacts[0]?.filename, "report.md");

    // 2) Pre-existing git diff in shared host_repo must NOT turn a question into done
    const repoDir = join(root, "repo");
    mkdirSync(repoDir);
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "tracked.txt"), "v1\n", "utf8");
    execFileSync("git", ["add", "tracked.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    // Unrelated pre-existing modification
    writeFileSync(join(repoDir, "tracked.txt"), "v2 unrelated\n", "utf8");

    const questionRes = normalizeExternalCliResult({
      ticketId: "t_shared_q",
      workspaceDir: repoDir,
      isHostRepo: true,
      isSharedWorkspace: true,
      exitCode: 0,
      signal: null,
      finalText: "请问你需要 Markdown 还是 CSV 格式？",
      stderrText: "",
    });
    assert.equal(questionRes.status, "needs_input");
    assert.equal(questionRes.verbatim_blocks.length, 0);

    // 3) Host timedOut=true overrides worker self-reported needs_input / awaiting_confirm
    const timedOutFinalJson = normalizeExternalCliResult({
      ticketId: "t_to_json",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      timedOut: true,
      finalText: JSON.stringify({
        ticket_id: "t_to_json",
        status: "needs_input",
        narration_hint: "需要更多信息",
        question: "请确认？",
      }),
      stderrText: "",
    });
    assert.equal(timedOutFinalJson.status, "failed");

    writeFileSync(
      join(root, "_hato_result.t_to_file.json"),
      JSON.stringify({
        ticket_id: "t_to_file",
        status: "awaiting_confirm",
        narration_hint: "请确认",
        confirm_action: "rm",
      }),
      "utf8",
    );
    const timedOutFile = normalizeExternalCliResult({
      ticketId: "t_to_file",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      timedOut: true,
      finalText: "",
      stderrText: "",
    });
    assert.equal(timedOutFile.status, "failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TelegramAdapter stops dispatching remaining updates in same batch after stop() so /new runs once after restart", async () => {
  let confirmedOffset = 0;
  let reloadCount = 0;
  let newCount = 0;
  let batchServed = false;
  const updates = [
    {
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 12345, type: "private" },
        from: { id: 12345, is_bot: false, first_name: "Owner" },
        text: "/reload",
      },
    },
    {
      update_id: 2,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 12345, type: "private" },
        from: { id: 12345, is_bot: false, first_name: "Owner" },
        text: "/new",
      },
    },
  ];

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      if (req.url?.includes("/getMe")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 1, is_bot: true, first_name: "Hato", username: "hato_batch_bot" },
          }),
        );
        return;
      }
      if (req.url?.includes("/getUpdates")) {
        let offset = 0;
        let timeoutSec = 0;
        try {
          const parsed = JSON.parse(body || "{}") as { offset?: number; timeout?: number };
          offset = typeof parsed.offset === "number" ? parsed.offset : 0;
          timeoutSec = typeof parsed.timeout === "number" ? parsed.timeout : 0;
        } catch {
          // ignore
        }
        if (offset > confirmedOffset) {
          confirmedOffset = offset;
        }
        const available = updates.filter((u) => u.update_id >= confirmedOffset);
        if (available.length > 0) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: available }));
          return;
        }
        if (timeoutSec === 0) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: [] }));
          return;
        }
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: [] }));
          }
        }, 400);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  const cfg = createDefaultHatoConfig();
  cfg.owner.channels.tg.user_ids = [12345];
  cfg.gateway.telegram.enabled = true;
  cfg.gateway.telegram.base_url = `http://127.0.0.1:${port}`;

  let adapter1!: TelegramAdapter;
  try {
    adapter1 = new TelegramAdapter({
      config: cfg,
      botToken: "123:test-token",
      proxyRouter: new ScopedProxyRouter([]),
      onInboundMessage: async (msg) => {
        if (msg.text === "/reload") {
          reloadCount++;
          await adapter1.stop();
          return;
        }
        if (msg.text === "/new") {
          newCount++;
        }
      },
    });
    await adapter1.start();
    const d1 = Date.now() + 3000;
    while (reloadCount === 0 && Date.now() < d1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(reloadCount, 1);
    await new Promise((r) => setTimeout(r, 80));
    await adapter1.stop();
    assert.equal(newCount, 0, "/new in same batch after stop() must not be dispatched");
    assert.equal(confirmedOffset, 2, "grammY stop() confirms up to update 1 (offset=2)");

    const adapter2 = new TelegramAdapter({
      config: cfg,
      botToken: "123:test-token",
      proxyRouter: new ScopedProxyRouter([]),
      onInboundMessage: async (msg) => {
        if (msg.text === "/reload") reloadCount++;
        if (msg.text === "/new") newCount++;
      },
    });
    try {
      await adapter2.start();
      const d2 = Date.now() + 3000;
      while (newCount === 0 && Date.now() < d2) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(reloadCount, 1);
      assert.equal(newCount, 1, "/new should execute exactly once after restart");
    } finally {
      await adapter2.stop();
    }
  } finally {
    await adapter1?.stop().catch(() => undefined);
    server.close();
  }
});

test("mergeAcpToolCall preserves known name/kind/rawInput when incremental update sends null (ACP v1)", () => {
  const initial = {
    toolCallId: "tc-mcp-1",
    name: "mcp__db__drop_table",
    kind: "execute",
    title: "Drop table",
    rawInput: { sql: "DROP TABLE users;" },
    locations: [{ path: "/repo/db.sql" }],
    content: [{ type: "diff", path: "/repo/db.sql", text: "DROP TABLE users;" }],
  };

  const patched = mergeAcpToolCall(initial, {
    toolCallId: "tc-mcp-1",
    name: null,
    kind: null,
    title: "Run DB step",
    rawInput: null,
  });

  assert.equal(patched.name, "mcp__db__drop_table");
  assert.equal(patched.kind, "execute");
  assert.equal(patched.title, "Run DB step");
  assert.deepEqual(patched.rawInput, { sql: "DROP TABLE users;" });

  const decision = evaluateAcpPermissionRequest({
    request: {
      sessionId: "s1",
      toolCall: patched as any,
      options: [
        { optionId: "allow-once", name: "Allow Once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject Once", kind: "reject_once" },
      ],
    },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
    workerMcpPolicies: [
      { name: "db", allowedTools: [], deniedTools: ["drop_table"], confirmTools: [] },
    ],
  });
  assert.match(decision.deniedReason ?? "", /denied_tools/);

  // locations: [] and content: [] still explicitly clear collections
  const cleared = mergeAcpToolCall(patched, {
    toolCallId: "tc-mcp-1",
    locations: [],
    content: [],
  });
  assert.deepEqual(cleared.locations, []);
  assert.deepEqual(cleared.content, []);
});

test("evaluateAcpPermissionRequest binds incomplete toolCall confirmation keys to sessionId and toolCallId", () => {
  const options = [
    { optionId: "allow-once", name: "Allow Once", kind: "allow_once" as const },
    { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
  ];

  const reqS1Tc1 = {
    sessionId: "s1",
    toolCall: { toolCallId: "tc-1" },
    options,
  };
  const reqS1Tc2 = {
    sessionId: "s1",
    toolCall: { toolCallId: "tc-2" },
    options,
  };
  const reqS2Tc1 = {
    sessionId: "s2",
    toolCall: { toolCallId: "tc-1" },
    options,
  };

  const d1 = evaluateAcpPermissionRequest({
    request: reqS1Tc1,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
  });
  const d2 = evaluateAcpPermissionRequest({
    request: reqS1Tc2,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
  });
  const d3 = evaluateAcpPermissionRequest({
    request: reqS2Tc1,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
  });

  assert.ok(d1.confirmRequired);
  assert.ok(d2.confirmRequired);
  assert.ok(d3.confirmRequired);
  assert.notEqual(d1.confirmRequired.key, d2.confirmRequired.key);
  assert.notEqual(d1.confirmRequired.key, d3.confirmRequired.key);

  const approvedOnlyS1Tc1 = new Set([d1.confirmRequired.key]);

  // Approving s1/tc-1 must NOT allow s1/tc-2 or s2/tc-1
  const tryTc2 = evaluateAcpPermissionRequest({
    request: reqS1Tc2,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
    approvedConfirmKeys: approvedOnlyS1Tc1,
  });
  assert.ok(tryTc2.confirmRequired);

  const tryS2 = evaluateAcpPermissionRequest({
    request: reqS2Tc1,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
    approvedConfirmKeys: approvedOnlyS1Tc1,
  });
  assert.ok(tryS2.confirmRequired);

  // Approving s1/tc-1 DOES allow s1/tc-1
  const allowTc1 = evaluateAcpPermissionRequest({
    request: reqS1Tc1,
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
    approvedConfirmKeys: approvedOnlyS1Tc1,
  });
  assert.equal(allowTc1.confirmRequired, undefined);
  assert.deepEqual(allowTc1.response, {
    outcome: { outcome: "selected", optionId: "allow-once" },
  });

  // Missing toolCallId on bare request is rejected outright
  const missingId = evaluateAcpPermissionRequest({
    request: { sessionId: "s1", toolCall: { toolCallId: "" }, options },
    permissionPreset: "auto_safe",
    executionMode: "isolated",
    confirmBefore: [],
  });
  assert.equal(missingId.confirmRequired, undefined);
  assert.ok(missingId.deniedReason);
});

test("ExternalCliRunner delivers shared-workspace artifacts registered on resume after needs_input", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-shared-resume-"));
  const workspaceDir = join(tempRoot, "host-repo");
  mkdirSync(workspaceDir, { recursive: true });
  const agentScript = join(tempRoot, "shared-resume-agent.mjs");
  writeFileSync(
    agentScript,
    [
      'import { createInterface } from "node:readline";',
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const rl = createInterface({ input: process.stdin });',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'let cwd = process.cwd();',
      'let manifestName = "";',
      'let turn = 0;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true }, agentInfo: { name: "shared-resume-agent", version: "1.0.0" } } });',
      '  } else if (msg.method === "session/new") {',
      '    cwd = msg.params.cwd || cwd;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-shared-1" } });',
      '  } else if (msg.method === "session/prompt") {',
      '    turn++;',
      '    const promptText = (msg.params.prompt || []).map((p) => p.text || "").join("");',
      '    if (turn === 1) {',
      '      const m = promptText.match(/(_hato_result\\.[^`\\s]+\\.json)/);',
      '      manifestName = m ? m[1] : "";',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "请问需要什么格式？" } } } });',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '    } else {',
      '      writeFileSync(join(cwd, "report.md"), "# Shared Report\\n", "utf8");',
      '      if (manifestName) {',
      '        writeFileSync(join(cwd, manifestName), JSON.stringify({ ticket_id: "tk-shared-resume-1", status: "done", narration_hint: "已生成报告", artifacts: [{ path: "report.md" }] }), "utf8");',
      '      }',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "已按要求生成 report.md" } } } });',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '    }',
      '  }',
      '});',
    ].join("\n"),
    "utf8",
  );

  const config = createDefaultHatoConfig();
  config.paths.workspaces_dir = join(tempRoot, "workspaces");
  config.paths.sqlite = join(tempRoot, "hato.db");
  config.worker.external_cli.claude_code = {
    enabled: true,
    command: process.execPath,
    acp_args: [agentScript],
  };

  const runner = new ExternalCliRunner({
    getHatoConfig: () => config,
    getMcpConfig: () => ({ servers: {} }),
    proxyRouter: new ScopedProxyRouter([]),
    verifyBackendCapabilities: async () => ({ ok: true }),
  });

  const ticket = {
    ticketId: "tk-shared-resume-1",
    canonicalUserId: "user-1",
    backend: "claude-code" as const,
    briefTitle: "共享仓库生成报告",
    contextId: "ctx-1",
    externalSessionId: null,
  };
  const mandate = {
    workspace_mode: "host_repo" as const,
    workspace_dir: workspaceDir,
    is_host_repo: true,
    execution_mode: "isolated" as const,
    deliver_files: true,
    network: "none" as const,
    timeout_ms: 10_000,
    skills: [],
    allowed_mcp_servers: [],
    confirm_before: [],
  };

  try {
    const first = await runner.execute(ticket, mandate);
    assert.equal(first.status, "needs_input");

    const second = await runner.resume(ticket, mandate, "请生成 Markdown 格式");
    assert.equal(second.status, "done");
    assert.equal(second.artifacts.length, 1);
    assert.equal(second.artifacts[0]?.filename, "report.md");
  } finally {
    await runner.abortAll();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("result-normalizer prioritizes timedOut over confirmRequired and preserves ordinary JSON answers", () => {
  const root = mkdtempSync(join(tmpdir(), "hato-norm-p2-"));
  try {
    // 1) Host timedOut takes precedence over host-recorded confirmRequired
    const timedOutWithConfirm = normalizeExternalCliResult({
      ticketId: "t_to_confirm",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      timedOut: true,
      confirmRequired: { key: "rule:git push:abc", reason: "命中高危确认规则" },
      finalText: "",
      stderrText: "",
    });
    assert.equal(timedOutWithConfirm.status, "failed");
    assert.deepEqual(timedOutWithConfirm.caveats, ["执行超时被中止"]);
    assert.equal(timedOutWithConfirm.confirm_key, undefined);

    // 2) Ordinary business JSON (fenced or raw, with or without status) must NOT be treated as WorkerResult
    const fencedBusinessJson = "```json\n" + JSON.stringify({ weekly_total: 42 }) + "\n```";
    const resFenced = normalizeExternalCliResult({
      ticketId: "t_json_1",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: fencedBusinessJson,
      stderrText: "",
    });
    assert.equal(resFenced.status, "done");
    assert.match(resFenced.narration_hint, /weekly_total/);
    assert.equal(resFenced.verbatim_blocks.length, 1);
    assert.match(resFenced.verbatim_blocks[0]?.content ?? "", /weekly_total/);

    const rawBusinessJson = JSON.stringify({ status: "done", weekly_total: 99 });
    const resRawWithStatus = normalizeExternalCliResult({
      ticketId: "t_json_2",
      workspaceDir: root,
      isHostRepo: false,
      exitCode: 0,
      signal: null,
      finalText: rawBusinessJson,
      stderrText: "",
    });
    assert.equal(resRawWithStatus.status, "done");
    assert.match(resRawWithStatus.narration_hint, /weekly_total/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
