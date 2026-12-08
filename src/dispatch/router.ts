import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AssistantMessage, Message, TextContent } from "@earendil-works/pi-ai";
import { Value } from "@sinclair/typebox/value";
import {
  DEFAULT_SKILLS_DIR,
  listEnabledWorkerBackends,
  resolveEffectiveDefaultBackend,
  resolveWorkerExecutionMode,
  type HatoConfig,
} from "../config/app.js";
import { resolveMcpServerEntries, type McpConfig } from "../config/mcp.js";
import { supportsCustomFetchOption, type ModelRegistry } from "../config/models.js";
import { streamSimpleWithRetry } from "../utils/llm-retry.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import type { MemoryStore } from "../memory/store.js";
import { loadZoneSkills } from "../skills/loader.js";
import { buildFailedTraceSteps, computeTurnMetrics, extractTraceSteps, formatLlmTelemetryLog } from "../stats/metrics.js";
import { formatLocalDateTime } from "../time/clock.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import {
  InputClassifierDecisionSchema,
  RouterDecisionSchema,
  WORKER_BACKENDS,
  type InputClassifierDecision,
  type RouterDecision,
  type WorkerBackend,
} from "./schema.js";

const DEFAULT_ROUTER_PROMPT = `You are Hato's Neutral Router. Choose one strict JSON object using top-level key "decision" ("ticket" | "schedule_op" | "needs_input").
For "ticket": {"decision":"ticket","backend":"<from enabled_backends>","brief_title":"<=30 chars","context_range":{"from_msg_id":"msg_...","to_msg_id":"msg_..."},"workspace_mode":"isolated","skills":[],"allowed_mcp_servers":[]}
Backend selection: when routing_mode is "smart", pick "builtin-pi" for workspace file edits; shell execution and script registration require builtin_host_execution=true, and pick default_backend for host_repo, multi-file, or complex build/debug tasks; when "always_default", pick default_backend.
For "schedule_op": {"decision":"schedule_op","action":"reschedule|pause|resume|delete","target_type":"script|open_loop","target_id":"id","summary":"..."}
For "needs_input": {"decision":"needs_input","brief_title":"...","question":"..."}
Output JSON only.`;

const DEFAULT_INPUT_CLASSIFIER_PROMPT = `You are Hato's neutral input classifier. When active tickets are in "needs_input" state, decide whether the latest user message answers one of those tickets ("reply_ticket" with ticket_id and objective_reply) or is unrelated conversation / a new request for Persona ("persona_chat"). Output JSON only.`;

export interface NeutralRouterDeps {
  getHatoConfig: () => HatoConfig;
  getMcpConfig: () => McpConfig;
  modelRegistry: ModelRegistry;
  proxyRouter: ScopedProxyRouter;
  repo: HatoRepository;
  getMemoryStore?: () => MemoryStore | null;
  filterAvailableBackends?: (backends: WorkerBackend[], cfg: HatoConfig) => WorkerBackend[];
}

/**
 * Neutral Router & Input Classifier (Wall 1 & Wall 2).
 * Completely isolated from `prompts/persona.md` and the `persona` memory bank.
 */
export class NeutralRouter {
  constructor(private readonly deps: NeutralRouterDeps) {}

  private loadRouterSystemPrompt(): string {
    const cfg = this.deps.getHatoConfig();
    for (const candidate of [
      resolve(cfg.paths.prompts_dir, "router.md"),
      resolve("prompts/router.md"),
    ]) {
      if (existsSync(candidate)) {
        const text = readFileSync(candidate, "utf8").trim();
        if (text) return text;
      }
    }
    return DEFAULT_ROUTER_PROMPT;
  }

  async routeDelegation(params: {
    canonicalUserId: string;
    hint: string;
    urgency?: "normal" | "high";
  }): Promise<RouterDecision> {
    const cfg = this.deps.getHatoConfig();
    const recentMsgs = this.deps.repo.listRecentMessages(params.canonicalUserId, 15);
    const recentIds = new Set(recentMsgs.map((m) => m.id));
    const lastUserMsg = [...recentMsgs].reverse().find((m) => m.role === "user") ?? recentMsgs[recentMsgs.length - 1];

    const workerSkills = loadZoneSkills(cfg.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR, "worker");
    const workerMcpServers = resolveMcpServerEntries(this.deps.getMcpConfig(), "worker").filter(
      (s) => s.enabled,
    );
    const scripts = this.deps.repo.listScripts(20);
    const openLoops = this.deps.repo.listOpenLoops(params.canonicalUserId, 10);

    let techFactsText = "(无)";
    const memoryStore = this.deps.getMemoryStore?.();
    if (memoryStore && memoryStore.isConfigured()) {
      try {
        const recalled = await memoryStore.recall(params.canonicalUserId, {
          bank: "tech",
          query: params.hint,
          limit: 5,
        });
        if (recalled.items.length > 0) {
          techFactsText = formatRouterTechFacts(recalled.items);
        }
      } catch {
        techFactsText = "(tech 记忆暂不可用)";
      }
    }

    const rawEnabledBackends = listEnabledWorkerBackends(cfg);
    const filteredBackends = this.deps.filterAvailableBackends
      ? this.deps.filterAvailableBackends(rawEnabledBackends, cfg)
      : rawEnabledBackends;
    const enabledBackends: WorkerBackend[] = filteredBackends.includes("builtin-pi")
      ? filteredBackends
      : [...filteredBackends, "builtin-pi"];

    const rawDefaultBackend = resolveEffectiveDefaultBackend(cfg);
    const effectiveDefaultBackend: WorkerBackend = enabledBackends.includes(rawDefaultBackend)
      ? rawDefaultBackend
      : (enabledBackends[0] ?? "builtin-pi");
    if (!enabledBackends.includes(rawDefaultBackend)) {
      logWarn(
        "ROUTER",
        `Configured default_backend "${rawDefaultBackend}" is unavailable; falling back to "${effectiveDefaultBackend}" (available: ${enabledBackends.join(", ")})`,
      );
    }
    const routingMode = cfg.worker.routing_mode ?? "smart";
    const requestSearchText = [
      params.hint,
      ...recentMsgs
        .filter((m) => m.role === "user")
        .slice(-4)
        .map((m) => m.content),
    ].join("\n");
    const formattedMsgs = formatNumberedMessages(recentMsgs, cfg.owner.timezone);
    const userPayload = [
      `[builtin_host_execution]: ${resolveWorkerExecutionMode(cfg) === "vm_unrestricted"}`,
      `[routing_mode]: ${routingMode}`,
      `[default_backend]: ${effectiveDefaultBackend}`,
      `[enabled_backends]: ${enabledBackends.join(", ")}`,
      `[allowed_repos]: ${cfg.worker.external_cli.allowed_repos.length > 0 ? cfg.worker.external_cli.allowed_repos.join(", ") : "(none)"}`,
      `[worker_skills]: ${workerSkills.length > 0 ? workerSkills.map((s) => `${s.name} (${s.description})`).join("; ") : "(none)"}`,
      `[worker_mcp_servers]: ${workerMcpServers.length > 0 ? workerMcpServers.map((s) => `${s.name} (${s.description || s.transport})`).join("; ") : "(none)"}`,
      `[script_registry]: ${scripts.length > 0 ? scripts.map((s) => `${s.id}:${s.name} cron=${s.cronExpr} enabled=${s.enabled}`).join("; ") : "(none)"}`,
      `[open_loops]: ${openLoops.length > 0 ? openLoops.map((l) => `${l.id}:${l.content} status=${l.status}`).join("; ") : "(none)"}`,
      `[recent_messages (${recentMsgs.length})]:\n${formattedMsgs}`,
      `[tech_bank_context]:\n${techFactsText}`,
      `[delegate hint (urgency=${params.urgency ?? "normal"})]: ${params.hint}`,
    ].join("\n\n");

    try {
      const rawText = await this.callRouterSlot(
        params.canonicalUserId,
        this.loadRouterSystemPrompt(),
        userPayload,
        "router",
      );
      const parsed = extractJsonObject(rawText);
      if (parsed && Value.Check(RouterDecisionSchema, parsed)) {
        if (parsed.decision === "ticket") {
          const validFrom = recentIds.has(parsed.context_range.from_msg_id)
            ? parsed.context_range.from_msg_id
            : (recentMsgs[0]?.id ?? lastUserMsg?.id ?? "");
          const validTo = recentIds.has(parsed.context_range.to_msg_id)
            ? parsed.context_range.to_msg_id
            : (lastUserMsg?.id ?? recentMsgs[recentMsgs.length - 1]?.id ?? validFrom);

          let backend: WorkerBackend;
          if (routingMode === "always_default") {
            backend = effectiveDefaultBackend;
          } else if (!enabledBackends.includes(parsed.backend)) {
            backend = effectiveDefaultBackend;
          } else if (
            parsed.backend === "builtin-pi" ||
            parsed.backend === effectiveDefaultBackend ||
            effectiveDefaultBackend === "builtin-pi" ||
            isBackendExplicitlyRequested(parsed.backend, requestSearchText)
          ) {
            backend = parsed.backend;
          } else {
            backend = effectiveDefaultBackend;
          }

          const validSkillSet = new Set(workerSkills.map((s) => s.name));
          const validMcpSet = new Set(workerMcpServers.map((m) => m.name));

          return {
            ...parsed,
            backend,
            context_range: {
              from_msg_id: validFrom,
              to_msg_id: validTo,
            },
            skills: (parsed.skills ?? []).filter((s) => validSkillSet.has(s)),
            allowed_mcp_servers: (parsed.allowed_mcp_servers ?? []).filter((m) => validMcpSet.has(m)),
          };
        }
        return parsed;
      }
    } catch (err) {
      logWarn("ROUTER", `Router LLM failed, falling back deterministically: ${summarizeError(err)}`);
    }

    return buildFallbackTicketDecision(cfg, recentMsgs, params.hint, effectiveDefaultBackend);
  }

  async classifyNeedsInputReply(params: {
    canonicalUserId: string;
    latestUserText: string;
    needsInputTickets: ReadonlyArray<{ id: string; briefTitle: string; question?: string }>;
    signal?: AbortSignal;
  }): Promise<InputClassifierDecision> {
    if (params.needsInputTickets.length === 0 || params.signal?.aborted) {
      return { route: "persona_chat" };
    }

    const cfg = this.deps.getHatoConfig();
    const recentMsgs = this.deps.repo.listRecentMessages(params.canonicalUserId, 8);
    const prompt = [
      `[needs_input_tickets]:\n${params.needsInputTickets
        .map((t) => `- ${t.id} (${t.briefTitle})${t.question ? ` | question: ${t.question}` : ""}`)
        .join("\n")}`,
      `[recent_messages]:\n${formatNumberedMessages(recentMsgs, cfg.owner.timezone)}`,
      `[latest_user_message]:\n${params.latestUserText}`,
      'Output JSON: { "route": "reply_ticket" | "persona_chat", "ticket_id"?: "...", "objective_reply"?: "..." }',
    ].join("\n\n");

    try {
      const rawText = await this.callRouterSlot(
        params.canonicalUserId,
        DEFAULT_INPUT_CLASSIFIER_PROMPT,
        prompt,
        "input-router",
        params.signal,
      );
      const parsed = extractJsonObject(rawText);
      if (parsed && Value.Check(InputClassifierDecisionSchema, parsed)) {
        if (
          parsed.route === "reply_ticket" &&
          parsed.ticket_id &&
          params.needsInputTickets.some((t) => t.id === parsed.ticket_id)
        ) {
          return parsed;
        }
        return { route: "persona_chat" };
      }
    } catch (err) {
      if (!params.signal?.aborted) {
        logWarn("ROUTER", `Input classifier failed, routing to persona: ${summarizeError(err)}`);
      }
    }

    return { route: "persona_chat" };
  }

  private async callRouterSlot(
    canonicalUserId: string,
    systemPrompt: string,
    userPrompt: string,
    label: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cfg = this.deps.getHatoConfig();
    const resolved = this.deps.modelRegistry.resolveSlot("router");
    const callStart = performance.now();
    let firstDeltaPerf: number | null = null;

    const messages: Message[] = [
      {
        role: "user",
        content: userPrompt,
        timestamp: Date.now(),
      },
    ];

    const firstLine = userPrompt.split("\n")[0]?.trim() || userPrompt.trim();
    const baseRouterSnapshot = [
      `router_task: ${label}`,
      `--- System Prompt ---`,
      systemPrompt,
      "",
      `--- Router Input Context ---`,
      userPrompt,
    ].join("\n");

    let result: AssistantMessage;
    try {
      result = await this.deps.proxyRouter.runWithScope(
        `llm-calling.${resolved.model.provider}`,
        async () => {
          const scopedFetch = this.deps.proxyRouter.createScopedFetch(`llm-calling.${resolved.model.provider}`);
          const thinkingLevel = this.deps.modelRegistry.resolveSlotThinkingLevel("router");
          const stream = streamSimpleWithRetry(
            () =>
              this.deps.modelRegistry.models.streamSimple(
                resolved.model,
                { systemPrompt, messages },
                {
                  apiKey: this.deps.modelRegistry.resolveApiKeyForProvider(resolved.model.provider),
                  disableContinuation: true,
                  ...(supportsCustomFetchOption(resolved.model.api) ? { fetch: scopedFetch } : {}),
                  reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
                  ...(signal ? { signal } : {}),
                },
              ),
            {
              model: resolved.model,
              slot: "ROUTER",
              signal,
              onFirstDelta: () => {
                if (firstDeltaPerf === null) {
                  firstDeltaPerf = performance.now();
                }
              },
            },
          );
          for await (const ev of stream) {
            if (
              firstDeltaPerf === null &&
              (ev.type === "text_delta" || ev.type === "thinking_delta") &&
              ev.delta.length > 0
            ) {
              firstDeltaPerf = performance.now();
            }
          }
          return stream.result();
        },
      );
    } catch (err) {
      const latencyMs = Math.max(1, Math.round(performance.now() - callStart));
      try {
        this.deps.repo.insertTurnTrace({
          canonicalUserId,
          slot: "router",
          provider: resolved.providerSlug,
          modelId: resolved.model.id,
          api: String(resolved.model.api),
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheHitRate: 0,
          ttftMs: latencyMs,
          tps: null,
          userPreview: `[${label}] ${firstLine.slice(0, 140)}`,
          recalledIds: [],
          timeCardText: `${baseRouterSnapshot}\n[error] ${summarizeError(err)}`,
          toolCalls: [],
          steps: buildFailedTraceSteps([], err),
          latencyMs,
        });
      } catch {
        // Ignore trace DB error
      }
      throw err;
    }

    const nowPerf = performance.now();
    const latencyMs = Math.max(1, Math.round(nowPerf - callStart));
    const ttftMs =
      firstDeltaPerf !== null ? Math.max(0, Math.round(firstDeltaPerf - callStart)) : latencyMs;
    const decodeMs =
      firstDeltaPerf !== null ? Math.max(1, nowPerf - firstDeltaPerf) : undefined;

    console.log(
      formatLlmTelemetryLog({
        slot: "router",
        provider: result.provider,
        modelId: result.model,
        responseModel: result.responseModel,
        responseId: result.responseId,
        api: String(result.api),
        stopReason: result.stopReason,
        rawStopReason: result.rawStopReason,
        errorMessage: result.errorMessage,
        thinkingLevel: result.providerThinkingLevel ?? result.thinkingLevel,
        inputTokens: result.usage.input,
        outputTokens: result.usage.output,
        reasoningTokens: result.usage.reasoning,
        cacheReadTokens: result.usage.cacheRead,
        cacheWriteTokens: result.usage.cacheWrite,
        costTotal: result.usage.cost.total,
        ttftMs,
        decodeMs,
        latencyMs,
        timeZone: cfg.owner.timezone,
      }),
    );

    const metrics = computeTurnMetrics({
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      cacheReadTokens: result.usage.cacheRead,
      cacheWriteTokens: result.usage.cacheWrite,
      latencyMs,
      ttftMs,
      decodeMs,
    });

    if (result.stopReason === "error" || result.stopReason === "aborted") {
      if (result.stopReason === "error") {
        const errMsg = result.errorMessage || "Router LLM failed";
        try {
          this.deps.repo.insertTurnTrace({
            canonicalUserId,
            slot: "router",
            provider: resolved.providerSlug,
            modelId: resolved.model.id,
            api: String(resolved.model.api),
            inputTokens: result.usage.input,
            outputTokens: result.usage.output,
            cacheReadTokens: result.usage.cacheRead,
            cacheWriteTokens: result.usage.cacheWrite,
            cacheHitRate: metrics.cacheHitRate,
            ttftMs,
            tps: metrics.decodeTps,
            userPreview: `[${label}] ${firstLine.slice(0, 140)}`,
            recalledIds: [],
            timeCardText: `${baseRouterSnapshot}\n[error] ${summarizeError(errMsg)}`,
            toolCalls: [],
            steps: buildFailedTraceSteps([result], errMsg),
            latencyMs,
          });
        } catch {
          // Ignore trace DB error
        }
      }
      throw new Error(result.errorMessage || "Router LLM failed");
    }

    this.deps.repo.insertTurnTrace({
      canonicalUserId,
      slot: "router",
      provider: resolved.providerSlug,
      modelId: resolved.model.id,
      api: String(resolved.model.api),
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      cacheReadTokens: result.usage.cacheRead,
      cacheWriteTokens: result.usage.cacheWrite,
      cacheHitRate: metrics.cacheHitRate,
      ttftMs,
      tps: metrics.decodeTps,
      userPreview: `[${label}] ${firstLine.slice(0, 140)}`,
      recalledIds: [],
      timeCardText: [
        `router_task: ${label}`,
        `--- System Prompt ---`,
        systemPrompt,
        "",
        `--- Router Input Context ---`,
        userPrompt,
      ].join("\n"),
      toolCalls: [],
      steps: extractTraceSteps([result]),
      latencyMs,
    });

    return result.content
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
}

function buildFallbackTicketDecision(
  config: HatoConfig,
  recentMsgs: readonly RawMessageRecord[],
  hint: string,
  preferredBackend?: WorkerBackend,
): RouterDecision {
  const firstId = recentMsgs[0]?.id ?? "msg_0";
  const lastId = recentMsgs[recentMsgs.length - 1]?.id ?? firstId;
  return {
    decision: "ticket",
    backend: preferredBackend ?? resolveEffectiveDefaultBackend(config),
    brief_title: hint.trim().slice(0, 32) || "后台任务",
    context_range: {
      from_msg_id: firstId,
      to_msg_id: lastId,
    },
    workspace_mode: "isolated",
    network: "egress",
    skills: [],
    allowed_mcp_servers: [],
    confirm_before: [],
  };
}

const MAX_ROUTER_MSG_CHARS = 800;
const MAX_ROUTER_TECH_FACT_CHARS = 300;
const MAX_ROUTER_TECH_CONTEXT_CHARS = 1500;

export function formatRouterTechFacts(items: ReadonlyArray<{ content: string }>): string {
  if (items.length === 0) return "(无)";
  const lines: string[] = [];
  let totalChars = 0;

  for (let i = 0; i < items.length; i++) {
    const normalized = items[i]!.content.replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    const clipped =
      normalized.length > MAX_ROUTER_TECH_FACT_CHARS
        ? `${normalized.slice(0, MAX_ROUTER_TECH_FACT_CHARS - 3)}...`
        : normalized;
    const line = `- ${clipped}`;
    const sepCost = lines.length > 0 ? 1 : 0;
    if (totalChars + sepCost + line.length > MAX_ROUTER_TECH_CONTEXT_CHARS) {
      const remaining = items.length - i;
      if (lines.length === 0) {
        lines.push(line.slice(0, MAX_ROUTER_TECH_CONTEXT_CHARS));
      } else {
        const omitNote = `...(其余 ${remaining} 条已省略)`;
        if (totalChars + 1 + omitNote.length <= MAX_ROUTER_TECH_CONTEXT_CHARS) {
          lines.push(omitNote);
        }
      }
      break;
    }
    lines.push(line);
    totalChars += sepCost + line.length;
  }

  return lines.length > 0 ? lines.join("\n") : "(无)";
}

function clipRouterMessageContent(content: string): string {
  if (content.length <= MAX_ROUTER_MSG_CHARS) return content;
  const omitted = content.length - 700;
  return `${content.slice(0, 500)} ...[截断 ${omitted} 字符]... ${content.slice(-200)}`;
}

function formatNumberedMessages(
  messages: readonly RawMessageRecord[],
  timezone: string,
): string {
  if (messages.length === 0) return "(无最近对话)";
  return messages
    .map((m) => {
      const speaker =
        m.role === "user" ? "USER" : m.role === "assistant" ? "CHAT_RELAY" : "EVENT";
      const stamp = formatLocalDateTime(m.createdAt, timezone).compactStamp;
      return `[${m.id} | ${stamp} | ${speaker}] ${clipRouterMessageContent(m.content)}`;
    })
    .join("\n");
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

const BACKEND_EXPLICIT_REQUEST_PATTERNS: Record<WorkerBackend, RegExp> = {
  "codex-cli": /\bcodex(?:[-\s_]?cli)?\b/i,
  "antigravity-cli": /\b(?:antigravity(?:[-\s_]?cli)?|agy(?:[-\s_]?cli|[-\s_]?acp)?)\b/i,
  "opencode-v2": /\bopencode(?:[-\s_]?v?2)?\b/i,
  "external-pi": /\bexternal[-\s_]?pi\b|独立\s*pi(?:\s*cli)?|\bpi[-\s_]?acp\b/i,
  "claude-code": /\bclaude(?:[-\s_]?code|[-\s_]?agent|[-\s_]?acp)\b/i,
  "builtin-pi": /\bbuiltin[-\s_]?pi\b|内置\s*pi/i,
};

function isBackendExplicitlyRequested(backend: WorkerBackend, text: string): boolean {
  return BACKEND_EXPLICIT_REQUEST_PATTERNS[backend].test(text);
}
