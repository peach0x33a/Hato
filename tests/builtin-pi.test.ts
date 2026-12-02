import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { workerActivityHub } from "../src/worker/activity-stream.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import type { WorkerMandate } from "../src/dispatch/schema.js";
import { writeHatoConfig } from "../src/config/store.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { BuiltinPiRunner, foldStaleWorkerToolOutputs } from "../src/worker/builtin-pi.js";

function setupBuiltinPiHarness(tempDir: string) {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "faux-worker-1", name: "Faux Worker" }],
    tokensPerSecond: 10000,
  });

  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const cfg = createDefaultHatoConfig();
  cfg.owner.timezone = "Asia/Shanghai";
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
  const proxyRouter = new ScopedProxyRouter([]);
  const backend = new BuiltinPiRunner({
    getHatoConfig: () => cfg,
    getMcpConfig: () => ({ mcpServers: {} }),
    modelRegistry,
    proxyRouter,
    repo,
  });

  return { faux, cfg, dbHandle, repo, backend };
}

test("isolated builtin worker offers workspace editing without host shell or script registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-builtin-isolation-"));
  const { faux, dbHandle, repo, backend } = setupBuiltinPiHarness(dir);
  try {
    const id = "t_tool_surface";
    repo.createTicket({ id, canonicalUserId: "owner", status: "running", backend: "builtin-pi", briefTitle: "edit", originChannel: "web" });
    let names: string[] = [];
    faux.setResponses([
      (ctx) => {
        names = [...(ctx.tools ?? []), ...ctx.messages.flatMap((msg) =>
          msg.role === "system" ? msg.toolsAdded ?? [] : [],
        )].map((tool) => tool.name);
        return fauxAssistantMessage([fauxToolCall("finish_task", { status: "done", narration_hint: "observed" })], { stopReason: "toolUse" });
      },
      () => fauxAssistantMessage("done"),
    ]);
    await backend.execute(
      { ticketId: id, canonicalUserId: "owner", backend: "builtin-pi", briefTitle: "edit", contextId: "ctx_tools", externalSessionId: null },
      { workspace_dir: dir, workspace_mode: "isolated", is_host_repo: false, network: "none", skills: [], allowed_mcp_servers: [], confirm_before: [], timeout_ms: 5_000 },
    );
    assert.ok(names.includes("write_file"));
    assert.ok(names.includes("read_file"));
    for (const name of ["run_command", "register_script", "image_gen"]) assert.ok(!names.includes(name), name);
  } finally {
    dbHandle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BuiltinPiBackend register_script surfaces owner timezone and manage_scripts supports list/pause/reschedule/delete in vm_unrestricted", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-pi-scripts-"));
  const { faux, dbHandle, repo, backend } = setupBuiltinPiHarness(tempDir);
  try {
    const workdir = join(tempDir, "workspaces", "t_scripts");
    const scriptPath = join(workdir, "morning.py");
    repo.createTicket({
      id: "t_scripts",
      canonicalUserId: "owner",
      status: "running",
      backend: "builtin-pi",
      briefTitle: "脚本管理测试",
      originChannel: "qq",
    });

    const mandate: WorkerMandate = {
      ticket_id: "t_scripts",
      execution_mode: "vm_unrestricted",
      workspace_mode: "shared_host",
      workspace_dir: workdir,
      network: "none",
      skills: [],
      allowed_mcp_servers: [],
      confirm_before: [],
      timeout_ms: 60_000,
    };

    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("write_file", { path: "morning.py", content: "print('hi')\n" }),
            fauxToolCall("register_script", {
              name: "晨报",
              script_path: scriptPath,
              cron_expr: "0 7 * * *",
            }),
          ],
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        const regResultText = JSON.stringify(ctx.messages);
        assert.equal(regResultText.includes("Asia/Shanghai"), true);
        const created = repo.listScripts(10)[0]!;
        assert.ok(created);
        return fauxAssistantMessage(
          [
            fauxToolCall("manage_scripts", { action: "list" }),
            fauxToolCall("manage_scripts", { action: "pause", script_id: created.id }),
            fauxToolCall("manage_scripts", {
              action: "reschedule",
              script_id: created.id,
              cron_expr: "30 8 * * *",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      () => {
        const updated = repo.listScripts(10)[0]!;
        assert.equal(updated.enabled, false);
        assert.equal(updated.cronExpr, "30 8 * * *");
        return fauxAssistantMessage([
          fauxToolCall("manage_scripts", { action: "reschedule", script_id: updated.id, cron_expr: "0 0 31 2 *" }),
          fauxToolCall("register_script", { name: "invalid", script_path: scriptPath, cron_expr: "0 0 31 2 *" }),
        ], { stopReason: "toolUse" });
      },
      () => {
        const [updated, ...other] = repo.listScripts(10);
        assert.equal(other.length, 0);
        assert.equal(updated?.cronExpr, "30 8 * * *");
        return fauxAssistantMessage(
          [fauxToolCall("manage_scripts", { action: "delete", script_id: updated!.id })],
          { stopReason: "toolUse" },
        );
      },
      () => {
        assert.equal(repo.listScripts(10).length, 0);
        return fauxAssistantMessage(
          [
            fauxToolCall("finish_task", {
              status: "done",
              narration_hint: "已完成脚本注册与管理测试",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      () => fauxAssistantMessage("done"),
    ]);

    const res = await backend.execute(
      {
        ticketId: "t_scripts",
        canonicalUserId: "owner",
        briefTitle: "脚本管理测试",
        originChannel: "qq",
        contextId: "ctx_t_scripts",
      },
      mandate,
    );
    assert.equal(res.status, "done");
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("BuiltinPiBackend manage_scripts requires confirmation in isolated mode", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-pi-confirm-"));
  const { faux, dbHandle, repo, backend } = setupBuiltinPiHarness(tempDir);
  try {
    const existing = repo.registerScript({
      ticketId: "t_old",
      name: "旧脚本",
      scriptPath: "/tmp/old.py",
      cronExpr: "0 9 * * *",
      notifyChannel: "qq",
    });
    repo.createTicket({
      id: "t_iso",
      canonicalUserId: "owner",
      status: "running",
      backend: "builtin-pi",
      briefTitle: "停用旧脚本",
      originChannel: "qq",
    });

    const mandate: WorkerMandate = {
      ticket_id: "t_iso",
      execution_mode: "isolated",
      workspace_mode: "isolated",
      workspace_dir: join(tempDir, "workspaces", "t_iso"),
      network: "none",
      skills: [],
      allowed_mcp_servers: [],
      confirm_before: [],
      timeout_ms: 60_000,
    };

    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall("manage_scripts", { action: "pause", script_id: existing.id })],
          { stopReason: "toolUse" },
        ),
    ]);

    const paused = await backend.execute(
      {
        ticketId: "t_iso",
        canonicalUserId: "owner",
        briefTitle: "停用旧脚本",
        originChannel: "qq",
        contextId: "ctx_t_iso",
      },
      mandate,
    );
    assert.equal(paused.status, "awaiting_confirm");
    assert.equal(repo.listScripts(10)[0]?.enabled, true);

    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall("manage_scripts", { action: "pause", script_id: existing.id })],
          { stopReason: "toolUse" },
        ),
      () =>
        fauxAssistantMessage(
          [fauxToolCall("finish_task", { status: "done", narration_hint: "已暂停旧脚本" })],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("done"),
    ]);

    const resumed = await backend.resume(
      {
        ticketId: "t_iso",
        canonicalUserId: "owner",
        briefTitle: "停用旧脚本",
        originChannel: "qq",
        contextId: "ctx_t_iso",
      },
      mandate,
      "确认",
    );
    assert.equal(resumed.status, "done");
    assert.equal(repo.listScripts(10)[0]?.enabled, false);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("foldStaleWorkerToolOutputs folds older large toolResult outputs while keeping recent 6 intact", () => {
  const bigText = "A".repeat(1200) + "MIDDLE" + "Z".repeat(1200);
  const messages = Array.from({ length: 8 }, (_, idx) => ({
    role: "toolResult" as const,
    toolCallId: `call_${idx}`,
    toolName: "run_command",
    content: [{ type: "text" as const, text: bigText }],
    isError: false,
    timestamp: 1000 + idx,
  }));

  const folded = foldStaleWorkerToolOutputs(messages, 6, 1600);
  assert.equal(folded.length, 8);

  // Oldest 2 should be folded
  for (const idx of [0, 1]) {
    const part = folded[idx]!.content[0] as { type: "text"; text: string };
    assert.ok(part.text.includes("历史工具输出已折叠"));
    assert.ok(part.text.startsWith("A".repeat(800)));
    assert.ok(part.text.endsWith("Z".repeat(600)));
  }

  // Recent 6 should remain verbatim
  for (let idx = 2; idx < 8; idx++) {
    const part = folded[idx]!.content[0] as { type: "text"; text: string };
    assert.equal(part.text, bigText);
  }

  // Original array must not be mutated
  assert.equal((messages[0]!.content[0] as { type: "text"; text: string }).text, bigText);
});

test("BuiltinPiRunner emits live workerActivityHub progress while paused and resets failed attempt text on mid-stream retry", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-builtin-pi-live-"));
  const { cfg, dbHandle, repo } = setupBuiltinPiHarness(tempDir);
  cfg.llm = {
    retry: {
      max_retries: 2,
      initial_delay_ms: 1,
      backoff_multiplier: 1,
      max_delay_ms: 10,
      jitter: false,
      notify_after_retry: 0,
    },
  };
  try {
    const workdir = join(tempDir, "workspaces", "t_live");
    repo.createTicket({
      id: "t_live",
      canonicalUserId: "owner",
      status: "running",
      backend: "builtin-pi",
      briefTitle: "实时进度测试",
      originChannel: "qq",
    });

    const modelsTomlPath = join(tempDir, "models.toml");
    const faux = fauxProvider({
      api: "hato-faux-api",
      provider: "faux-provider",
      models: [{ id: "faux-worker-1", name: "Faux Worker" }],
      tokensPerSecond: 10000,
    });
    const modelRegistry = new ModelRegistry(modelsTomlPath, repo, {
      extraProviders: [faux.provider],
    });

    let calls = 0;
    let releaseAttempt2Done!: () => void;
    const attempt2Paused = new Promise<void>((resolve) => {
      releaseAttempt2Done = resolve;
    });
    let attempt2FirstDelta!: () => void;
    const waitAttempt2FirstDelta = new Promise<void>((resolve) => {
      attempt2FirstDelta = resolve;
    });

    const makePartial = (extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
      role: "assistant",
      content: [],
      api: "hato-faux-api",
      provider: "faux-provider",
      model: "faux-worker-1",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
      ...extra,
    });

    (modelRegistry.models as unknown as { streamSimple: () => ReturnType<typeof createAssistantMessageEventStream> }).streamSimple =
      () => {
        calls++;
        const s = createAssistantMessageEventStream();
        void (async () => {
          const partial = makePartial();
          s.push({ type: "start", partial });
          if (calls === 1) {
            s.push({ type: "text_start", contentIndex: 0, partial });
            s.push({ type: "text_delta", contentIndex: 0, delta: "STALE_ATTEMPT_1_", partial });
            s.push({
              type: "error",
              reason: "error",
              error: makePartial({ stopReason: "error", errorMessage: "503 Service Unavailable" }),
            });
            s.end();
            return;
          }

          const finishCall = {
            type: "toolCall" as const,
            id: "tc_finish",
            name: "finish_task",
            arguments: {
              status: "done",
              narration_hint: "completed cleanly",
            },
          };
          const okMsg = makePartial({
            stopReason: "toolUse",
            content: [{ type: "text", text: "CLEAN_ATTEMPT_2" }, finishCall],
          });
          s.push({ type: "text_start", contentIndex: 0, partial: okMsg });
          s.push({ type: "text_delta", contentIndex: 0, delta: "CLEAN_ATTEMPT_2", partial: okMsg });
          attempt2FirstDelta();
          await attempt2Paused;
          s.push({ type: "text_end", contentIndex: 0, content: "CLEAN_ATTEMPT_2", partial: okMsg });
          s.push({ type: "toolcall_start", contentIndex: 1, partial: okMsg });
          s.push({ type: "toolcall_end", contentIndex: 1, toolCall: finishCall, partial: okMsg });
          s.push({ type: "done", reason: "toolUse", message: okMsg });
          s.end();
        })();
        return s;
      };

    const backend = new BuiltinPiRunner({
      getHatoConfig: () => cfg,
      getMcpConfig: () => ({ mcpServers: {} }),
      modelRegistry,
      proxyRouter: new ScopedProxyRouter([]),
      repo,
    });

    const mandate: WorkerMandate = {
      ticket_id: "t_live",
      execution_mode: "workspace_sandboxed",
      workspace_mode: "shared_host",
      workspace_dir: workdir,
      skills: [],
      mcp_servers: [],
      required_secrets: [],
      timeout_ms: 15_000,
      goal: "test live progress",
      constraints: [],
      acceptance_criteria: [],
    };

    const execPromise = backend.execute(
      {
        ticketId: "t_live",
        contextId: "ctx_live",
        canonicalUserId: "owner",
        originChannel: "qq",
        briefTitle: "实时进度测试",
      },
      mandate,
    );

    await waitAttempt2FirstDelta;
    // Allow microtasks to flush onAttemptDelta -> workerActivityHub.upsert
    await new Promise((r) => setTimeout(r, 15));

    // Assert WHILE PAUSED before attempt 2 emits `done`:
    const liveItems = workerActivityHub.getItems("t_live");
    const assistantItem = liveItems.find((i) => i.kind === "assistant");
    assert.ok(assistantItem, "expected live assistant progress item while paused");
    assert.equal(assistantItem.text, "CLEAN_ATTEMPT_2");
    assert.equal(assistantItem.state, "running");

    releaseAttempt2Done();
    const res = await execPromise;
    assert.equal(res.status, "done");
    assert.equal(calls, 2);

    const settledAssistant = workerActivityHub.getItems("t_live").find((i) => i.kind === "assistant");
    assert.ok(settledAssistant);
    assert.equal(settledAssistant.text, "CLEAN_ATTEMPT_2");
    assert.equal(settledAssistant.state, "done");
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
