import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertAgyPersonaCompliance,
  isWorkerBackendEnabled,
  listEnabledWorkerBackends,
  loadHatoConfig,
  resolveEffectiveDefaultBackend,
  resolveMemoryCuratorConfig,
  resolveMemoryEchoConfig,
  resolveMemoryProvider,
  resolveMemoryRecallConfig,
  resolvePersonaLoopConfig,
  resolvePromptDisabled,
  resolvePromptOrder,
  resolveTavilySearchConfig,
  resolveWebBrowserConfig,
  resolveWebFetchConfig,
  resolveWorkerExecutionMode,
  resolveWorkerVmWorkdir,
  validateHatoConfigObject,
  type HatoConfig,
} from "../config/app.js";
import {
  AGY_PERSONA_SLOT_ERROR,
  isAgyPersonaActive,
  resolveEffectiveSlotViews,
} from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import { ConfigMutationService } from "../config/mutation.js";
import { updateModelSlotInFile, updateModelSlotThinkingInFile } from "../config/store.js";
import type { HatoRepository } from "../db/repo.js";
import { logInfo } from "../utils/logger.js";
import {
  probePersonaAgyModels,
  verifyExternalCliBackend,
  type ExternalCliBackend,
  type PersonaAgyModelsProbeResult,
} from "../worker/cli-probe.js";
import {
  deletePromptBlock,
  loadLayeredPrompts,
  upsertPromptBlock,
  writeFileWithBackup,
} from "./prompts.js";

export type SelfConfigTier = 0 | 1 | 2;

export interface SelfConfigDiffEntry {
  path: string;
  before: unknown;
  after: unknown;
  tier: 1 | 2;
}

export interface SelfConfigAuditContext {
  canonicalUserId?: string;
  actor?: string;
  channel?: string;
  ticketId?: string;
}

/**
 * Tier 1 allowlisted soft runtime configuration paths in `hato.toml`.
 */
export const TIER1_SELF_CONFIG_PATHS = new Set<string>([
  "prompts.order",
  "prompts.disabled",
  "owner.timezone",
  "owner.proactive_channel",
  "owner.quiet_hours.start",
  "owner.quiet_hours.end",
  "gateway.debounce_ms",
  "gateway.bubbles.enabled",
  "gateway.bubbles.max_per_turn",
  "gateway.bubbles.delay_ms_range",
  "gateway.bubbles.delimiter",
  "gateway.retry.max_retries",
  "gateway.retry.initial_delay_ms",
  "gateway.retry.backoff_multiplier",
  "gateway.retry.max_delay_ms",
  "gateway.retry.jitter",
  "context.hot_messages_high_watermark",
  "context.hot_messages_keep_after_compact",
  "context.min_messages_to_compact",
  "context.pre_compact_after_minutes",
  "context.idle_commit_after_minutes",
  "context.clear_mode",
  "context.compaction_mode",
  "context.scheduled_clear_time",
  "context.scheduled_defer_minutes",
  "context.gap_marker_threshold_minutes",
  "context.lookback.max_step_count",
  "context.lookback.max_total_messages",
  "context.lookback.max_hours",
  "memory.provider",
  "memory.recall.mode",
  "memory.recall.max_results",
  "memory.recall.min_query_chars",
  "memory.curator.enabled",
  "memory.curator.idle_retain_after_minutes",
  "memory.curator.batch_message_threshold",
  "memory.curator.max_batch_messages",
  "memory.memoryecho.enabled",
  "memory.memoryecho.timeout_ms",
  "memory.memoryecho.auto_create_vaults",
  "memory.open_loops.defer_after_chat_minutes",
  "memory.open_loops.max_unanswered_streak",
  "web.max_tool_calls_per_turn",
  "web.max_consecutive_failures",
  "web.search.enabled",
  "web.search.max_results",
  "web.search.search_depth",
  "web.fetch.enabled",
  "web.fetch.timeout_ms",
  "web.fetch.max_chars",
  "web.browser.enabled",
  "web.browser.max_steps",
  "web.browser.action_timeout_ms",
  "web.browser.idle_timeout_minutes",
  "web.browser.model_slot",
]);

const EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND: Record<string, ExternalCliBackend> = {
  codex_cli: "codex-cli",
  antigravity_cli: "antigravity-cli",
  opencode_v2: "opencode-v2",
  external_pi: "external-pi",
  claude_code: "claude-code",
};

/**
 * Tier 2 high-sensitivity allowlisted configuration paths in `hato.toml`
 * (require preflight probing, exact field diff, short-lived one-time confirmation token, and audit ledger).
 */
export const TIER2_SELF_CONFIG_PATHS = new Set<string>([
  "worker.default_backend",
  "worker.routing_mode",
  "persona.agy.model",
  "persona.agy.effort",
  ...Object.keys(EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND).flatMap((key) => [
    `worker.external_cli.${key}.enabled`,
    `worker.external_cli.${key}.model`,
    `worker.external_cli.${key}.effort`,
  ]),
]);

export const ALLOWED_SELF_CONFIG_PATHS = new Set<string>([
  ...TIER1_SELF_CONFIG_PATHS,
  ...TIER2_SELF_CONFIG_PATHS,
]);

const HARD_DENIED_PREFIXES = [
  "worker.execution_mode",
  "worker.vm_workdir",
  "worker.sandbox",
  "persona.loop",
  "persona.agy.command",
  "persona.agy.acp_args",
  "persona.agy.app_data_dir",
  "persona.agy.allow_builtin_tools",
  "persona.agy.builtin_readonly_paths",
  "persona.agy.core_tools_only",
  "persona.agy.env",
  "owner.channels",
  "paths",
  "network",
  "web.console",
  "worker.external_cli.allowed_repos",
  "worker.external_cli.reuse_host_auth_and_provider",
  "worker.external_cli.inherit_host_mcp",
  "worker.external_cli.host_mcp_allowlist",
  "worker.external_cli.permission_preset",
  "worker.external_cli.env",
];

const HARD_DENIED_SEGMENTS = new Set([
  "execution_mode",
  "skip_permissions",
  "approval",
  "permission_preset",
  "permission_mode",
  "auto",
  "sandbox",
  "command",
  "acp_args",
  "env",
  "base_url",
  "allow_builtin_tools",
  "builtin_readonly_paths",
  "core_tools_only",
  "app_data_dir",
  "vm_workdir",
]);

/**
 * Hard security boundary denylist: returns true for privilege-escalation, permission-bypass,
 * binary execution, network/proxy, secret env var, and channel identity paths that may NEVER
 * be self-edited via `self_config`.
 */
export function isHardDeniedSelfConfigPath(path: string): boolean {
  const lower = path.trim().toLowerCase();
  if (!lower) return true;
  if (HARD_DENIED_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}.`))) {
    return true;
  }
  const segments = lower.split(".");
  return segments.some(
    (seg) =>
      HARD_DENIED_SEGMENTS.has(seg) ||
      seg.endsWith("_env") ||
      seg.endsWith("_token") ||
      seg.endsWith("_secret") ||
      seg.endsWith("_key"),
  );
}

/**
 * Classify a `self_config` request into Tier 0 (read/silent), Tier 1 (standard confirmation),
 * or Tier 2 (high-sensitivity confirmation with preflight, exact diff, short TTL, one-time token).
 */
export function classifySelfConfigTier(input: SelfConfigInput): SelfConfigTier {
  if (isSilentSelfConfigAction(input.action)) {
    return 0;
  }
  if (input.action === "patch_hato" && isPlainRecord(input.config_patch)) {
    const leafPaths = collectPatchLeafPaths(input.config_patch);
    if (leafPaths.some((p) => TIER2_SELF_CONFIG_PATHS.has(p))) {
      return 2;
    }
  }
  return 1;
}

function getConfigValueAtPath(obj: unknown, dotPath: string): unknown {
  let cursor: unknown = obj;
  for (const seg of dotPath.split(".")) {
    if (!isPlainRecord(cursor) || !(seg in cursor)) {
      return undefined;
    }
    cursor = cursor[seg];
  }
  return cursor;
}

function formatDiffValue(value: unknown): string {
  if (value === undefined) return "(unset)";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function buildConfigPatchDiff(
  baseConfig: unknown,
  mergedConfig: unknown,
  leafPaths: readonly string[],
): SelfConfigDiffEntry[] {
  return leafPaths.map((path) => ({
    path,
    before: getConfigValueAtPath(baseConfig, path),
    after: getConfigValueAtPath(mergedConfig, path),
    tier: TIER2_SELF_CONFIG_PATHS.has(path) ? 2 : 1,
  }));
}

export interface SelfConfigDeps {
  hatoConfigPath: string;
  getHatoConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  repo: HatoRepository;
  onReloadRuntime: () => Promise<void>;
  configMutation?: ConfigMutationService;
  onThinkingUpdated?: (slot: string, effectiveLevel: string) => void;
  verifyExternalCli?: (
    backend: ExternalCliBackend,
    config: HatoConfig,
  ) => Promise<{ ok: boolean; reason?: string }>;
  probePersonaAgy?: (config: HatoConfig) => Promise<PersonaAgyModelsProbeResult>;
  getProxyEnv?: () => Record<string, string>;
}

export type SelfConfigAction =
  | "inspect"
  | "patch_hato"
  | "set_model_slot"
  | "set_thinking_level"
  | "edit_soul"
  | "upsert_prompt_block"
  | "delete_prompt_block"
  | "set_relationship_fact"
  | "delete_relationship_fact";

/**
 * Self-config actions that execute immediately without popping up a high-risk confirmation prompt.
 */
export const SILENT_SELF_CONFIG_ACTIONS = new Set<SelfConfigAction>([
  "inspect",
  "set_relationship_fact",
  "delete_relationship_fact",
]);

/**
 * Returns true if the given `self_config` action should execute silently without user confirmation.
 */
export function isSilentSelfConfigAction(action: SelfConfigAction): boolean {
  return SILENT_SELF_CONFIG_ACTIONS.has(action);
}

export interface SelfConfigInput {
  action: SelfConfigAction;
  config_patch?: Record<string, unknown>;
  slot?: string;
  target?: string;
  thinking_level?: string;
  content?: string;
  append_note?: string;
  block_name?: string;
  fact_key?: string;
  fact_value?: string;
}

export interface SelfConfigOutput {
  ok: boolean;
  summary: string;
  details: Record<string, unknown>;
}

const VALID_THINKING_LEVELS = new Set(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function truncateTitle(text: string, maxLen = 48): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

export type SelfConfigValidationResult =
  | {
      ok: true;
      tier: SelfConfigTier;
      summaryTitle: string;
      promptText: string;
      diff?: SelfConfigDiffEntry[];
    }
  | { ok: false; summary: string; details: Record<string, unknown> };

/**
 * Validate a mutating self-config action without mutating files or DB,
 * and build a human-readable confirmation title, exact diff, and preview text.
 */
export function validateSelfConfigInput(
  deps: SelfConfigDeps,
  input: SelfConfigInput,
): SelfConfigValidationResult {
  const cfg = deps.getHatoConfig();
  const registry = deps.getModelRegistry();

  if (input.action === "patch_hato") {
    if (!input.config_patch || typeof input.config_patch !== "object" || Array.isArray(input.config_patch)) {
      return {
        ok: false,
        summary: "patch_hato 必须提供对象格式的 config_patch。",
        details: { ok: false },
      };
    }
    const leafPaths = collectPatchLeafPaths(input.config_patch);
    if (leafPaths.length === 0) {
      return {
        ok: false,
        summary: "config_patch 为空，未执行任何修改。",
        details: { ok: false },
      };
    }
    const disallowed = leafPaths.filter(
      (p) => isHardDeniedSelfConfigPath(p) || !ALLOWED_SELF_CONFIG_PATHS.has(p),
    );
    if (disallowed.length > 0) {
      return {
        ok: false,
        summary: `拒绝修改受保护配置路径: ${disallowed.join(", ")}。仅允许调整白名单内的运行参数（可通过 action="inspect" 查看可改路径）。`,
        details: { ok: false, disallowed },
      };
    }
    const baseCfg = existsSync(resolve(deps.hatoConfigPath))
      ? loadHatoConfig(deps.hatoConfigPath)
      : cfg;
    const merged = deepMergeAllowedConfig(baseCfg, input.config_patch) as HatoConfig;
    try {
      validateHatoConfigObject(merged, deps.hatoConfigPath);
      assertAgyPersonaCompliance(merged);
    } catch (err) {
      return {
        ok: false,
        summary: `配置校验失败: ${err instanceof Error ? err.message : String(err)}`,
        details: { ok: false },
      };
    }
    const diff = buildConfigPatchDiff(baseCfg, merged, leafPaths).filter(
      (d) => JSON.stringify(d.before) !== JSON.stringify(d.after),
    );
    if (diff.length === 0) {
      return {
        ok: false,
        summary: "配置未发生实际变更（与当前生效值相同），已跳过确认。",
        details: { ok: false, unchanged: true },
      };
    }
    const tier: SelfConfigTier = diff.some((d) => d.tier === 2) ? 2 : 1;
    const diffLines = diff.map(
      (d) => `- [Tier ${d.tier}] ${d.path}: ${formatDiffValue(d.before)} -> ${formatDiffValue(d.after)}`,
    );
    const summaryTitle = truncateTitle(
      tier === 2
        ? `[高敏] 修改配置 ${diff.map((d) => d.path).join(", ")}`
        : `修改配置 ${diff.map((d) => d.path).join(", ")}`,
    );
    const promptText =
      tier === 2
        ? `[高敏配置变更 · Tier 2 · 5 分钟内有效]\n请求修改 hato.toml 配置项：\n${diffLines.join("\n")}`
        : `请求修改 hato.toml 配置项：\n${diffLines.join("\n")}`;
    return { ok: true, tier, summaryTitle, promptText, diff };
  }

  if (input.action === "set_model_slot") {
    const slot = input.slot?.trim() ?? "";
    const target = input.target?.trim() ?? "";
    if (!slot || !target) {
      return {
        ok: false,
        summary: "set_model_slot 需要同时提供 slot 与 target（格式: <provider>/<model_id>）。",
        details: { ok: false },
      };
    }
    if (slot === "persona" && isAgyPersonaActive(cfg)) {
      return {
        ok: false,
        summary: AGY_PERSONA_SLOT_ERROR,
        details: { ok: false, slot },
      };
    }
    const validSlots = new Set<string>(registry.listSlots().map((s) => s.slot));
    if (!validSlots.has(slot)) {
      return {
        ok: false,
        summary: `未知的模型槽位: ${slot}`,
        details: { ok: false, slot },
      };
    }
    const validTargets = new Set(registry.listTargets());
    if (!validTargets.has(target)) {
      return {
        ok: false,
        summary: `未知的模型目标: ${target}`,
        details: { ok: false, target },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`切换模型 ${slot} -> ${target}`),
      promptText: `请求将模型槽位 ${slot} 切换为 ${target}。`,
    };
  }

  if (input.action === "set_thinking_level") {
    const slot = input.slot?.trim() || "persona";
    const level = input.thinking_level?.trim() ?? "";
    if (!level || !VALID_THINKING_LEVELS.has(level)) {
      return {
        ok: false,
        summary: "set_thinking_level 需要提供 thinking_level（auto/off/minimal/low/medium/high/xhigh/max）。",
        details: { ok: false },
      };
    }
    if (slot === "persona" && isAgyPersonaActive(cfg)) {
      return {
        ok: false,
        summary: AGY_PERSONA_SLOT_ERROR,
        details: { ok: false, slot },
      };
    }
    const validSlots = new Set<string>(registry.listSlots().map((s) => s.slot));
    if (!validSlots.has(slot)) {
      return {
        ok: false,
        summary: `未知的模型槽位: ${slot}`,
        details: { ok: false, slot },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`调整思考强度 ${slot}=${level}`),
      promptText: `请求将槽位 ${slot} 的思考强度设置为 ${level}。`,
    };
  }

  if (input.action === "edit_soul") {
    const hasContent = typeof input.content === "string" && input.content.trim().length > 0;
    const hasAppend = typeof input.append_note === "string" && input.append_note.trim().length > 0;
    if (!hasContent && !hasAppend) {
      return {
        ok: false,
        summary: "edit_soul 需要提供 content（完整替换）或 append_note（追加一条设定）。",
        details: { ok: false },
      };
    }
    const preview = hasContent ? input.content!.trim() : `+ ${input.append_note!.trim()}`;
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(hasContent ? "更新人设 soul.md" : "追加人设 soul.md 设定"),
      promptText: `请求修改人设文件 soul.md：\n${preview.slice(0, 600)}`,
    };
  }

  if (input.action === "upsert_prompt_block") {
    const blockName = input.block_name?.trim() ?? "";
    const content = input.content?.trim() ?? "";
    if (!blockName || !content) {
      return {
        ok: false,
        summary: "upsert_prompt_block 需要提供 block_name 与非空 content。",
        details: { ok: false },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`写入提示词块 ${blockName}`),
      promptText: `请求写入提示词块 blocks/${blockName}：\n${content.slice(0, 600)}`,
    };
  }

  if (input.action === "delete_prompt_block") {
    const blockName = input.block_name?.trim() ?? "";
    if (!blockName) {
      return {
        ok: false,
        summary: "delete_prompt_block 需要提供 block_name。",
        details: { ok: false },
      };
    }
    const safeName = blockName.endsWith(".md") ? blockName : `${blockName}.md`;
    const blockPath = resolve(cfg.paths.prompts_dir, "blocks", safeName);
    if (!existsSync(blockPath)) {
      return {
        ok: false,
        summary: `提示词块 blocks/${safeName} 不存在。`,
        details: { ok: false, name: safeName },
      };
    }
    return {
      ok: true,
      tier: 1,
      summaryTitle: truncateTitle(`删除提示词块 ${safeName}`),
      promptText: `请求删除提示词块 blocks/${safeName}。`,
    };
  }

  if (input.action === "set_relationship_fact") {
    const key = input.fact_key?.trim() ?? "";
    const value = input.fact_value?.trim() ?? "";
    if (!key || !value) {
      return {
        ok: false,
        summary: "set_relationship_fact 需要提供 fact_key 与 fact_value。",
        details: { ok: false },
      };
    }
    return {
      ok: true,
      tier: 0,
      summaryTitle: truncateTitle(`写入关系约定 ${key}`),
      promptText: `请求写入固定关系约定：\n${key}: ${value}`,
    };
  }

  if (input.action === "delete_relationship_fact") {
    const key = input.fact_key?.trim() ?? "";
    if (!key) {
      return {
        ok: false,
        summary: "delete_relationship_fact 需要提供 fact_key。",
        details: { ok: false },
      };
    }
    const existing = deps.repo.listRelationshipFacts().some((f) => f.key === key);
    if (!existing) {
      return {
        ok: false,
        summary: `未找到固定关系约定 "${key}"。`,
        details: { ok: false, key },
      };
    }
    return {
      ok: true,
      tier: 0,
      summaryTitle: truncateTitle(`删除关系约定 ${key}`),
      promptText: `请求删除固定关系约定 "${key}"。`,
    };
  }

  return {
    ok: false,
    summary: `不支持的 self_config action: ${String(input.action)}`,
    details: { ok: false },
  };
}

/**
 * Validate + run fail-fast readiness checks for Tier 2 `self_config` mutations
 * (probing external CLIs or AGY models before generating a confirmation ticket).
 */
export async function preflightSelfConfigInput(
  deps: SelfConfigDeps,
  input: SelfConfigInput,
): Promise<SelfConfigValidationResult> {
  const validated = validateSelfConfigInput(deps, input);
  if (!validated.ok || input.action !== "patch_hato" || validated.tier !== 2) {
    return validated;
  }

  const cfg = deps.getHatoConfig();
  const baseCfg = existsSync(resolve(deps.hatoConfigPath))
    ? loadHatoConfig(deps.hatoConfigPath)
    : cfg;
  const merged = deepMergeAllowedConfig(baseCfg, input.config_patch!) as HatoConfig;

  if (
    merged.worker.default_backend !== "builtin-pi" &&
    !isWorkerBackendEnabled(merged, merged.worker.default_backend)
  ) {
    const backendKey = merged.worker.default_backend.replace(/-/g, "_");
    return {
      ok: false,
      summary: `不能将 worker.default_backend 切换到未启用的后端 "${merged.worker.default_backend}"，请同时开启 worker.external_cli.${backendKey}.enabled=true。`,
      details: { ok: false, backend: merged.worker.default_backend },
    };
  }

  const changedPaths = (validated.diff ?? []).map((d) => d.path);
  const impactedBackends = new Set<ExternalCliBackend>();
  if (
    changedPaths.includes("worker.default_backend") &&
    merged.worker.default_backend !== "builtin-pi"
  ) {
    impactedBackends.add(merged.worker.default_backend);
  }
  for (const path of changedPaths) {
    const match = /^worker\.external_cli\.([a-z0-9_]+)\.(enabled|model|effort)$/.exec(path);
    if (!match) continue;
    const backend = EXTERNAL_CLI_CONFIG_KEY_TO_BACKEND[match[1]!];
    if (backend && isWorkerBackendEnabled(merged, backend)) {
      impactedBackends.add(backend);
    }
  }

  const verifyFn =
    deps.verifyExternalCli ??
    ((backend: ExternalCliBackend, nextConfig: HatoConfig) =>
      verifyExternalCliBackend(backend, nextConfig, { force: true }));
  for (const backend of impactedBackends) {
    const probe = await verifyFn(backend, merged);
    if (!probe.ok) {
      return {
        ok: false,
        summary: `外部 CLI 后端 "${backend}" 探活未通过，已阻止生成确认单：${probe.reason ?? "不可用"}`,
        details: { ok: false, probeFailed: true, backend, reason: probe.reason },
      };
    }
  }

  if (changedPaths.some((p) => p.startsWith("persona.agy."))) {
    const probeAgyFn =
      deps.probePersonaAgy ??
      ((nextConfig: HatoConfig) =>
        probePersonaAgyModels(nextConfig, { proxyEnv: deps.getProxyEnv?.() }));
    const agyProbe = await probeAgyFn(merged);
    if (!agyProbe.installed || agyProbe.error) {
      return {
        ok: false,
        summary: `AGY 主对话引擎探活失败，已阻止生成确认单：${agyProbe.error ?? `未检测到 ${agyProbe.command}`}`,
        details: { ok: false, probeFailed: true, backend: "persona_agy" },
      };
    }
    if (changedPaths.includes("persona.agy.model") && agyProbe.models.length > 0) {
      const targetModel = resolvePersonaLoopConfig(merged).agy.model;
      if (!agyProbe.models.some((m) => m.id === targetModel)) {
        return {
          ok: false,
          summary: `AGY 不支持目标模型 "${targetModel}"。可用模型：${agyProbe.models.map((m) => m.id).join(", ")}`,
          details: {
            ok: false,
            probeFailed: true,
            backend: "persona_agy",
            targetModel,
            availableModels: agyProbe.models.map((m) => m.id),
          },
        };
      }
    }
  }

  return validated;
}

function recordConfigAudit(
  deps: SelfConfigDeps,
  auditContext: SelfConfigAuditContext | undefined,
  params: {
    tier: 0 | 1 | 2;
    action: SelfConfigAction;
    summary: string;
    diff: unknown;
    backupPath?: string | null;
    status?: "applied" | "rejected" | "failed";
  },
): void {
  if (typeof deps.repo?.insertConfigAuditLog !== "function") return;
  const canonicalUserId =
    auditContext?.canonicalUserId?.trim() ||
    deps.getHatoConfig().owner.canonical_user_id ||
    "owner";
  deps.repo.insertConfigAuditLog({
    canonicalUserId,
    actor: auditContext?.actor?.trim() || "owner",
    channel: auditContext?.channel?.trim() || "system",
    ticketId: auditContext?.ticketId ?? null,
    tier: params.tier,
    action: params.action,
    summary: params.summary,
    diffJson: JSON.stringify(params.diff),
    backupPath: params.backupPath ?? null,
    status: params.status ?? "applied",
  });
}

/**
 * Execute a schema-validated, allowlist-guarded self-configuration inspection or edit.
 */
export async function runSelfConfigAction(
  deps: SelfConfigDeps,
  input: SelfConfigInput,
  auditContext?: SelfConfigAuditContext,
): Promise<SelfConfigOutput> {
  const cfg = deps.getHatoConfig();
  const registry = deps.getModelRegistry();

  if (input.action === "inspect") {
    const prompts = loadLayeredPrompts(
      cfg.paths.prompts_dir,
      resolvePromptOrder(cfg),
      resolvePromptDisabled(cfg),
    );
    const loopCfg = resolvePersonaLoopConfig(cfg);
    const snapshot = {
      tunable_hato_config: buildSanitizedTunableSnapshot(cfg),
      persona_runtime: {
        loop: loopCfg.loop,
        agy: {
          model: loopCfg.agy.model,
          effort: loopCfg.agy.effort ?? null,
        },
      },
      worker_runtime: {
        default_backend: cfg.worker.default_backend,
        effective_default_backend: resolveEffectiveDefaultBackend(cfg),
        routing_mode: cfg.worker.routing_mode ?? "smart",
        execution_mode: resolveWorkerExecutionMode(cfg),
        vm_workdir: resolveWorkerVmWorkdir(cfg),
        enabled_backends: listEnabledWorkerBackends(cfg),
        external_cli: {
          "codex-cli": {
            enabled: isWorkerBackendEnabled(cfg, "codex-cli"),
            command: cfg.worker.external_cli.codex_cli?.command ?? "codex-acp",
            effort: cfg.worker.external_cli.codex_cli?.effort ?? null,
            model: cfg.worker.external_cli.codex_cli?.model ?? null,
          },
          "antigravity-cli": {
            enabled: isWorkerBackendEnabled(cfg, "antigravity-cli"),
            command: cfg.worker.external_cli.antigravity_cli?.command ?? "agy",
            effort: cfg.worker.external_cli.antigravity_cli?.effort ?? null,
            model: cfg.worker.external_cli.antigravity_cli?.model ?? null,
          },
          "opencode-v2": {
            enabled: isWorkerBackendEnabled(cfg, "opencode-v2"),
            command: cfg.worker.external_cli.opencode_v2?.command ?? "opencode",
            effort: cfg.worker.external_cli.opencode_v2?.effort ?? null,
            model: cfg.worker.external_cli.opencode_v2?.model ?? null,
          },
          "external-pi": {
            enabled: isWorkerBackendEnabled(cfg, "external-pi"),
            command: cfg.worker.external_cli.external_pi?.command ?? "pi-acp",
            effort: cfg.worker.external_cli.external_pi?.effort ?? null,
            model: cfg.worker.external_cli.external_pi?.model ?? null,
          },
          "claude-code": {
            enabled: isWorkerBackendEnabled(cfg, "claude-code"),
            command: cfg.worker.external_cli.claude_code?.command ?? "claude-agent-acp",
            effort: cfg.worker.external_cli.claude_code?.effort ?? null,
            model: cfg.worker.external_cli.claude_code?.model ?? null,
          },
        },
      },
      tier1_config_paths: [...TIER1_SELF_CONFIG_PATHS].sort(),
      tier2_config_paths: [...TIER2_SELF_CONFIG_PATHS].sort(),
      editable_config_paths: [...ALLOWED_SELF_CONFIG_PATHS].sort(),
      model_slots: resolveEffectiveSlotViews(cfg, registry).map((s) => ({
        slot: s.slot,
        target: s.target,
        api: s.api,
        reasoning: s.reasoning,
        thinking_level: s.thinkingLevel,
        managed_by: s.managedBy,
      })),
      available_models: registry.listTargets(),
      prompts: {
        mode: prompts.mode,
        order: prompts.order,
        disabled: prompts.disabled,
        blocks: prompts.blocks.map((b) => ({ name: b.name, chars: b.content.length, content: b.content })),
        system_chars: prompts.systemText.length,
        soul_path: prompts.soulPath,
        soul: prompts.soulText,
      },
      relationship_facts: deps.repo.listRelationshipFacts(),
    };

    return {
      ok: true,
      summary: JSON.stringify(snapshot, null, 2),
      details: snapshot,
    };
  }

  const validation = validateSelfConfigInput(deps, input);
  if (!validation.ok) {
    return {
      ok: false,
      summary: validation.summary,
      details: validation.details,
    };
  }

  const finishMutated = (params: {
    tier: 0 | 1 | 2;
    summary: string;
    diff: unknown;
    backupPath?: string | null;
    details: Record<string, unknown>;
  }): SelfConfigOutput => {
    recordConfigAudit(deps, auditContext, {
      tier: params.tier,
      action: input.action,
      summary: params.summary,
      diff: params.diff,
      backupPath: params.backupPath,
    });
    return {
      ok: true,
      summary: params.summary,
      details: params.details,
    };
  };

  if (input.action === "patch_hato") {
    const mutation =
      deps.configMutation ??
      new ConfigMutationService({
        hatoConfigPath: deps.hatoConfigPath,
        getFallbackConfig: () => cfg,
        onReload: deps.onReloadRuntime,
      });
    const writeRes = await mutation.patchHatoConfigAndReload(
      (baseCfg) => {
        const merged = deepMergeAllowedConfig(baseCfg, input.config_patch!) as HatoConfig;
        assertAgyPersonaCompliance(merged);
        return merged;
      },
      { backup: true },
    );

    const diff = validation.diff ?? [];
    const updatedPaths = diff.map((d) => d.path);
    logInfo("SELF_CONFIG", `patched hato.toml [Tier ${validation.tier}] (${updatedPaths.join(", ")}) -> ${writeRes.path}`);
    return finishMutated({
      tier: validation.tier,
      summary: `已更新并热重载配置项 [Tier ${validation.tier}]: ${updatedPaths.join(", ")}（原配置已备份）。`,
      diff,
      backupPath: writeRes.backupPath ?? null,
      details: {
        ok: true,
        tier: validation.tier,
        updatedPaths,
        diff,
        backupPath: writeRes.backupPath,
      },
    });
  }

  if (input.action === "set_model_slot") {
    const slot = input.slot!.trim();
    const target = input.target!.trim();
    const updatedRes = deps.configMutation
      ? await deps.configMutation.setModelSlotAndReload(slot, target, { backup: true })
      : (() => {
          const out = updateModelSlotInFile(registry, slot, target, { backup: true });
          return out;
        })();
    if (!deps.configMutation) {
      await deps.onReloadRuntime();
    }
    const updated = updatedRes.resolved;
    const summary = `已热切换槽位 ${updated.slot} -> ${updated.target} (${String(updated.model.api)})。`;
    logInfo("SELF_CONFIG", `switched model slot ${updated.slot} -> ${updated.target}`);
    return finishMutated({
      tier: 1,
      summary,
      diff: [{ path: `slots.${updated.slot}`, after: updated.target }],
      backupPath: updatedRes.backupPath ?? null,
      details: { ok: true, slot: updated.slot, target: updated.target, backupPath: updatedRes.backupPath },
    });
  }

  if (input.action === "set_thinking_level") {
    const slot = input.slot?.trim() || "persona";
    const level = input.thinking_level!.trim();
    const nextLevel = level === "auto" ? null : level;
    const updatedRes = deps.configMutation
      ? await deps.configMutation.setModelSlotThinkingAndReload(slot, nextLevel, { backup: true })
      : updateModelSlotThinkingInFile(registry, slot, nextLevel, { backup: true });
    if (!deps.configMutation) {
      await deps.onReloadRuntime();
    }
    const updated = updatedRes.result;
    deps.onThinkingUpdated?.(updated.slot, updated.effective);
    const summary = `已设置槽位 ${updated.slot} 思考强度为 ${updated.effective}（请求=${updated.requested ?? "auto"}）。`;
    logInfo("SELF_CONFIG", `set thinking level ${updated.slot} -> ${updated.effective} (requested=${updated.requested ?? "auto"})`);
    return finishMutated({
      tier: 1,
      summary,
      diff: [{ path: `slot_thinking.${updated.slot}`, after: updated.effective, requested: updated.requested ?? "auto" }],
      backupPath: updatedRes.backupPath ?? null,
      details: { ok: true, ...updated, backupPath: updatedRes.backupPath },
    });
  }

  const runWithPromptLock = <T>(task: () => Promise<T>): Promise<T> =>
    deps.configMutation ? deps.configMutation.runExclusive(task) : task();

  if (input.action === "edit_soul") {
    return runWithPromptLock(async () => {
      const activeCfg = deps.getHatoConfig();
      const layered = loadLayeredPrompts(
        activeCfg.paths.prompts_dir,
        resolvePromptOrder(activeCfg),
        resolvePromptDisabled(activeCfg),
      );
      const targetPath = resolve(activeCfg.paths.prompts_dir, "soul.md");
      const nextContent =
        typeof input.content === "string" && input.content.trim().length > 0
          ? input.content.endsWith("\n")
            ? input.content
            : `${input.content}\n`
          : (() => {
              const note = input.append_note!.trim();
              const base = layered.soulText.trim();
              return base ? `${base}\n- ${note}\n` : `- ${note}\n`;
            })();

      const writeRes = writeFileWithBackup(targetPath, nextContent);
      await deps.onReloadRuntime();
      const summary = `已更新人设 soul.md（${nextContent.length} 字符，原文件已备份）并立即生效。`;
      logInfo("SELF_CONFIG", `updated soul.md (${nextContent.length} chars)`);
      return finishMutated({
        tier: 1,
        summary,
        diff: [{ path: "prompts.soul", beforeChars: layered.soulText.length, afterChars: nextContent.length }],
        backupPath: writeRes.backupPath ?? null,
        details: { ok: true, path: writeRes.path, backupPath: writeRes.backupPath },
      });
    });
  }

  if (input.action === "upsert_prompt_block") {
    const blockName = input.block_name!.trim();
    const content = input.content!.trim();
    return runWithPromptLock(async () => {
      const activeCfg = deps.getHatoConfig();
      const res = upsertPromptBlock(activeCfg.paths.prompts_dir, blockName, content);
      await deps.onReloadRuntime();
      const summary = `已写入提示词块 blocks/${res.name} 并立即生效。`;
      logInfo("SELF_CONFIG", `upserted prompt block blocks/${res.name} (${content.length} chars)`);
      return finishMutated({
        tier: 1,
        summary,
        diff: [{ path: `prompts.blocks.${res.name}`, chars: content.length }],
        backupPath: res.backupPath ?? null,
        details: { ok: true, ...res },
      });
    });
  }

  if (input.action === "delete_prompt_block") {
    const blockName = input.block_name!.trim();
    return runWithPromptLock(async () => {
      const activeCfg = deps.getHatoConfig();
      const res = deletePromptBlock(activeCfg.paths.prompts_dir, blockName);
      if (!res.deleted) {
        return {
          ok: false,
          summary: `提示词块 blocks/${res.name} 不存在。`,
          details: { ok: false, ...res },
        };
      }
      await deps.onReloadRuntime();
      const summary = `已删除提示词块 blocks/${res.name}（原文件已备份为 .bak）并热重载。`;
      logInfo("SELF_CONFIG", `deleted prompt block blocks/${res.name}`);
      return finishMutated({
        tier: 1,
        summary,
        diff: [{ path: `prompts.blocks.${res.name}`, deleted: true }],
        backupPath: res.backupPath ?? null,
        details: { ok: true, ...res },
      });
    });
  }

  if (input.action === "set_relationship_fact") {
    const key = input.fact_key?.trim() ?? "";
    const value = input.fact_value?.trim() ?? "";
    if (!key || !value) {
      return {
        ok: false,
        summary: "set_relationship_fact 需要提供 fact_key 与 fact_value。",
        details: { ok: false },
      };
    }
    deps.repo.upsertRelationshipFact(key, value);
    await deps.onReloadRuntime();
    logInfo("SELF_CONFIG", `upserted relationship fact "${key}"`);
    return {
      ok: true,
      summary: `已写入固定关系约定 "${key}: ${value}" 并热重载。`,
      details: { ok: true, key, value },
    };
  }

  if (input.action === "delete_relationship_fact") {
    const key = input.fact_key?.trim() ?? "";
    if (!key) {
      return {
        ok: false,
        summary: "delete_relationship_fact 需要提供 fact_key。",
        details: { ok: false },
      };
    }
    const deleted = deps.repo.deleteRelationshipFact(key);
    if (!deleted) {
      return {
        ok: false,
        summary: `未找到固定关系约定 "${key}"。`,
        details: { ok: false, key },
      };
    }
    await deps.onReloadRuntime();
    logInfo("SELF_CONFIG", `deleted relationship fact "${key}"`);
    return {
      ok: true,
      summary: `已移除固定关系约定 "${key}" 并热重载。`,
      details: { ok: true, key },
    };
  }

  return {
    ok: false,
    summary: `未知 self_config 动作: ${String(input.action)}`,
    details: { ok: false },
  };
}

function buildSanitizedTunableSnapshot(cfg: HatoConfig): Record<string, unknown> {
  const me = resolveMemoryEchoConfig(cfg);
  const recall = resolveMemoryRecallConfig(cfg);
  const curator = resolveMemoryCuratorConfig(cfg);
  const search = resolveTavilySearchConfig(cfg);
  const fetchCfg = resolveWebFetchConfig(cfg);
  const browser = resolveWebBrowserConfig(cfg);

  return {
    prompts: {
      order: resolvePromptOrder(cfg),
      disabled: resolvePromptDisabled(cfg),
    },
    owner: {
      timezone: cfg.owner.timezone,
      proactive_channel: cfg.owner.proactive_channel,
      quiet_hours: cfg.owner.quiet_hours,
    },
    gateway: {
      debounce_ms: cfg.gateway.debounce_ms,
      bubbles: cfg.gateway.bubbles,
      retry: cfg.gateway.retry,
    },
    context: cfg.context,
    memory: {
      provider: resolveMemoryProvider(cfg),
      recall: {
        mode: recall.mode,
        max_results: recall.maxResults,
        min_query_chars: recall.minQueryChars,
      },
      curator: {
        enabled: curator.enabled,
        idle_retain_after_minutes: curator.idleRetainAfterMinutes,
        batch_message_threshold: curator.batchMessageThreshold,
        max_batch_messages: curator.maxBatchMessages,
      },
      memoryecho: {
        enabled: me.enabled,
        timeout_ms: me.timeoutMs,
        auto_create_vaults: me.autoCreateVaults,
      },
      open_loops: cfg.memory.open_loops,
    },
    web: {
      search: {
        enabled: search.enabled,
        max_results: search.maxResults,
        search_depth: search.searchDepth,
      },
      fetch: {
        enabled: fetchCfg.enabled,
        timeout_ms: fetchCfg.timeoutMs,
        max_chars: fetchCfg.maxChars,
      },
      browser: {
        enabled: browser.enabled,
        max_steps: browser.maxSteps,
        action_timeout_ms: browser.actionTimeoutMs,
        idle_timeout_minutes: browser.idleTimeoutMinutes,
        model_slot: browser.modelSlot,
      },
    },
  };
}

function collectPatchLeafPaths(obj: Record<string, unknown>, prefix = ""): string[] {
  const paths: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (isPlainRecord(val)) {
      paths.push(...collectPatchLeafPaths(val, fullPath));
    } else {
      paths.push(fullPath);
    }
  }
  return paths;
}

function deepMergeAllowedConfig(base: unknown, patch: unknown): unknown {
  if (!isPlainRecord(base) || !isPlainRecord(patch)) {
    return patch;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (isPlainRecord(val) && isPlainRecord(out[key])) {
      out[key] = deepMergeAllowedConfig(out[key], val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}
