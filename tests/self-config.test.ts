import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { EventBus } from "../src/bus/actor-bus.js";
import { ConfirmationService, parseConfirmMetaFromResultJson } from "../src/gateway/confirmation.js";
import { loadHatoConfig } from "../src/config/app.js";
import { AGY_PERSONA_SLOT_ERROR, resolveEffectiveSlotViews } from "../src/config/effective-slots.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { PersonaRuntime } from "../src/persona/agent.js";
import { loadLayeredPrompts } from "../src/persona/prompts.js";
import {
  ALLOWED_SELF_CONFIG_PATHS,
  TIER1_SELF_CONFIG_PATHS,
  TIER2_SELF_CONFIG_PATHS,
  classifySelfConfigTier,
  isHardDeniedSelfConfigPath,
  preflightSelfConfigInput,
  runSelfConfigAction,
  validateSelfConfigInput,
} from "../src/persona/self-config.js";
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
    const registry = new ModelRegistry(modelsTomlPath, { extraProviders: [faux.provider] });
    const proxyRouter = new ScopedProxyRouter([]);
    let runtime!: PersonaRuntime;
    let confirmService: ConfirmationService | null = null;
    let reloadCount = 0;
    const reloadHandler = async () => {
      reloadCount++;
      activeConfig = loadHatoConfig(hatoTomlPath);
      runtime.onConfigReloaded();
    };

    runtime = new PersonaRuntime(
      () => activeConfig,
      registry,
      proxyRouter,
      repo,
      undefined,
      null,
      hatoTomlPath,
      null,
      {
        reload: reloadHandler,
        selfConfigConfirm: (input) =>
          confirmService!.requestConfirm({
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
      },
    );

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
    confirmService = new ConfirmationService({ repo, bus });
    confirmService.registerHandler<{ action: Parameters<typeof runSelfConfigAction>[1] }>(
      "self_config",
      async (_canonicalUserId, payload) => {
        const out = await runSelfConfigAction(deps, payload.action);
        return { ok: out.ok, message: out.summary };
      },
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
    const registry = new ModelRegistry(modelsTomlPath, {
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
    const registry = new ModelRegistry(modelsTomlPath);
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
    const registry = new ModelRegistry(modelsTomlPath);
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
    const registry = new ModelRegistry(modelsTomlPath);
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

test("Tier 2 hard denylist has zero overlap with allowlist and blocks privilege escalation / secret / command paths", () => {
  for (const allowedPath of ALLOWED_SELF_CONFIG_PATHS) {
    assert.equal(isHardDeniedSelfConfigPath(allowedPath), false, `allowed path tripped denylist: ${allowedPath}`);
  }
  assert.equal(TIER1_SELF_CONFIG_PATHS.size + TIER2_SELF_CONFIG_PATHS.size, ALLOWED_SELF_CONFIG_PATHS.size);
  for (const t2 of TIER2_SELF_CONFIG_PATHS) {
    assert.equal(TIER1_SELF_CONFIG_PATHS.has(t2), false);
  }

  const forbiddenPaths = [
    "worker.execution_mode",
    "worker.vm_workdir",
    "worker.sandbox.image",
    "worker.external_cli.antigravity_cli.skip_permissions",
    "worker.external_cli.codex_cli.approval",
    "worker.external_cli.codex_cli.sandbox",
    "worker.external_cli.antigravity_cli.command",
    "worker.external_cli.antigravity_cli.acp_args",
    "worker.external_cli.env",
    "persona.loop",
    "persona.agy.command",
    "persona.agy.acp_args",
    "persona.agy.allow_builtin_tools",
    "persona.agy.env",
    "owner.channels.tg.user_ids",
    "paths.sqlite",
    "gateway.telegram.base_url",
    "network.proxies",
    "web.console.port",
    "web.search.api_key_env",
  ];
  for (const p of forbiddenPaths) {
    assert.equal(isHardDeniedSelfConfigPath(p), true, `expected hard denylist block for ${p}`);
  }

  assert.equal(classifySelfConfigTier({ action: "inspect" }), 0);
  assert.equal(classifySelfConfigTier({ action: "patch_hato", config_patch: { gateway: { debounce_ms: 2000 } } }), 1);
  assert.equal(classifySelfConfigTier({ action: "patch_hato", config_patch: { worker: { routing_mode: "always_default" } } }), 2);
});

test("Tier 2 preflight fails fast on disabled backend, failing CLI probe, invalid AGY model, and no-op patches", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-tier2-preflight-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const cfg = createDefaultHatoConfig();
  cfg.paths.sqlite = join(tempDir, "hato.db");
  cfg.paths.prompts_dir = join(tempDir, "prompts");
  cfg.worker.external_cli.antigravity_cli = { enabled: false, command: "agy" };
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `[slots]\npersona = "p/m"\nrouter = "p/m"\ncurator = "p/m"\nworker = "p/m"\nhindsight_llm = "p/m"\n[providers.p]\napi = "openai-completions"\nbase_url = "https://example.com/v1"\n[[providers.p.models]]\nid = "m"\nname = "m"\n`,
    "utf8",
  );

  const dbHandle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath);
    const baseDeps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {},
    };

    // 1. No-op patch
    const noop = await preflightSelfConfigInput(baseDeps, {
      action: "patch_hato",
      config_patch: { gateway: { debounce_ms: cfg.gateway.debounce_ms } },
    });
    assert.equal(noop.ok, false);
    assert.equal(noop.details.unchanged, true);

    // 2. Switching default_backend to disabled CLI fails fast
    const disabledErr = await preflightSelfConfigInput(baseDeps, {
      action: "patch_hato",
      config_patch: { worker: { default_backend: "antigravity-cli" } },
    });
    assert.equal(disabledErr.ok, false);
    assert.match(disabledErr.summary, /未启用的后端/);

    // 3. Failing external CLI probe stops before confirmation
    const probeFail = await preflightSelfConfigInput(
      {
        ...baseDeps,
        verifyExternalCli: async () => ({ ok: false, reason: "ENOENT agy" }),
      },
      {
        action: "patch_hato",
        config_patch: {
          worker: {
            default_backend: "antigravity-cli",
            external_cli: { antigravity_cli: { enabled: true } },
          },
        },
      },
    );
    assert.equal(probeFail.ok, false);
    assert.equal(probeFail.details.probeFailed, true);
    assert.match(probeFail.summary, /ENOENT agy/);

    // 4. Unsupported AGY model fails fast
    const agyBadModel = await preflightSelfConfigInput(
      {
        ...baseDeps,
        probePersonaAgy: async () => ({
          command: "agy",
          installed: true,
          models: [{ id: "gemini-4-hydrogen-low" }, { id: "claude-sonnet-4" }],
        }),
      },
      {
        action: "patch_hato",
        config_patch: { persona: { agy: { model: "nonexistent-model-x" } } },
      },
    );
    assert.equal(agyBadModel.ok, false);
    assert.equal(agyBadModel.details.probeFailed, true);
    assert.match(agyBadModel.summary, /不支持目标模型/);

    // 5. Hard-denied path inside patch_hato
    const hardDenied = validateSelfConfigInput(baseDeps, {
      action: "patch_hato",
      config_patch: { worker: { execution_mode: "vm_unrestricted" } },
    });
    assert.equal(hardDenied.ok, false);
    assert.match(hardDenied.summary, /拒绝修改受保护配置路径/);
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Tier 2 self_config enforces exact diff, short TTL one-time confirm token, replay lock, expiry, and SQLite audit ledger", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hato-tier2-e2e-"));
  const hatoTomlPath = join(tempDir, "hato.toml");
  const modelsTomlPath = join(tempDir, "models.toml");
  const cfg = createDefaultHatoConfig();
  cfg.paths.sqlite = join(tempDir, "hato.db");
  cfg.paths.prompts_dir = join(tempDir, "prompts");
  cfg.worker.routing_mode = "smart";
  cfg.worker.external_cli.antigravity_cli = { enabled: false, command: "agy" };
  writeHatoConfig(hatoTomlPath, cfg, { backup: false });
  writeFileSync(
    modelsTomlPath,
    `[slots]\npersona = "p/m"\nrouter = "p/m"\ncurator = "p/m"\nworker = "p/m"\nhindsight_llm = "p/m"\n[providers.p]\napi = "openai-completions"\nbase_url = "https://example.com/v1"\n[[providers.p.models]]\nid = "m"\nname = "m"\n`,
    "utf8",
  );

  const dbHandle = openDatabase(cfg.paths.sqlite);
  try {
    const repo = new HatoRepository(dbHandle.db);
    const registry = new ModelRegistry(modelsTomlPath);
    const proxyRouter = new ScopedProxyRouter([]);
    const bus = new EventBus();
    let reloadCount = 0;

    const scDeps = {
      hatoConfigPath: hatoTomlPath,
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      getModelRegistry: () => registry,
      repo,
      onReloadRuntime: async () => {
        reloadCount += 1;
      },
      verifyExternalCli: async () => ({ ok: true }),
    };

    const confirmService = new ConfirmationService({ repo, bus });
    confirmService.registerHandler<{
      kind: "self_config";
      action: import("../src/persona/self-config.js").SelfConfigInput;
      channel?: "qq";
    }>("self_config", async (canonicalUserId, payload, ctx) => {
      const out = await runSelfConfigAction(scDeps, payload.action, {
        canonicalUserId,
        actor: "owner",
        channel: payload.channel ?? "qq",
        ticketId: ctx?.ticketId,
      });
      return { ok: out.ok, message: out.summary };
    });

    const tools = createPersonaReadOnlyTools({
      repo,
      canonicalUserId: "owner",
      getTimezone: () => "Asia/Shanghai",
      getHatoConfig: () => loadHatoConfig(hatoTomlPath),
      proxyRouter,
      selfConfigDeps: scDeps,
      onRequestSelfConfigConfirm: async (req) => {
        const isTier2 = req.tier === 2;
        return confirmService.requestConfirm({
          canonicalUserId: "owner",
          channel: "qq",
          kind: "self_config",
          briefTitle: req.summaryTitle,
          progressNote: isTier2 ? "等待确认 Tier 2" : "等待确认",
          promptText: req.promptText,
          ttlMs: isTier2 ? 5 * 60 * 1000 : undefined,
          requireExplicitTokenOnText: isTier2,
          payload: {
            kind: "self_config",
            action: req.action,
            channel: "qq" as const,
            tier: req.tier,
            diff: req.diff,
          },
        });
      },
    });

    const selfConfigTool = tools.find((t) => t.name === "self_config")!;

    // Inspect exposes tier1/tier2 paths and persona_runtime
    const inspectOut = await selfConfigTool.execute("inspect-t2", { action: "inspect" });
    const snap = inspectOut.details as {
      tier2_config_paths: string[];
      persona_runtime: { loop: string };
    };
    assert.ok(snap.tier2_config_paths.includes("worker.routing_mode"));
    assert.ok(snap.tier2_config_paths.includes("persona.agy.model"));
    assert.equal(snap.persona_runtime.loop, "builtin");

    // Request Tier 2 change
    const reqRes = await selfConfigTool.execute("patch-t2", {
      action: "patch_hato",
      config_patch: {
        worker: {
          routing_mode: "always_default",
          default_backend: "antigravity-cli",
          external_cli: { antigravity_cli: { enabled: true } },
        },
      },
    });
    const reqDetails = reqRes.details as { ok: boolean; requiresConfirm: boolean; ticketId: string };
    assert.equal(reqDetails.requiresConfirm, true);
    const ticketRow = repo.getTicket(reqDetails.ticketId)!;
    const meta = parseConfirmMetaFromResultJson(ticketRow.resultJson);
    assert.ok(meta.confirmToken);
    assert.ok(meta.expiresAt && meta.expiresAt > Date.now());
    assert.equal(meta.requireTextToken, true);

    // Confirm prompt includes exact Tier 2 banner and before -> after diffs
    assert.match(ticketRow.resultJson ?? "", /高敏配置变更 · Tier 2/);
    assert.match(ticketRow.resultJson ?? "", /worker\.routing_mode: .*-> \\"always_default\\"/);
    assert.match(ticketRow.resultJson ?? "", /worker\.external_cli\.antigravity_cli\.enabled: false -> true/);

    // 1. Bare "确认" without one-time token is refused
    const bareRes = await confirmService.tryHandleConfirmText("owner", "确认");
    assert.equal(bareRes.handled, true);
    assert.match(bareRes.reply ?? "", /一次性确认码/);
    assert.equal(reloadCount, 0);

    // 2. "确认 t_xxx" without token is refused
    const noTokRes = await confirmService.tryHandleConfirmText("owner", `确认 ${reqDetails.ticketId}`);
    assert.equal(noTokRes.handled, true);
    assert.match(noTokRes.reply ?? "", /一次性确认码/);

    // 3. Wrong token is refused
    const badTokRes = await confirmService.tryHandleConfirmText("owner", `确认 ${reqDetails.ticketId} dead0000`);
    assert.equal(badTokRes.handled, true);
    assert.match(badTokRes.reply ?? "", /已过期/);
    assert.equal(reloadCount, 0);

    // 4. Correct "确认 <id> <token>" succeeds, writes .bak, triggers reload, and logs audit entry
    const goodRes = await confirmService.tryHandleConfirmText(
      "owner",
      `确认 ${reqDetails.ticketId} ${meta.confirmToken}`,
    );
    assert.equal(goodRes.handled, true);
    assert.match(goodRes.reply ?? "", /已确认并执行/);
    assert.equal(reloadCount, 1);

    const updatedCfg = loadHatoConfig(hatoTomlPath);
    assert.equal(updatedCfg.worker.routing_mode, "always_default");
    assert.equal(updatedCfg.worker.default_backend, "antigravity-cli");
    assert.equal(updatedCfg.worker.external_cli.antigravity_cli?.enabled, true);
    assert.equal(existsSync(`${hatoTomlPath}.bak`), true);

    const audits = repo.listConfigAuditLogs("owner", 10);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.tier, 2);
    assert.equal(audits[0]?.channel, "qq");
    assert.equal(audits[0]?.ticketId, reqDetails.ticketId);
    assert.match(audits[0]?.diffJson ?? "", /always_default/);
    assert.ok(audits[0]?.backupPath);

    // 5. Token replay fails once ticket is completed
    const replayRes = await confirmService.tryHandleConfirmText(
      "owner",
      `确认 ${reqDetails.ticketId} ${meta.confirmToken}`,
    );
    assert.equal(replayRes.handled, true);
    assert.match(replayRes.reply ?? "", /无需确认/);

    // 6. Expired TTL ticket auto-cancels even with valid token
    const expiredReq = await confirmService.requestConfirm({
      canonicalUserId: "owner",
      channel: "qq",
      kind: "self_config",
      briefTitle: "expired test",
      progressNote: "waiting",
      promptText: "expired",
      ttlMs: 1000,
      requireExplicitTokenOnText: true,
      payload: {
        kind: "self_config",
        action: { action: "patch_hato", config_patch: { worker: { routing_mode: "smart" } } },
      },
    });
    const expRow = repo.getTicket(expiredReq.ticketId)!;
    const expParsed = JSON.parse(expRow.resultJson!) as Record<string, unknown>;
    expParsed.confirm_expires_at = Date.now() - 5000;
    repo.updateTicket(expiredReq.ticketId, { resultJson: JSON.stringify(expParsed) });

    const expAttempt = await confirmService.tryHandleConfirmText(
      "owner",
      `确认 ${expiredReq.ticketId} ${expiredReq.confirmToken}`,
    );
    assert.equal(expAttempt.handled, true);
    assert.match(expAttempt.reply ?? "", /超过有效期/);
    assert.equal(repo.getTicket(expiredReq.ticketId)?.status, "cancelled");
  } finally {
    dbHandle.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
