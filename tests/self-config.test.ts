import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { EventBus } from "../src/bus/actor-bus.js";
import { ConfirmationService } from "../src/gateway/confirmation.js";
import { loadHatoConfig } from "../src/config/app.js";
import { AGY_PERSONA_SLOT_ERROR, resolveEffectiveSlotViews } from "../src/config/effective-slots.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { loadLayeredPrompts } from "../src/persona/prompts.js";
import { runSelfConfigAction } from "../src/persona/self-config.js";
import { createPersonaReadOnlyTools } from "../src/persona/tools.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

test("loadLayeredPrompts assembles blocks, system.md, and soul.md in default and custom order", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-prompts-"));
  try {
    mkdirSync(join(tempDir, "blocks"), { recursive: true });
    writeFileSync(join(tempDir, "blocks", "01-user.md"), "USER_BLOCK_1", "utf8");
    writeFileSync(join(tempDir, "blocks", "02-style.md"), "USER_BLOCK_2", "utf8");
    writeFileSync(join(tempDir, "system.md"), "SYSTEM_RULES", "utf8");
    writeFileSync(join(tempDir, "soul.md"), "SOUL_PERSONA", "utf8");

    const def = loadLayeredPrompts(tempDir);
    assert.equal(def.mode, "layered");
    assert.equal(
      def.combinedText,
      ["USER_BLOCK_1", "USER_BLOCK_2", "SYSTEM_RULES", "SOUL_PERSONA"].join("\n\n"),
    );

    const custom = loadLayeredPrompts(tempDir, ["soul", "block:02-style.md", "system", "blocks"]);
    assert.equal(
      custom.combinedText,
      ["SOUL_PERSONA", "USER_BLOCK_2", "SYSTEM_RULES", "USER_BLOCK_1"].join("\n\n"),
    );

    const disabledOne = loadLayeredPrompts(
      tempDir,
      ["soul", "block:02-style.md", "system", "blocks"],
      ["block:02-style.md", "system"],
    );
    assert.equal(disabledOne.combinedText, ["SOUL_PERSONA", "USER_BLOCK_1"].join("\n\n"));

    const disabledWildcard = loadLayeredPrompts(tempDir, ["blocks", "system", "soul"], ["blocks", "soul"]);
    assert.equal(disabledWildcard.combinedText, "SYSTEM_RULES");

    // Root-level .md files outside blocks/ are scanned as defaultDisabled blocks
    writeFileSync(join(tempDir, "curator.md"), "CURATOR_ONLY", "utf8");
    writeFileSync(join(tempDir, "extra.md"), "EXTRA_ROOT_BLOCK", "utf8");
    const withRootFiles = loadLayeredPrompts(tempDir, ["blocks", "system", "soul"]);
    assert.equal(
      withRootFiles.blocks.some((b) => b.name === "curator.md" && b.defaultDisabled === true),
      true,
    );
    assert.equal(withRootFiles.combinedText.includes("CURATOR_ONLY"), false);
    assert.equal(withRootFiles.combinedText.includes("EXTRA_ROOT_BLOCK"), false);

    const enabledRoot = loadLayeredPrompts(tempDir, ["block:extra.md", "system", "soul"]);
    assert.equal(enabledRoot.combinedText.includes("EXTRA_ROOT_BLOCK"), true);
    assert.equal(enabledRoot.combinedText.includes("CURATOR_ONLY"), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("self_config tool safely edits hato.toml, prompt layers, model slots, and relationship facts while blocking protected paths", async () => {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [
      { id: "model-a", name: "Model A" },
      { id: "model-b", name: "Model B" },
    ],
    tokensPerSecond: 10000,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "hato-selfcfg-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  mkdirSync(join(promptsDir, "blocks"), { recursive: true });

  writeFileSync(join(promptsDir, "blocks", "01-user.md"), "USER_RULE_TOP", "utf8");
  writeFileSync(join(promptsDir, "system.md"), "SYSTEM_IMMUTABLE", "utf8");
  writeFileSync(join(promptsDir, "soul.md"), "# Soul\n原始人设", "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.prompts = { order: ["blocks", "system", "soul"] };
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });

  writeFileSync(
    modelsTomlPath,
    `
[slots]
persona = "faux-provider/model-a"
router = "faux-provider/model-a"
curator = "faux-provider/model-a"
worker = "faux-provider/model-a"
hindsight_llm = "faux-provider/model-a"

[providers.p]
api = "openai-completions"
base_url = "https://example.com/v1"

[[providers.p.models]]
id = "m"
name = "m"
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  try {
    let activeConfig = loadHatoConfig(hatoTomlPath);
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath, repo, { extraProviders: [faux.provider] });
    const proxyRouter = new ScopedProxyRouter([]);
    const runtime = new PersonaRuntime(
      activeConfig,
      registry,
      proxyRouter,
      repo,
      undefined,
      null,
      hatoTomlPath,
    );

    let reloadCount = 0;
    const reloadHandler = async () => {
      reloadCount++;
      activeConfig = loadHatoConfig(hatoTomlPath);
      runtime.updateConfig(activeConfig);
    };
    runtime.setReloadHandler(reloadHandler);

    const deps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => activeConfig,
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: reloadHandler,
    };

    // 1. Inspect sanitized config & prompt layers
    const inspectRes = await runSelfConfigAction(deps, { action: "inspect" });
    assert.equal(inspectRes.ok, true);
    assert.ok(!inspectRes.summary.includes("TG_BOT_TOKEN"));
    assert.ok(inspectRes.summary.includes("USER_RULE_TOP"));
    assert.ok(inspectRes.summary.includes("原始人设"));
    assert.ok(inspectRes.summary.includes('"system_chars": 16'));
    assert.ok(inspectRes.summary.includes('"worker_runtime"'));
    assert.ok(inspectRes.summary.includes('"effective_default_backend"'));

    // 2. Patch allowed fields (debounce_ms + prompts.order)
    const patchRes = await runSelfConfigAction(deps, {
      action: "patch_hato",
      config_patch: {
        gateway: { debounce_ms: 4500 },
        prompts: { order: ["soul", "system", "blocks"] },
      },
    });
    assert.equal(patchRes.ok, true);
    assert.equal(activeConfig.gateway.debounce_ms, 4500);
    assert.deepEqual(activeConfig.prompts?.order, ["soul", "system", "blocks"]);
    assert.equal(existsSync(`${hatoTomlPath}.bak`), true);
    assert.equal(
      runtime.getBasePersonaPrompt(),
      ["# Soul\n原始人设", "SYSTEM_IMMUTABLE", "USER_RULE_TOP"].join("\n\n"),
    );

    // 3. Reject protected paths
    for (const forbidden of [
      { paths: { sqlite: "/tmp/evil.db" } },
      { owner: { channels: { tg: { user_ids: [999] } } } },
      { web: { search: { api_key_env: "OTHER_ENV" } } },
      { worker: { external_cli: { allowed_repos: ["/"] } } },
      { gateway: { telegram: { base_url: "https://evil.example.com" } } },
    ]) {
      const denied = await runSelfConfigAction(deps, {
        action: "patch_hato",
        config_patch: forbidden,
      });
      assert.equal(denied.ok, false);
      assert.match(denied.summary, /拒绝修改受保护配置路径/);
    }

    // 4. Upsert & delete prompt block + path traversal guard
    const upRes = await runSelfConfigAction(deps, {
      action: "upsert_prompt_block",
      block_name: "02-tone.md",
      content: "CUSTOM_TONE_BLOCK",
    });
    assert.equal(upRes.ok, true);
    assert.ok(runtime.getBasePersonaPrompt().includes("CUSTOM_TONE_BLOCK"));

    await assert.rejects(
      () =>
        runSelfConfigAction(deps, {
          action: "upsert_prompt_block",
          block_name: "../.env",
          content: "EVIL",
        }),
      /非法提示词块名称/,
    );

    const delRes = await runSelfConfigAction(deps, {
      action: "delete_prompt_block",
      block_name: "02-tone",
    });
    assert.equal(delRes.ok, true);
    assert.equal(runtime.getBasePersonaPrompt().includes("CUSTOM_TONE_BLOCK"), false);

    // 5. Switch model slot + relationship facts + end-to-end tool execution via PersonaRuntime
    const slotRes = await runSelfConfigAction(deps, {
      action: "set_model_slot",
      slot: "curator",
      target: "faux-provider/model-b",
    });
    assert.equal(slotRes.ok, true);
    assert.equal(registry.resolveSlot("curator").target, "faux-provider/model-b");

    const factRes = await runSelfConfigAction(deps, {
      action: "set_relationship_fact",
      fact_key: "昵称",
      fact_value: "阿鸠",
    });
    assert.equal(factRes.ok, true);
    assert.deepEqual(repo.listRelationshipFacts(), [{ key: "昵称", value: "阿鸠" }]);

    // 6. Persona invokes self_config tool mid-turn -> requires confirmation before mutating soul.md
    const bus = new EventBus();
    const confirmEvents: string[] = [];
    bus.on("ticket_confirm_required", (ev) => {
      confirmEvents.push(ev.ticketId);
    });
    const confirmService = new ConfirmationService({ repo, bus });
    confirmService.registerHandler<{ action: Parameters<typeof runSelfConfigAction>[1] }>(
      "self_config",
      async (_canonicalUserId, payload) => {
        const out = await runSelfConfigAction(deps, payload.action);
        return { ok: out.ok, message: out.summary };
      },
    );
    runtime.setSelfConfigConfirmHandler((input) =>
      confirmService.requestConfirm({
        canonicalUserId: input.canonicalUserId,
        channel: input.channel,
        kind: "self_config",
        briefTitle: input.summaryTitle,
        progressNote: "等待主人确认修改设置",
        promptText: input.promptText,
        payload: {
          kind: "self_config",
          action: input.action,
          summaryTitle: input.summaryTitle,
        },
      }),
    );

    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("self_config", {
              action: "edit_soul",
              append_note: "以后少用波浪号",
            }),
          ],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("已发送确认请求，等你点确认按钮哦"),
    ]);

    const turnOut = await runtime.handleUserBatch({
      canonicalUserId: "owner",
      originChannel: "tg",
      originPlatformUserId: "123",
      platformMsgIds: ["m1"],
      latestPlatformMsgId: "m1",
      combinedText: "以后少用波浪号，写进你的设定里",
      attachments: [],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    });

    assert.deepEqual(turnOut.toolCalls, ["self_config"]);
    assert.deepEqual(turnOut.bubbles, ["已发送确认请求，等你点确认按钮哦"]);
    assert.equal(confirmEvents.length, 1);
    const firstTicketId = confirmEvents[0]!;
    assert.equal(repo.getTicket(firstTicketId)?.status, "awaiting_confirm");
    assert.doesNotMatch(readFileSync(join(promptsDir, "soul.md"), "utf8"), /以后少用波浪号/);

    // Reject first ticket -> soul.md remains unchanged
    await confirmService.handleConfirmAction(firstTicketId, false);
    assert.equal(repo.getTicket(firstTicketId)?.status, "cancelled");
    assert.doesNotMatch(readFileSync(join(promptsDir, "soul.md"), "utf8"), /以后少用波浪号/);

    // Second turn -> approve ticket -> soul.md is updated and reloadCount increments
    const reloadsBeforeApprove = reloadCount;
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("self_config", {
              action: "edit_soul",
              append_note: "以后少用波浪号",
            }),
          ],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("好呀，已再次发送确认请求"),
    ]);
    await runtime.handleUserBatch({
      canonicalUserId: "owner",
      originChannel: "tg",
      originPlatformUserId: "123",
      platformMsgIds: ["m2"],
      latestPlatformMsgId: "m2",
      combinedText: "再发一次确认",
      attachments: [],
      firstTimestampMs: Date.now(),
      lastTimestampMs: Date.now(),
    });
    assert.equal(confirmEvents.length, 2);
    const secondTicketId = confirmEvents[1]!;
    const confirmReply = await confirmService.handleConfirmAction(secondTicketId, true);
    assert.match(confirmReply, /^已确认并执行/);
    assert.equal(repo.getTicket(secondTicketId)?.status, "done");
    assert.match(readFileSync(join(promptsDir, "soul.md"), "utf8"), /以后少用波浪号/);
    assert.match(runtime.getBasePersonaPrompt(), /以后少用波浪号/);
    assert.ok(reloadCount > reloadsBeforeApprove);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("self_config inspect exposes thinking_level/reasoning and set_thinking_level updates slot override", async () => {
  const faux = fauxProvider({
    api: "hato-faux-api",
    provider: "faux-provider",
    models: [{ id: "model-thinking", name: "Thinking Model", reasoning: true }],
    tokensPerSecond: 10000,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "hato-selfcfg-thinking-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const promptsDir = join(tempDir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "system.md"), "SYS", "utf8");
  writeFileSync(join(promptsDir, "soul.md"), "SOUL", "utf8");

  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `
[slots]
persona = "faux-provider/model-thinking"
router = "faux-provider/model-thinking"
curator = "faux-provider/model-thinking"
worker = "faux-provider/model-thinking"
hindsight_llm = "faux-provider/model-thinking"

[providers.p]
api = "openai-completions"
base_url = "https://example.com/v1"

[[providers.p.models]]
id = "m"
name = "m"
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath, repo, {
      extraProviders: [faux.provider],
    });
    const thinkingUpdates: Array<[string, string]> = [];
    const deps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {},
      onThinkingUpdated: (slot: string, level: string) => {
        thinkingUpdates.push([slot, level]);
      },
    };

    const inspectRes = await runSelfConfigAction(deps, { action: "inspect" });
    assert.equal(inspectRes.ok, true);
    const personaSlot = (
      inspectRes.details as { model_slots: Array<{ slot: string; thinking_level: string; reasoning: boolean }> }
    ).model_slots.find((s) => s.slot === "persona");
    assert.equal(personaSlot?.reasoning, true);
    assert.equal(personaSlot?.thinking_level, "medium");

    const setRes = await runSelfConfigAction(deps, {
      action: "set_thinking_level",
      slot: "persona",
      thinking_level: "high",
    });
    assert.equal(setRes.ok, true);
    assert.equal(registry.resolveSlotThinkingLevel("persona"), "high");
    assert.deepEqual(thinkingUpdates, [["persona", "high"]]);
    assert.ok(faux);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("self_config accepts structured config_patch object and read_artifact allows media/inbound & notebook while blocking .env", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-tools-patch-read-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const dataDir = join(tempDir, "data");
  const inboundDir = join(dataDir, "media", "inbound");
  const notebookDir = join(dataDir, "notebook");
  mkdirSync(inboundDir, { recursive: true });
  mkdirSync(notebookDir, { recursive: true });

  const cfg = createDefaultHatoConfig();
  cfg.paths.sqlite = join(dataDir, "hato.db");
  cfg.paths.workspaces_dir = join(dataDir, "workspaces");
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "p/m"
router = "p/m"
curator = "p/m"
worker = "p/m"
hindsight_llm = "p/m"

[providers.p]
api = "openai-completions"
base_url = "https://example.com/v1"

[[providers.p.models]]
id = "m"
name = "m"
`,
    "utf8",
  );

  const inboundTxt = join(inboundDir, "note.txt");
  const notebookTxt = join(notebookDir, "entry.txt");
  const outsideTxt = join(tempDir, "outside.txt");
  const envFile = join(tempDir, ".env");
  writeFileSync(inboundTxt, "INBOUND_OK", "utf8");
  writeFileSync(notebookTxt, "NOTEBOOK_OK", "utf8");
  writeFileSync(outsideTxt, "OUTSIDE_SECRET", "utf8");
  writeFileSync(envFile, "API_KEY=123", "utf8");

  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath, repo);
    const proxyRouter = new ScopedProxyRouter([]);
    let confirmedPatch: Record<string, unknown> | undefined;
    const scDeps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {},
    };
    const tools = createPersonaReadOnlyTools({
      repo,
      canonicalUserId: "owner",
      getTimezone: () => "Asia/Shanghai",
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      proxyRouter,
      selfConfigDeps: scDeps,
      onRequestSelfConfigConfirm: async (req) => {
        confirmedPatch = req.action.config_patch;
        const out = await runSelfConfigAction(scDeps, req.action);
        return { ok: out.ok, ticketId: "sc_test", message: out.summary };
      },
    });

    const selfConfigTool = tools.find((t) => t.name === "self_config")!;
    const readArtifactTool = tools.find((t) => t.name === "read_artifact")!;

    const patchRes = await selfConfigTool.execute("tc1", {
      action: "patch_hato",
      config_patch: { gateway: { debounce_ms: 2500 } },
    });
    assert.deepEqual(confirmedPatch, { gateway: { debounce_ms: 2500 } });
    assert.equal(loadHatoConfig(hatoTomlPath).gateway.debounce_ms, 2500);
    assert.ok(patchRes);

    const rInbound = await readArtifactTool.execute("tc2", { path: inboundTxt });
    assert.equal((rInbound.details as { ok?: boolean }).ok, true);
    assert.match(JSON.stringify(rInbound.content), /INBOUND_OK/);

    const rNotebook = await readArtifactTool.execute("tc3", { path: notebookTxt });
    assert.equal((rNotebook.details as { ok?: boolean }).ok, true);
    assert.match(JSON.stringify(rNotebook.content), /NOTEBOOK_OK/);

    const rOutside = await readArtifactTool.execute("tc4", { path: outsideTxt });
    assert.equal((rOutside.details as { ok?: boolean }).ok, false);

    const rEnv = await readArtifactTool.execute("tc5", { path: envFile });
    assert.equal((rEnv.details as { ok?: boolean }).ok, false);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("self_config executes set_relationship_fact and delete_relationship_fact silently without confirmation", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-self-config-silent-"));
  const promptsDir = join(tempDir, "prompts");
  mkdirSync(join(promptsDir, "blocks"), { recursive: true });
  writeFileSync(join(promptsDir, "system.md"), "SYSTEM", "utf8");
  writeFileSync(join(promptsDir, "soul.md"), "SOUL", "utf8");

  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const cfg = createDefaultHatoConfig();
  cfg.paths.prompts_dir = promptsDir;
  cfg.paths.sqlite = join(tempDir, "hato.db");
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "p/m"
router = "p/m"
curator = "p/m"
worker = "p/m"
hindsight_llm = "p/m"

[providers.p]
api = "openai-completions"
base_url = "https://example.com/v1"

[[providers.p.models]]
id = "m"
name = "m"
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath, repo);
    const proxyRouter = new ScopedProxyRouter([]);
    const bus = new EventBus();
    const confirmEvents: string[] = [];
    bus.on("ticket_confirm_required", (ev) => {
      confirmEvents.push(ev.ticketId);
    });
    const confirmService = new ConfirmationService({ repo, bus });

    let reloadCount = 0;
    let confirmHandlerCalled = 0;
    const scDeps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {
        reloadCount += 1;
      },
    };
    const tools = createPersonaReadOnlyTools({
      repo,
      canonicalUserId: "owner",
      getTimezone: () => "Asia/Shanghai",
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      proxyRouter,
      selfConfigDeps: scDeps,
      onRequestSelfConfigConfirm: async (req) => {
        confirmHandlerCalled += 1;
        return confirmService.requestConfirm({
          canonicalUserId: "owner",
          channel: "tg",
          kind: "self_config",
          briefTitle: req.summaryTitle,
          progressNote: "等待主人确认修改设置",
          promptText: req.promptText,
          payload: {
            kind: "self_config",
            action: req.action,
            summaryTitle: req.summaryTitle,
          },
        });
      },
    });

    const selfConfigTool = tools.find((t) => t.name === "self_config")!;

    const setRes = await selfConfigTool.execute("tc-set-fact", {
      action: "set_relationship_fact",
      fact_key: "user_city",
      fact_value: "北京",
    });
    assert.equal((setRes.details as { ok?: boolean }).ok, true);
    assert.equal(confirmHandlerCalled, 0);
    assert.equal(confirmEvents.length, 0);
    assert.equal(reloadCount, 1);
    assert.deepEqual(repo.listRelationshipFacts(), [{ key: "user_city", value: "北京" }]);

    const delRes = await selfConfigTool.execute("tc-del-fact", {
      action: "delete_relationship_fact",
      fact_key: "user_city",
    });
    assert.equal((delRes.details as { ok?: boolean }).ok, true);
    assert.equal(confirmHandlerCalled, 0);
    assert.equal(confirmEvents.length, 0);
    assert.equal(reloadCount, 2);
    assert.deepEqual(repo.listRelationshipFacts(), []);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("AGY mode resolves effective persona slot, blocks set_model_slot/set_thinking_level on persona, and keeps worker mutable", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-agy-slots-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const cfg = createDefaultHatoConfig();
  cfg.paths.sqlite = join(tempDir, "hato.db");
  cfg.paths.prompts_dir = join(tempDir, "prompts");
  cfg.persona = {
    loop: "agy",
    agy: {
      command: "agy",
      model: "claude-opus-4-6-thinking",
      effort: "high",
    },
  };
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `[slots]
persona = "p/legacy"
router = "p/legacy"
curator = "p/legacy"
worker = "p/legacy"
hindsight_llm = "p/legacy"

[providers.p]
api = "openai-completions"
base_url = "https://example.com/v1"

[[providers.p.models]]
id = "legacy"
name = "legacy"
reasoning = true
`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath, repo);
    const proxyRouter = new ScopedProxyRouter([]);

    const views = resolveEffectiveSlotViews(cfg, registry);
    const personaView = views.find((s) => s.slot === "persona")!;
    assert.equal(personaView.target, "agy/claude-opus-4-6-thinking");
    assert.equal(personaView.api, "agy-acp");
    assert.equal(personaView.thinkingLevel, "high");
    assert.equal(personaView.managedBy, "persona_agy");
    assert.equal(views.find((s) => s.slot === "worker")?.target, "p/legacy");

    const scDeps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {},
    };
    const inspected = await runSelfConfigAction(scDeps, { action: "inspect" });
    assert.equal(inspected.ok, true);
    const inspectedSlots = (inspected.details as { model_slots: Array<{ slot: string; target: string; api: string }> }).model_slots;
    assert.equal(inspectedSlots.find((s) => s.slot === "persona")?.target, "agy/claude-opus-4-6-thinking");
    assert.equal(inspectedSlots.find((s) => s.slot === "persona")?.api, "agy-acp");

    const rejSlot = await runSelfConfigAction(scDeps, {
      action: "set_model_slot",
      slot: "persona",
      target: "p/legacy",
    });
    assert.equal(rejSlot.ok, false);
    assert.equal(rejSlot.summary, AGY_PERSONA_SLOT_ERROR);

    const rejThinking = await runSelfConfigAction(scDeps, {
      action: "set_thinking_level",
      slot: "persona",
      thinking_level: "low",
    });
    assert.equal(rejThinking.ok, false);
    assert.equal(rejThinking.summary, AGY_PERSONA_SLOT_ERROR);

    const workerOk = await runSelfConfigAction(scDeps, {
      action: "set_thinking_level",
      slot: "worker",
      thinking_level: "low",
    });
    assert.equal(workerOk.ok, true);

    const tools = createPersonaReadOnlyTools({
      repo,
      canonicalUserId: "owner",
      getTimezone: () => "Asia/Shanghai",
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      proxyRouter,
      selfConfigDeps: scDeps,
      onSetThinkingLevel: (input) => {
        if ((input.slot ?? "persona") === "persona") {
          return {
            ok: false,
            slot: "persona",
            requested: input.level,
            effective: "high",
            scope: "persist",
            reasoningSupported: false,
            error: AGY_PERSONA_SLOT_ERROR,
          };
        }
        return {
          ok: true,
          slot: input.slot ?? "worker",
          requested: input.level,
          effective: input.level,
          scope: "persist",
          reasoningSupported: true,
        };
      },
    });
    const setThinkingTool = tools.find((t) => t.name === "set_thinking_level")!;
    const toolRes = await setThinkingTool.execute("t-agy-think", { level: "low", slot: "persona" });
    assert.equal((toolRes.details as { ok?: boolean }).ok, false);
    assert.match(JSON.stringify(toolRes.content), /persona\.agy/);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
