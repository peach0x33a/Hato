import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventBus } from "../src/bus/actor-bus.js";
import { HATO_CONFIG_DEFAULTS, loadHatoConfig } from "../src/config/app.js";
import { ModelRegistry } from "../src/config/models.js";
import { ConfigMutationService } from "../src/config/mutation.js";
import { readEnvMap, writeHatoConfig } from "../src/config/store.js";
import { HATO_VERSION } from "../src/version.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { ConfirmationService } from "../src/gateway/confirmation.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

test("ConfigMutationService serializes concurrent patchHatoConfigAndReload calls without losing updates", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-cfg-mut-"));
  try {
    const cfgPath = join(tempDir, "hato.toml");
    const initial = createDefaultHatoConfig();
    writeHatoConfig(cfgPath, initial);

    let reloadCount = 0;
    const service = new ConfigMutationService({
      hatoConfigPath: cfgPath,
      onReload: async () => {
        await new Promise((r) => setTimeout(r, 10));
        reloadCount += 1;
        return reloadCount;
      },
    });

    await Promise.all([
      service.patchHatoConfigAndReload((base) => ({
        ...base,
        gateway: { ...base.gateway, debounce_ms: 1234 },
      })),
      service.patchHatoConfigAndReload((base) => ({
        ...base,
        owner: { ...base.owner, timezone: "UTC" },
      })),
    ]);

    const finalCfg = loadHatoConfig(cfgPath);
    assert.equal(finalCfg.gateway.debounce_ms, 1234);
    assert.equal(finalCfg.owner.timezone, "UTC");
    assert.equal(reloadCount, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("ConfirmationService dispatches registered handlers, handles cancel, and falls back for worker tickets", async () => {
  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    repo.ensureOwner({
      canonicalUserId: "owner",
      timezone: "Asia/Shanghai",
      proactiveChannel: "tg",
    });
    const bus = new EventBus();
    const fallbackCalls: Array<{ ticketId: string; approved: boolean }> = [];
    const service = new ConfirmationService({
      repo,
      bus,
      onFallbackConfirm: async (ticketId, approved) => {
        fallbackCalls.push({ ticketId, approved });
        return `worker:${ticketId}:${approved}`;
      },
    });

    let ranValue = "";
    service.registerHandler<{ value: string }>("custom_op", async (_uid, payload) => {
      ranValue = payload.value;
      return { ok: true, message: `applied ${payload.value}` };
    });

    const req1 = await service.requestConfirm({
      canonicalUserId: "owner",
      channel: "tg",
      kind: "custom_op",
      briefTitle: "op1",
      progressNote: "waiting",
      promptText: "confirm op1?",
      payload: { value: "hello" },
    });
    const res1 = await service.handleConfirmAction(req1.ticketId, true);
    assert.equal(ranValue, "hello");
    assert.match(res1, /^已确认并执行/);
    assert.equal(repo.getTicket(req1.ticketId)?.status, "done");

    const req2 = await service.requestConfirm({
      canonicalUserId: "owner",
      channel: "tg",
      kind: "custom_op",
      briefTitle: "op2",
      progressNote: "waiting",
      promptText: "confirm op2?",
      payload: { value: "world" },
    });
    const res2 = await service.handleConfirmAction(req2.ticketId, false);
    assert.match(res2, /^已取消工单/);
    assert.equal(repo.getTicket(req2.ticketId)?.status, "cancelled");

    repo.createTicket({
      id: "t_worker_1",
      canonicalUserId: "owner",
      status: "awaiting_confirm",
      backend: "builtin-pi",
      briefTitle: "worker confirm",
      originChannel: "tg",
    });
    const res3 = await service.handleConfirmAction("t_worker_1", true);
    assert.equal(res3, "worker:t_worker_1:true");
    assert.deepEqual(fallbackCalls, [{ ticketId: "t_worker_1", approved: true }]);

    // Button-mode confirm (requireConfirmToken: true) rejects missing or mismatched token
    const req3 = await service.requestConfirm({
      canonicalUserId: "owner",
      channel: "web",
      kind: "custom_op",
      briefTitle: "op3",
      progressNote: "waiting",
      promptText: "confirm op3?",
      payload: { value: "strict" },
    });
    const missingTokenRes = await service.handleConfirmAction(req3.ticketId, true, {
      requireConfirmToken: true,
    });
    assert.equal(missingTokenRes, "该确认按钮已过期，请使用最新确认消息中的按钮。");
    assert.equal(repo.getTicket(req3.ticketId)?.status, "awaiting_confirm");

    const wrongTokenCancel = await service.handleConfirmAction(req3.ticketId, false, {
      confirmToken: "bad_tok",
      requireConfirmToken: true,
    });
    assert.equal(wrongTokenCancel, "该确认按钮已过期，请使用最新确认消息中的按钮。");
    assert.equal(repo.getTicket(req3.ticketId)?.status, "awaiting_confirm");

    // Text confirm still works without token
    const textRes = await service.tryHandleConfirmText("owner", `确认 ${req3.ticketId}`);
    assert.equal(textRes.handled, true);
    assert.match(textRes.reply ?? "", /已确认并执行：applied strict/);
    assert.equal(repo.getTicket(req3.ticketId)?.status, "done");
  } finally {
    dbHandle.close();
  }
});

test("HATO_VERSION matches package.json and loadHatoConfig normalizes defaults without inventing optional endpoints", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version?: string };
  assert.equal(HATO_VERSION, pkg.version);

  const tempDir = mkdtempSync(join(tmpdir(), "hato-normalize-cfg-"));
  try {
    const hatoPath = join(tempDir, "hato.toml");
    writeFileSync(
      hatoPath,
      `
[paths]
sqlite = "./data/hato.db"
workspaces_dir = "./data/workspaces"
prompts_dir = "./prompts"

[owner]
canonical_user_id = "owner"
timezone = "Asia/Shanghai"
proactive_channel = "tg"

[owner.quiet_hours]
start = "00:00"
end = "00:00"

[owner.channels.tg]
user_ids = []

[owner.channels.qq]
open_ids = []

[gateway]
debounce_ms = 3000

[gateway.bubbles]
enabled = true
max_per_turn = 3
delay_ms_range = [500, 1500]
delimiter = "---"

[gateway.telegram]
enabled = true
base_url = "https://api.telegram.org"
bot_token_env = "TG_BOT_TOKEN"
mode = "polling"

[gateway.qq]
enabled = false
base_url = "https://api.sgroup.qq.com"
app_id = ""
client_secret_env = "QQ_BOT_SECRET"
fallback_channel = "tg"

[context]
hot_messages_high_watermark = 60
hot_messages_keep_after_compact = 10
min_messages_to_compact = 10
pre_compact_after_minutes = 50
idle_commit_after_minutes = 60
gap_marker_threshold_minutes = 30

[context.lookback]
max_step_count = 10
max_total_messages = 20
max_hours = 24

[memory.open_loops]
defer_after_chat_minutes = 5
max_unanswered_streak = 2

[worker]
default_backend = "builtin-pi"
workspace_ttl_days = 14

[worker.external_cli]
allowed_repos = []
`,
      "utf8",
    );

    const loaded = loadHatoConfig(hatoPath);
    assert.equal(loaded.paths.skills_dir, HATO_CONFIG_DEFAULTS.paths.skillsDir);
    assert.deepEqual(loaded.prompts?.order, [...HATO_CONFIG_DEFAULTS.prompts.order]);
    assert.equal(loaded.web?.console?.port, HATO_CONFIG_DEFAULTS.web.console.port);
    assert.equal(loaded.updates?.channel, HATO_CONFIG_DEFAULTS.updates.channel);
    assert.equal(loaded.context.clear_mode, HATO_CONFIG_DEFAULTS.context.clearMode);
    assert.equal(loaded.worker.routing_mode, HATO_CONFIG_DEFAULTS.worker.routingMode);
    assert.equal(loaded.persona?.loop, HATO_CONFIG_DEFAULTS.persona.loop);
    assert.equal(loaded.memory.provider, "none");
    assert.equal(loaded.memory.recall?.max_results, HATO_CONFIG_DEFAULTS.memory.recall.maxResults);

    // Optional external endpoints must stay unconfigured when omitted
    assert.equal(loaded.memory.memoryecho, undefined);
    assert.equal(loaded.memory.hindsight, undefined);
    assert.equal(loaded.web?.search, undefined);
    assert.equal(loaded.persona?.agy, undefined);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("ConfigMutationService serializes concurrent models.toml and .env mutations without races", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-models-env-mut-"));
  const envKey = "HATO_TEST_CONCURRENT_MUT_ENV";
  const prevEnv = process.env[envKey];
  try {
    const hatoPath = join(tempDir, "hato.toml");
    const modelsPath = join(tempDir, "models.toml");
    const envPath = join(tempDir, ".env");
    writeHatoConfig(hatoPath, createDefaultHatoConfig(), { backup: false });
    writeFileSync(envPath, "# test env\n", "utf8");
    writeFileSync(
      modelsPath,
      `
[slots]
persona = "p/m1"
router = "p/m1"
curator = "p/m1"
worker = "p/m1"
hindsight_llm = "p/m1"

[providers.p]
api = "openai-completions"
base_url = "https://example.com/v1"

[[providers.p.models]]
id = "m1"
name = "Model 1"
reasoning = true

[[providers.p.models]]
id = "m2"
name = "Model 2"
reasoning = true
`,
      "utf8",
    );

    const registry = new ModelRegistry(modelsPath);
    let reloadCount = 0;
    const service = new ConfigMutationService({
      hatoConfigPath: hatoPath,
      modelsConfigPath: modelsPath,
      envPath,
      getModelRegistry: () => registry,
      onReload: async () => {
        await new Promise((r) => setTimeout(r, 10));
        reloadCount += 1;
        return reloadCount;
      },
    });

    await Promise.all([
      service.setModelSlotAndReload("worker", "p/m2"),
      service.setModelSlotThinkingAndReload("worker", "high"),
      service.mergeEnvAndReload({ [envKey]: "secret-v1" }),
    ]);

    assert.equal(reloadCount, 3);
    assert.equal(registry.resolveSlot("worker").target, "p/m2");
    assert.equal(registry.resolveSlotThinkingLevel("worker"), "high");
    assert.equal(new ModelRegistry(modelsPath).resolveSlot("worker").target, "p/m2");
    assert.equal(new ModelRegistry(modelsPath).resolveSlotThinkingLevel("worker"), "high");
    assert.equal(readEnvMap(envPath)[envKey], "secret-v1");
    assert.equal(process.env[envKey], "secret-v1");
  } finally {
    if (prevEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = prevEnv;
    rmSync(tempDir, { recursive: true, force: true });
  }
});
