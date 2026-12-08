import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_SKILLS_DIR,
  assertAgyPersonaCompliance,
  loadHatoConfig,
  resolveHindsightConfig,
  resolveMemoryEchoConfig,
  resolvePromptDisabled,
  resolvePromptOrder,
  resolveTavilySearchConfig,
  resolveWebConsoleConfig,
  validateHatoConfigObject,
  type HatoConfig,
} from "../config/app.js";
import {
  AGY_PERSONA_SLOT_ERROR,
  isAgyPersonaActive,
  resolveEffectiveSlotViews,
} from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import type { ModelsDevRegistry } from "../config/models-dev.js";
import type { ConfigMutationService } from "../config/mutation.js";
import { isForbiddenSecretEnvName, readEnvMap, writeHatoConfig } from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import { buildSystemInjectedPromptText } from "../persona/context.js";
import {
  deletePromptBlock,
  loadLayeredPrompts,
  normalizePromptBlockFilename,
  upsertPromptBlock,
} from "../persona/prompts.js";
import { formatSkillsIndexBlock, loadZoneSkills } from "../skills/loader.js";
import { summarizeError } from "../utils/logger.js";
import {
  HttpStatusError,
  consoleAuthPolicy,
  maskSecretPreview,
  readJsonBody,
  sendJson,
  type WebConsoleReloadResult,
} from "./http-utils.js";

export interface ConfigRoutesDeps {
  hatoConfigPath: string;
  envPath: string;
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getRepo: () => HatoRepository;
  configMutation: ConfigMutationService<WebConsoleReloadResult>;
  modelsDevRegistry: ModelsDevRegistry;
  reloadAll: () => Promise<WebConsoleReloadResult>;
  getBoundHost: () => string | undefined;
}

function collectKnownSecretEnvNames(
  envPath: string,
  hato: HatoConfig,
  registry: ModelRegistry,
): string[] {
  const envMap = readEnvMap(envPath);
  const consoleCfg = resolveWebConsoleConfig(hato);
  const hindsightApiKeyEnv = resolveHindsightConfig(hato).apiKeyEnv;
  const keys = new Set<string>([
    hato.gateway.telegram.bot_token_env,
    hato.gateway.qq.client_secret_env,
    resolveTavilySearchConfig(hato).apiKeyEnv,
    resolveMemoryEchoConfig(hato).apiKeyEnv,
    ...(hindsightApiKeyEnv ? [hindsightApiKeyEnv] : []),
    ...registry.listProviders().map((p) => p.apiKeyEnv),
    ...(consoleCfg.authTokenEnv ? [consoleCfg.authTokenEnv] : []),
    ...Object.keys(envMap),
  ]);
  return [...keys].filter((k) => k.trim().length > 0).sort();
}

export function buildPromptLayersSnapshot(
  repo: HatoRepository,
  hatoConfig: HatoConfig,
) {
  const layered = loadLayeredPrompts(
    hatoConfig.paths.prompts_dir,
    resolvePromptOrder(hatoConfig),
    resolvePromptDisabled(hatoConfig),
  );
  const personalSkills = loadZoneSkills(
    hatoConfig.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR,
    "personal",
  );
  const systemInjectedText = buildSystemInjectedPromptText(
    repo,
    formatSkillsIndexBlock(personalSkills),
    "",
    {
      enabled: hatoConfig.gateway.bubbles.enabled,
      maxPerTurn: hatoConfig.gateway.bubbles.max_per_turn,
      delimiter: hatoConfig.gateway.bubbles.delimiter,
    },
  );
  return {
    layered,
    promptLayers: {
      mode: layered.mode,
      order: layered.order,
      disabled: layered.disabled,
      blocks: layered.blocks.map((b) => ({
        name: b.name,
        path: b.path,
        content: b.content,
        ...(b.defaultDisabled ? { defaultDisabled: true } : {}),
        chars: b.content.length,
      })),
      systemPath: layered.systemPath,
      systemText: layered.systemText,
      soulPath: layered.soulPath,
      soulText: layered.soulText,
      combinedText: layered.combinedText,
      systemInjectedText,
    },
  };
}

export async function handleGetConfig(
  deps: ConfigRoutesDeps,
  res: ServerResponse,
): Promise<void> {
  const hatoConfig = deps.getConfig();
  const modelsRegistry = deps.getModelRegistry();
  const modelsConfig = modelsRegistry.getFileConfig();
  modelsConfig.slots = modelsRegistry.getEffectiveSlots();
  const effectiveThinking = modelsRegistry.getEffectiveSlotThinkingMap();
  if (Object.keys(effectiveThinking).length > 0) {
    modelsConfig.slot_thinking = effectiveThinking;
  } else {
    delete modelsConfig.slot_thinking;
  }
  const { layered, promptLayers } = buildPromptLayersSnapshot(deps.getRepo(), hatoConfig);
  const promptPath = layered.soulPath;
  const promptText = layered.soulText;

  const envMap = readEnvMap(deps.envPath);
  const knownKeys = collectKnownSecretEnvNames(deps.envPath, hatoConfig, modelsRegistry);
  const secretStates = knownKeys.map((key) => {
    const val = envMap[key]?.trim() || process.env[key]?.trim() || "";
    return {
      key,
      configured: val.length > 0,
      masked: val ? maskSecretPreview(val) : "",
    };
  });

  sendJson(res, 200, {
    ok: true,
    hatoConfig,
    modelsConfig,
    promptPath,
    promptText,
    promptLayers,
    secretStates,
  });
}

export async function handleSaveHato(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as { config?: unknown };
  const validated = validateHatoConfigObject(payload.config, deps.hatoConfigPath);
  try {
    assertAgyPersonaCompliance(validated);
  } catch (err) {
    throw new HttpStatusError(400, err instanceof Error ? err.message : String(err));
  }
  const cfg = resolveWebConsoleConfig(validated);
  const auth = consoleAuthPolicy(cfg, deps.getBoundHost() ?? cfg.host);
  if (cfg.enabled && auth.required && !auth.token) {
    throw new HttpStatusError(
      400,
      "Set the Web Console token before saving this authentication or bind configuration.",
    );
  }
  const writeRes = await deps.configMutation.writeHatoConfigAndReload(validated, { backup: true });
  sendJson(res, 200, {
    ok: true,
    path: writeRes.path,
    backupPath: writeRes.backupPath,
    ...writeRes.reload,
  });
}

export async function handleSaveModels(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as { config?: unknown };
  const writeRes = await deps.configMutation.writeModelsConfigAndReload(
    payload.config as ReturnType<ModelRegistry["getFileConfig"]>,
    { backup: true },
  );
  sendJson(res, 200, {
    ok: true,
    path: writeRes.path,
    backupPath: writeRes.backupPath,
    ...writeRes.reload,
  });
}

export async function handleSaveThinking(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as { slot?: unknown; level?: unknown };
  const slot = typeof payload.slot === "string" ? payload.slot.trim() : "";
  if (!slot) {
    sendJson(res, 400, { ok: false, error: "请提供有效的模型槽位" });
    return;
  }
  if (slot === "persona" && isAgyPersonaActive(deps.getConfig())) {
    sendJson(res, 400, { ok: false, error: AGY_PERSONA_SLOT_ERROR });
    return;
  }
  const level = typeof payload.level === "string" ? payload.level.trim() : null;
  try {
    const { result: updated } = await deps.configMutation.setModelSlotThinkingAndReload(
      slot,
      level,
      { backup: true },
    );
    sendJson(res, 200, {
      ok: true,
      ...updated,
      slots: resolveEffectiveSlotViews(deps.getConfig(), deps.getModelRegistry()),
    });
  } catch (err) {
    sendJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function handleModelsDevLookup(
  deps: Pick<ConfigRoutesDeps, "modelsDevRegistry">,
  parsedUrl: URL,
  res: ServerResponse,
): Promise<void> {
  const ref = parsedUrl.searchParams.get("ref")?.trim() ?? "";
  if (!ref) {
    sendJson(res, 400, { ok: false, error: "请提供 models.dev 映射 ID (ref)" });
    return;
  }
  const refresh = parsedUrl.searchParams.get("refresh") === "1";
  try {
    const metadata = await deps.modelsDevRegistry.lookup(ref, refresh);
    if (!metadata) {
      sendJson(res, 404, {
        ok: false,
        error: `未在 models.dev 找到 "${ref}"，请检查格式（如 openai/gpt-4o）或尝试搜索`,
      });
      return;
    }
    sendJson(res, 200, { ok: true, metadata });
  } catch (err) {
    const message = summarizeError(err);
    const status = message.includes("无效的 models.dev 映射 ID") ? 400 : 502;
    sendJson(res, status, { ok: false, error: message });
  }
}

export async function handleModelsDevSearch(
  deps: Pick<ConfigRoutesDeps, "modelsDevRegistry">,
  parsedUrl: URL,
  res: ServerResponse,
): Promise<void> {
  const q = parsedUrl.searchParams.get("q") ?? "";
  const rawLimit = Number(parsedUrl.searchParams.get("limit") ?? "15");
  const limit = Number.isFinite(rawLimit) ? rawLimit : 15;
  try {
    const items = await deps.modelsDevRegistry.search(q, limit);
    sendJson(res, 200, { ok: true, items });
  } catch (err) {
    sendJson(res, 502, { ok: false, error: summarizeError(err) });
  }
}

function buildUpdatedPromptsConfig(
  deps: Pick<ConfigRoutesDeps, "hatoConfigPath">,
  base: HatoConfig,
  nextPrompts: { order: string[]; disabled: string[] },
): HatoConfig {
  const cleanedOrder = nextPrompts.order.map((s) => s.trim()).filter(Boolean);
  const cleanedDisabled = nextPrompts.disabled.map((s) => s.trim()).filter(Boolean);
  const nextConfig: HatoConfig = {
    ...base,
    prompts: {
      order: cleanedOrder,
      ...(cleanedDisabled.length > 0 ? { disabled: cleanedDisabled } : {}),
    },
  };
  return validateHatoConfigObject(nextConfig, deps.hatoConfigPath);
}

function persistPromptsSectionUnqueued(
  deps: Pick<ConfigRoutesDeps, "hatoConfigPath" | "getConfig">,
  nextPrompts: { order: string[]; disabled: string[] },
): void {
  const absPath = resolve(deps.hatoConfigPath);
  const base = existsSync(absPath) ? loadHatoConfig(deps.hatoConfigPath) : deps.getConfig();
  const validated = buildUpdatedPromptsConfig(deps, base, nextPrompts);
  writeHatoConfig(deps.hatoConfigPath, validated, { backup: true });
}

export async function handleSavePrompt(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as { promptText?: unknown };
  const promptText = payload.promptText;
  if (typeof promptText !== "string") {
    sendJson(res, 400, { ok: false, error: "promptText must be a string" });
    return;
  }

  const { absPromptPath, backupPath, reloadRes } = await deps.configMutation.runExclusive(
    async () => {
      const hato = deps.getConfig();
      const { layered } = buildPromptLayersSnapshot(deps.getRepo(), hato);
      const promptPath = layered.soulPath;
      mkdirSync(dirname(promptPath), { recursive: true });
      let bak: string | undefined;
      if (existsSync(promptPath)) {
        bak = `${promptPath}.bak`;
        copyFileSync(promptPath, bak);
      }
      writeFileSync(promptPath, promptText, "utf8");
      const reload = await deps.reloadAll();
      return { absPromptPath: promptPath, backupPath: bak, reloadRes: reload };
    },
  );
  const nextHato = deps.getConfig();
  const nextSnapshot = buildPromptLayersSnapshot(deps.getRepo(), nextHato);
  sendJson(res, 200, {
    ok: true,
    path: absPromptPath,
    backupPath,
    hatoConfig: nextHato,
    promptPath: nextSnapshot.layered.soulPath,
    promptText: nextSnapshot.layered.soulText,
    promptLayers: nextSnapshot.promptLayers,
    ...reloadRes,
  });
}

export async function handleSavePromptOrder(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as { order?: unknown; disabled?: unknown };
  if (
    !Array.isArray(payload.order) ||
    !payload.order.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    sendJson(res, 400, { ok: false, error: "order 必须是非空字符串数组" });
    return;
  }
  if (
    payload.disabled !== undefined &&
    (!Array.isArray(payload.disabled) ||
      !payload.disabled.every((item) => typeof item === "string" && item.trim().length > 0))
  ) {
    sendJson(res, 400, { ok: false, error: "disabled 必须是非空字符串数组" });
    return;
  }

  const cur = deps.getConfig();
  const nextOrder = (payload.order as string[]).map((s) => s.trim());
  const nextDisabled =
    payload.disabled !== undefined
      ? (payload.disabled as string[]).map((s) => s.trim())
      : resolvePromptDisabled(cur);

  const writeRes = await deps.configMutation.patchHatoConfigAndReload(
    (base) => buildUpdatedPromptsConfig(deps, base, { order: nextOrder, disabled: nextDisabled }),
    { backup: true },
  );
  const nextHato = deps.getConfig();
  const nextSnapshot = buildPromptLayersSnapshot(deps.getRepo(), nextHato);
  sendJson(res, 200, {
    ok: true,
    path: writeRes.path,
    backupPath: writeRes.backupPath,
    hatoConfig: nextHato,
    promptPath: nextSnapshot.layered.soulPath,
    promptText: nextSnapshot.layered.soulText,
    promptLayers: nextSnapshot.promptLayers,
    ...writeRes.reload,
  });
}

export async function handleUpsertPromptBlock(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as {
    name?: unknown;
    content?: unknown;
    enabled?: unknown;
  };
  if (typeof payload.name !== "string" || !payload.name.trim()) {
    sendJson(res, 400, { ok: false, error: "提示词名称不能为空" });
    return;
  }
  if (typeof payload.content !== "string") {
    sendJson(res, 400, { ok: false, error: "content 必须为字符串" });
    return;
  }

  const rawName = payload.name;
  const content = payload.content;
  const enabledInput = payload.enabled;
  const { blockRes, reloadRes } = await deps.configMutation.runExclusive(async () => {
    const hato = deps.getConfig();
    const writtenBlock = upsertPromptBlock(hato.paths.prompts_dir, rawName, content);
    const token = `block:${writtenBlock.name}`;
    const bare = writtenBlock.name.endsWith(".md") ? writtenBlock.name.slice(0, -3) : writtenBlock.name;

    const currentOrder = resolvePromptOrder(hato);
    const nextOrder = [...currentOrder];
    const hasWildcard = nextOrder.includes("blocks");
    const hasExplicit = nextOrder.some((t) => t === token || t === `block:${bare}`);
    if (!hasWildcard && !hasExplicit) {
      nextOrder.push(token);
    }

    let nextDisabled = [...resolvePromptDisabled(hato)];
    if (typeof enabledInput === "boolean") {
      nextDisabled = nextDisabled.filter(
        (t) => t !== token && t !== `block:${bare}` && t !== writtenBlock.name && t !== bare,
      );
      if (!enabledInput) {
        nextDisabled.push(token);
      }
    }

    if (nextOrder.length !== currentOrder.length || typeof enabledInput === "boolean") {
      persistPromptsSectionUnqueued(deps, { order: nextOrder, disabled: nextDisabled });
    }
    const reload = await deps.reloadAll();
    return { blockRes: writtenBlock, reloadRes: reload };
  });
  const nextHato = deps.getConfig();
  const nextSnapshot = buildPromptLayersSnapshot(deps.getRepo(), nextHato);
  sendJson(res, 200, {
    ok: true,
    block: blockRes,
    hatoConfig: nextHato,
    promptPath: nextSnapshot.layered.soulPath,
    promptText: nextSnapshot.layered.soulText,
    promptLayers: nextSnapshot.promptLayers,
    ...reloadRes,
  });
}

export async function handleDeletePromptBlock(
  deps: ConfigRoutesDeps,
  parsedUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let rawName = parsedUrl.searchParams.get("name") ?? "";
  if (!rawName.trim()) {
    try {
      const body = (await readJsonBody(req)) as { name?: unknown };
      if (typeof body.name === "string") rawName = body.name;
    } catch {
      // Optional body when DELETE uses query param
    }
  }
  if (!rawName.trim()) {
    sendJson(res, 400, { ok: false, error: "缺少要删除的提示词名称 name" });
    return;
  }

  const out = await deps.configMutation.runExclusive(async () => {
    const hato = deps.getConfig();
    const filename = normalizePromptBlockFilename(rawName);
    const bare = filename.endsWith(".md") ? filename.slice(0, -3) : filename;
    const token = `block:${filename}`;
    const delRes = deletePromptBlock(hato.paths.prompts_dir, filename);
    if (!delRes.deleted) {
      return { missing: true as const, filename };
    }

    const currentOrder = resolvePromptOrder(hato);
    const currentDisabled = resolvePromptDisabled(hato);
    const isMatch = (t: string) =>
      t === token || t === `block:${bare}` || t === filename || t === bare;
    const nextOrder = currentOrder.filter((t) => !isMatch(t));
    const nextDisabled = currentDisabled.filter((t) => !isMatch(t));
    if (nextOrder.length !== currentOrder.length || nextDisabled.length !== currentDisabled.length) {
      persistPromptsSectionUnqueued(deps, {
        order: nextOrder.length > 0 ? nextOrder : ["blocks", "system", "soul"],
        disabled: nextDisabled,
      });
    }
    const reloadRes = await deps.reloadAll();
    return { missing: false as const, delRes, reloadRes };
  });
  if (out.missing) {
    sendJson(res, 404, { ok: false, error: `提示词块 blocks/${out.filename} 不存在` });
    return;
  }
  const nextHato = deps.getConfig();
  const nextSnapshot = buildPromptLayersSnapshot(deps.getRepo(), nextHato);
  sendJson(res, 200, {
    ok: true,
    ...out.delRes,
    hatoConfig: nextHato,
    promptPath: nextSnapshot.layered.soulPath,
    promptText: nextSnapshot.layered.soulText,
    promptLayers: nextSnapshot.promptLayers,
    ...out.reloadRes,
  });
}

export async function handleSaveSecrets(
  deps: ConfigRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const payload = (await readJsonBody(req)) as { updates?: Record<string, unknown> };
  const updatesInput = payload.updates ?? {};
  const updates: Record<string, string | null | undefined> = {};

  for (const [key, val] of Object.entries(updatesInput)) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    if (isForbiddenSecretEnvName(cleanKey)) {
      throw new HttpStatusError(400, `Forbidden secret environment variable name "${cleanKey}"`);
    }
    if (val === null || (typeof val === "string" && val.trim() === "")) {
      updates[cleanKey] = null;
    } else if (typeof val === "string") {
      updates[cleanKey] = val.trim();
    }
  }

  const { writtenKeys, deletedKeys, reload: reloadRes } =
    await deps.configMutation.mergeEnvAndReload(updates);

  const envMap = readEnvMap(deps.envPath);
  const knownKeys = collectKnownSecretEnvNames(
    deps.envPath,
    deps.getConfig(),
    deps.getModelRegistry(),
  );
  const secretStates = knownKeys.map((key) => {
    const val = envMap[key]?.trim() || process.env[key]?.trim() || "";
    return {
      key,
      configured: val.length > 0,
      masked: val ? maskSecretPreview(val) : "",
    };
  });

  sendJson(res, 200, {
    ok: true,
    writtenKeys,
    deletedKeys,
    secretStates,
    ...reloadRes,
  });
}
