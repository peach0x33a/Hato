import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { parse as parseToml } from "smol-toml";
import type { RetryPolicyConfig } from "../utils/retry.js";
import { DEFAULT_LLM_RETRY_CONFIG, type LlmRetryConfig } from "../utils/llm-retry.js";

export const ProxyRuleSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  url: Type.String({ minLength: 1 }),
  scope: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
});

export const RetryPolicySchema = Type.Object({
  max_retries: Type.Number({ minimum: 0, maximum: 10 }),
  initial_delay_ms: Type.Number({ minimum: 0 }),
  backoff_multiplier: Type.Number({ minimum: 1 }),
  max_delay_ms: Type.Number({ minimum: 0 }),
  jitter: Type.Boolean(),
});

export const LlmRetryPolicySchema = Type.Object({
  max_retries: Type.Optional(Type.Number({ minimum: 0, maximum: 10 })),
  initial_delay_ms: Type.Optional(Type.Number({ minimum: 0 })),
  backoff_multiplier: Type.Optional(Type.Number({ minimum: 1 })),
  max_delay_ms: Type.Optional(Type.Number({ minimum: 0 })),
  jitter: Type.Optional(Type.Boolean()),
  notify_after_retry: Type.Optional(Type.Number({ minimum: 0, maximum: 10 })),
});

export const TavilySearchConfigSchema = Type.Object({
  provider: Type.Literal("tavily"),
  enabled: Type.Boolean(),
  api_key_env: Type.String({ minLength: 1 }),
  base_url: Type.String({ minLength: 1 }),
  max_results: Type.Number({ minimum: 1, maximum: 20 }),
  search_depth: Type.Union([Type.Literal("basic"), Type.Literal("advanced")]),
});

export const WebFetchConfigSchema = Type.Object({
  enabled: Type.Boolean(),
  timeout_ms: Type.Number({ minimum: 1000 }),
  max_chars: Type.Number({ minimum: 500 }),
});

export const WebBrowserConfigSchema = Type.Object({
  enabled: Type.Boolean(),
  headless: Type.Union([Type.Literal("auto"), Type.Boolean()]),
  channel: Type.Optional(Type.String({ minLength: 1 })),
  executable_path: Type.Optional(Type.String({ minLength: 1 })),
  profile_dir: Type.String({ minLength: 1 }),
  max_steps: Type.Number({ minimum: 1, maximum: 50 }),
  action_timeout_ms: Type.Number({ minimum: 1000 }),
  idle_timeout_minutes: Type.Number({ minimum: 0 }),
  xvfb: Type.Union([Type.Literal("auto"), Type.Boolean()]),
  display: Type.Optional(Type.String({ minLength: 1 })),
  model_slot: Type.Optional(
    Type.Union([
      Type.Literal("persona"),
      Type.Literal("worker"),
      Type.Literal("router"),
      Type.Literal("curator"),
    ]),
  ),
  novnc_hint: Type.Optional(Type.String({ minLength: 1 })),
});

export const WebConsoleConfigSchema = Type.Object({
  enabled: Type.Boolean(),
  host: Type.String({ minLength: 1 }),
  port: Type.Number({ minimum: 0, maximum: 65535 }),
  auth_token_env: Type.Optional(Type.String({ minLength: 1 })),
});

export const ExternalCliPermissionPresetSchema = Type.Union([
  Type.Literal("follow_host"),
  Type.Literal("auto_safe"),
  Type.Literal("yolo"),
  Type.Literal("read_only"),
  Type.Literal("custom"),
]);

export const HatoConfigSchema = Type.Object({
  paths: Type.Object({
    sqlite: Type.String({ minLength: 1 }),
    workspaces_dir: Type.String({ minLength: 1 }),
    prompts_dir: Type.String({ minLength: 1 }),
    skills_dir: Type.Optional(Type.String({ minLength: 1 })),
  }),
  prompts: Type.Optional(
    Type.Object({
      order: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      disabled: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    }),
  ),
  owner: Type.Object({
    canonical_user_id: Type.String({ minLength: 1 }),
    timezone: Type.String({ minLength: 1 }),
    proactive_channel: Type.Union([Type.Literal("tg"), Type.Literal("qq"), Type.Literal("last_active")]),
    quiet_hours: Type.Object({
      start: Type.String({ pattern: "^\\d{1,2}:\\d{2}$" }),
      end: Type.String({ pattern: "^\\d{1,2}:\\d{2}$" }),
    }),
    channels: Type.Object({
      tg: Type.Object({
        user_ids: Type.Array(Type.Union([Type.Number(), Type.String()])),
      }),
      qq: Type.Object({
        open_ids: Type.Array(Type.String()),
      }),
    }),
  }),
  network: Type.Optional(
    Type.Object({
      proxies: Type.Optional(Type.Array(ProxyRuleSchema)),
    }),
  ),
  llm_retry: Type.Optional(LlmRetryPolicySchema),
  web: Type.Optional(
    Type.Object({
      max_tool_calls_per_turn: Type.Optional(Type.Number({ minimum: 1, maximum: 30 })),
      max_consecutive_failures: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
      search: Type.Optional(TavilySearchConfigSchema),
      fetch: Type.Optional(WebFetchConfigSchema),
      browser: Type.Optional(WebBrowserConfigSchema),
      console: Type.Optional(WebConsoleConfigSchema),
    }),
  ),
  gateway: Type.Object({
    debounce_ms: Type.Number({ minimum: 0 }),
    retry: Type.Optional(RetryPolicySchema),
    bubbles: Type.Object({
      enabled: Type.Boolean(),
      max_per_turn: Type.Number({ minimum: 0 }),
      delay_ms_range: Type.Tuple([Type.Number({ minimum: 0 }), Type.Number({ minimum: 0 })]),
      delimiter: Type.String({ minLength: 1 }),
    }),
    telegram: Type.Object({
      enabled: Type.Boolean(),
      base_url: Type.String({ minLength: 1 }),
      bot_token_env: Type.String({ minLength: 1 }),
      mode: Type.Literal("polling"),
    }),
    qq: Type.Object({
      enabled: Type.Boolean(),
      base_url: Type.String({ minLength: 1 }),
      app_id: Type.String(),
      client_secret_env: Type.String(),
      fallback_channel: Type.Union([Type.Literal("tg"), Type.Literal("none")]),
    }),
  }),
  context: Type.Object({
    hot_messages_high_watermark: Type.Number({ minimum: 4 }),
    hot_messages_keep_after_compact: Type.Number({ minimum: 1 }),
    min_messages_to_compact: Type.Number({ minimum: 2 }),
    pre_compact_after_minutes: Type.Number({ minimum: 1 }),
    idle_commit_after_minutes: Type.Number({ minimum: 1 }),
    clear_mode: Type.Optional(
      Type.Union([Type.Literal("cache"), Type.Literal("scheduled"), Type.Literal("idle")]),
    ),
    compaction_mode: Type.Optional(
      Type.Union([Type.Literal("curator"), Type.Literal("reuse_conversation")]),
    ),
    scheduled_clear_time: Type.Optional(Type.String()),
    scheduled_defer_minutes: Type.Optional(Type.Number({ minimum: 1 })),
    gap_marker_threshold_minutes: Type.Number({ minimum: 1 }),
    lookback: Type.Object({
      max_step_count: Type.Number({ minimum: 1 }),
      max_total_messages: Type.Number({ minimum: 1 }),
      max_hours: Type.Number({ minimum: 1 }),
    }),
  }),
  persona: Type.Optional(
    Type.Object({
      loop: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("agy")])),
      agy: Type.Optional(
        Type.Object({
          command: Type.Optional(Type.String({ minLength: 1 })),
          model: Type.Optional(Type.String({ minLength: 1 })),
          effort: Type.Optional(Type.String({ minLength: 1 })),
          app_data_dir: Type.Optional(Type.String({ minLength: 1 })),
          acp_args: Type.Optional(Type.Array(Type.String())),
          steer_debounce_ms: Type.Optional(Type.Number({ minimum: 0, maximum: 15_000 })),
          silent_timeout_ms: Type.Optional(Type.Number({ minimum: 5_000 })),
          allow_builtin_tools: Type.Optional(Type.Boolean()),
          builtin_readonly_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          core_tools_only: Type.Optional(Type.Boolean()),
          env: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String())),
        }),
      ),
    }),
  ),
  memory: Type.Object({
    provider: Type.Optional(
      Type.Union([Type.Literal("none"), Type.Literal("memoryecho"), Type.Literal("hindsight")]),
    ),
    recall: Type.Optional(
      Type.Object({
        mode: Type.Union([
          Type.Literal("hybrid"),
          Type.Literal("auto"),
          Type.Literal("tool"),
          Type.Literal("off"),
        ]),
        max_results: Type.Number({ minimum: 1, maximum: 20 }),
        min_query_chars: Type.Number({ minimum: 1, maximum: 50 }),
      }),
    ),
    curator: Type.Optional(
      Type.Object({
        enabled: Type.Boolean(),
        idle_retain_after_minutes: Type.Number({ minimum: 1 }),
        batch_message_threshold: Type.Number({ minimum: 2 }),
        max_batch_messages: Type.Number({ minimum: 2, maximum: 100 }),
      }),
    ),
    memoryecho: Type.Optional(
      Type.Object({
        enabled: Type.Boolean(),
        base_url: Type.String({ minLength: 1 }),
        api_key_env: Type.String({ minLength: 1 }),
        timeout_ms: Type.Number({ minimum: 1000 }),
        auto_create_vaults: Type.Boolean(),
        vaults: Type.Object({
          persona: Type.String(),
          tech: Type.String(),
          notebook: Type.Optional(Type.String()),
        }),
      }),
    ),
    hindsight: Type.Optional(
      Type.Object({
        base_url: Type.String({ minLength: 1 }),
        embedding_dimensions: Type.Optional(Type.Number({ minimum: 1 })),
        banks: Type.Object({
          persona: Type.String({ minLength: 1 }),
          tech: Type.String({ minLength: 1 }),
          notebook: Type.Optional(Type.String({ minLength: 1 })),
        }),
      }),
    ),
    open_loops: Type.Object({
      defer_after_chat_minutes: Type.Number({ minimum: 0 }),
      max_unanswered_streak: Type.Number({ minimum: 1 }),
    }),
  }),
  worker: Type.Object({
    default_backend: Type.Union([
      Type.Literal("builtin-pi"),
      Type.Literal("codex-cli"),
      Type.Literal("antigravity-cli"),
      Type.Literal("opencode-v2"),
      Type.Literal("external-pi"),
      Type.Literal("claude-code"),
    ]),
    routing_mode: Type.Optional(
      Type.Union([Type.Literal("smart"), Type.Literal("always_default")]),
    ),
    execution_mode: Type.Optional(
      Type.Union([Type.Literal("isolated"), Type.Literal("vm_unrestricted")]),
    ),
    vm_workdir: Type.Optional(Type.String()),
    workspace_ttl_days: Type.Number({ minimum: 1 }),
    external_cli: Type.Object({
      allowed_repos: Type.Array(Type.String()),
      reuse_host_auth_and_provider: Type.Optional(Type.Boolean()),
      inherit_host_mcp: Type.Optional(Type.Boolean()),
      host_mcp_allowlist: Type.Optional(Type.Array(Type.String())),
      permission_preset: Type.Optional(ExternalCliPermissionPresetSchema),
      timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
      env: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String())),
      codex_cli: Type.Optional(
        Type.Object({
          enabled: Type.Optional(Type.Boolean()),
          command: Type.Optional(Type.String({ minLength: 1 })),
          acp_args: Type.Optional(Type.Array(Type.String())),
          permission_preset: Type.Optional(ExternalCliPermissionPresetSchema),
          sandbox: Type.Optional(Type.String({ minLength: 1 })),
          approval: Type.Optional(Type.String({ minLength: 1 })),
          effort: Type.Optional(Type.String({ minLength: 1 })),
          model: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
      antigravity_cli: Type.Optional(
        Type.Object({
          enabled: Type.Optional(Type.Boolean()),
          command: Type.Optional(Type.String({ minLength: 1 })),
          acp_args: Type.Optional(Type.Array(Type.String())),
          permission_preset: Type.Optional(ExternalCliPermissionPresetSchema),
          mode: Type.Optional(Type.String({ minLength: 1 })),
          skip_permissions: Type.Optional(Type.Boolean()),
          sandbox: Type.Optional(Type.Boolean()),
          effort: Type.Optional(Type.String({ minLength: 1 })),
          model: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
      opencode_v2: Type.Optional(
        Type.Object({
          enabled: Type.Optional(Type.Boolean()),
          command: Type.Optional(Type.String({ minLength: 1 })),
          acp_args: Type.Optional(Type.Array(Type.String())),
          permission_preset: Type.Optional(ExternalCliPermissionPresetSchema),
          permission_mode: Type.Optional(Type.String({ minLength: 1 })),
          auto: Type.Optional(Type.Boolean()),
          agent: Type.Optional(Type.String()),
          effort: Type.Optional(Type.String({ minLength: 1 })),
          model: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
      external_pi: Type.Optional(
        Type.Object({
          enabled: Type.Optional(Type.Boolean()),
          command: Type.Optional(Type.String({ minLength: 1 })),
          acp_args: Type.Optional(Type.Array(Type.String())),
          permission_preset: Type.Optional(ExternalCliPermissionPresetSchema),
          effort: Type.Optional(Type.String({ minLength: 1 })),
          model: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
      claude_code: Type.Optional(
        Type.Object({
          enabled: Type.Optional(Type.Boolean()),
          command: Type.Optional(Type.String({ minLength: 1 })),
          acp_args: Type.Optional(Type.Array(Type.String())),
          permission_preset: Type.Optional(ExternalCliPermissionPresetSchema),
          permission_mode: Type.Optional(Type.String({ minLength: 1 })),
          skip_permissions: Type.Optional(Type.Boolean()),
          effort: Type.Optional(Type.String({ minLength: 1 })),
          model: Type.Optional(Type.String({ minLength: 1 })),
        }),
      ),
    }),
  }),
  updates: Type.Optional(
    Type.Object({
      check_enabled: Type.Optional(Type.Boolean()),
      channel: Type.Optional(Type.Union([Type.Literal("stable"), Type.Literal("nightly")])),
      im_notify_enabled: Type.Optional(Type.Boolean()),
      check_interval_hours: Type.Optional(Type.Number({ minimum: 1, maximum: 168 })),
    }),
  ),
});

export type ExternalCliPermissionPreset = Static<typeof ExternalCliPermissionPresetSchema>;
export type ProxyRuleConfig = Static<typeof ProxyRuleSchema>;
export type RetryPolicyTomlConfig = Static<typeof RetryPolicySchema>;
export type TavilySearchConfig = Static<typeof TavilySearchConfigSchema>;
export type WebFetchConfig = Static<typeof WebFetchConfigSchema>;
export type WebBrowserConfig = Static<typeof WebBrowserConfigSchema>;
export type WebConsoleConfig = Static<typeof WebConsoleConfigSchema>;
export type HatoConfig = Static<typeof HatoConfigSchema>;

export const HATO_CONFIG_DEFAULTS = {
  paths: {
    sqlite: "./data/hato.db",
    workspacesDir: "./data/workspaces",
    promptsDir: "./prompts",
    skillsDir: "./data/skills",
  },
  prompts: {
    order: ["blocks", "system", "soul"] as const,
    disabled: [] as const,
  },
  owner: {
    canonicalUserId: "owner",
    proactiveChannel: "tg" as const,
    quietHours: { start: "00:00", end: "00:00" },
  },
  web: {
    maxToolCallsPerTurn: 6,
    maxConsecutiveFailures: 2,
    search: {
      provider: "tavily" as const,
      enabled: true,
      apiKeyEnv: "TAVILY_API_KEY",
      baseUrl: "https://api.tavily.com",
      maxResults: 5,
      searchDepth: "basic" as const,
    },
    fetch: {
      enabled: true,
      timeoutMs: 15_000,
      maxChars: 12_000,
    },
    browser: {
      enabled: true,
      headless: "auto" as const,
      channel: "chrome",
      profileDir: "./data/browser-profile",
      maxSteps: 15,
      actionTimeoutMs: 15_000,
      idleTimeoutMinutes: 5,
      xvfb: "auto" as const,
      modelSlot: "persona" as const,
    },
    console: {
      enabled: true,
      host: "127.0.0.1",
      port: 3820,
    },
  },
  gateway: {
    debounceMs: 3000,
    retry: {
      maxRetries: 3,
      initialDelayMs: 500,
      backoffMultiplier: 2,
      maxDelayMs: 8000,
      jitter: true,
    },
    bubbles: {
      enabled: true,
      maxPerTurn: 3,
      delayMsRange: [500, 1500] as [number, number],
    },
    telegram: {
      enabled: true,
      baseUrl: "https://api.telegram.org",
      botTokenEnv: "TG_BOT_TOKEN",
      mode: "polling" as const,
    },
    qq: {
      enabled: false,
      baseUrl: "https://api.sgroup.qq.com",
      appId: "",
      clientSecretEnv: "QQ_BOT_SECRET",
      fallbackChannel: "tg" as const,
    },
  },
  context: {
    hotMessagesHighWatermark: 60,
    hotMessagesKeepAfterCompact: 10,
    minMessagesToCompact: 10,
    preCompactAfterMinutes: 50,
    idleCommitAfterMinutes: 60,
    clearMode: "idle" as const,
    compactionMode: "curator" as const,
    scheduledClearTime: "01:00",
    scheduledDeferMinutes: 30,
    gapMarkerThresholdMinutes: 30,
    lookback: {
      maxStepCount: 10,
      maxTotalMessages: 20,
      maxHours: 24,
    },
  },
  persona: {
    loop: "builtin" as const,
    agy: {
      command: "agy",
      model: "gemini-4-hydrogen-low",
      appDataDir: "hato-persona",
      steerDebounceMs: 1500,
      silentTimeoutMs: 120_000,
      allowBuiltinTools: false,
      coreToolsOnly: true,
    },
  },
  memory: {
    provider: "none" as const,
    recall: {
      mode: "hybrid" as const,
      maxResults: 6,
      minQueryChars: 4,
    },
    curator: {
      enabled: true,
      idleRetainAfterMinutes: 10,
      batchMessageThreshold: 12,
      maxBatchMessages: 24,
    },
    memoryecho: {
      enabled: true,
      baseUrl: "https://api.artific.social",
      apiKeyEnv: "MEMORYECHO_API_KEY",
      timeoutMs: 15_000,
      autoCreateVaults: true,
    },
    hindsight: {
      baseUrl: "http://127.0.0.1:8888",
      apiKeyEnv: "HINDSIGHT_API_KEY",
      timeoutMs: 15_000,
      embeddingDimensions: 1024,
      banks: {
        persona: "persona",
        tech: "tech",
        notebook: "notebook",
      },
    },
    openLoops: {
      deferAfterChatMinutes: 5,
      maxUnansweredStreak: 2,
    },
  },
  worker: {
    defaultBackend: "builtin-pi" as const,
    routingMode: "smart" as const,
    executionMode: "isolated" as const,
    workspaceTtlDays: 14,
    externalCli: {
      reuseHostAuthAndProvider: true,
      inheritHostMcp: false,
      permissionPreset: "auto_safe" as const,
      timeoutMs: 600_000,
    },
  },
  updates: {
    checkEnabled: true,
    channel: "stable" as const,
    imNotifyEnabled: false,
    checkIntervalHours: 24,
  },
} as const;

export interface ResolvedWebConsoleConfig {
  enabled: boolean;
  host: string;
  port: number;
  authTokenEnv?: string;
}

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Normalize either a static config snapshot or a pull getter into a getter closure.
 */
export function toConfigGetter<T>(source: T | (() => T)): () => T {
  return typeof source === "function" ? (source as () => T) : () => source;
}

/**
 * Resolve effective web console HTTP server config with loopback defaults.
 */
export function resolveWebConsoleConfig(config: HatoConfig): ResolvedWebConsoleConfig {
  const c = config.web?.console;
  const d = HATO_CONFIG_DEFAULTS.web.console;
  return {
    enabled: c?.enabled ?? d.enabled,
    host: c?.host ?? d.host,
    port: c?.port ?? d.port,
    authTokenEnv: c?.auth_token_env,
  };
}

export interface ResolvedUpdatesConfig {
  checkEnabled: boolean;
  channel: "stable" | "nightly";
  imNotifyEnabled: boolean;
  checkIntervalHours: number;
}

/**
 * Resolve version update check and IM notification settings (IM push defaults to off).
 */
export function resolveUpdatesConfig(config: HatoConfig): ResolvedUpdatesConfig {
  const u = config.updates;
  const d = HATO_CONFIG_DEFAULTS.updates;
  return {
    checkEnabled: u?.check_enabled ?? d.checkEnabled,
    channel: u?.channel ?? d.channel,
    imNotifyEnabled: u?.im_notify_enabled ?? d.imNotifyEnabled,
    checkIntervalHours: u?.check_interval_hours ?? d.checkIntervalHours,
  };
}

export interface ResolvedWebFetchConfig {
  enabled: boolean;
  timeoutMs: number;
  maxChars: number;
}

export interface ResolvedWebBrowserConfig {
  enabled: boolean;
  headless: "auto" | boolean;
  channel: string;
  executablePath?: string;
  profileDir: string;
  maxSteps: number;
  actionTimeoutMs: number;
  idleTimeoutMinutes: number;
  xvfb: "auto" | boolean;
  display?: string;
  modelSlot: "persona" | "worker" | "router" | "curator";
  novncHint?: string;
}

export interface ResolvedWebToolLimitsConfig {
  maxToolCallsPerTurn: number;
  maxConsecutiveFailures: number;
}

/**
 * Resolve effective per-turn web tool call budget and consecutive failure circuit breaker.
 */
export function resolveWebToolLimitsConfig(config: HatoConfig): ResolvedWebToolLimitsConfig {
  return {
    maxToolCallsPerTurn:
      config.web?.max_tool_calls_per_turn ?? HATO_CONFIG_DEFAULTS.web.maxToolCallsPerTurn,
    maxConsecutiveFailures:
      config.web?.max_consecutive_failures ?? HATO_CONFIG_DEFAULTS.web.maxConsecutiveFailures,
  };
}

/**
 * Resolve effective web_fetch config with safe defaults when [web.fetch] is omitted.
 */
export function resolveWebFetchConfig(config: HatoConfig): ResolvedWebFetchConfig {
  const fetchCfg = config.web?.fetch;
  const d = HATO_CONFIG_DEFAULTS.web.fetch;
  return {
    enabled: fetchCfg?.enabled ?? d.enabled,
    timeoutMs: fetchCfg?.timeout_ms ?? d.timeoutMs,
    maxChars: fetchCfg?.max_chars ?? d.maxChars,
  };
}

/**
 * Resolve effective browser automation config with safe defaults when [web.browser] is omitted.
 */
export function resolveWebBrowserConfig(config: HatoConfig): ResolvedWebBrowserConfig {
  const b = config.web?.browser;
  const d = HATO_CONFIG_DEFAULTS.web.browser;
  return {
    enabled: b?.enabled ?? d.enabled,
    headless: b?.headless ?? d.headless,
    channel: b?.channel ?? d.channel,
    executablePath: b?.executable_path,
    profileDir: b?.profile_dir ?? d.profileDir,
    maxSteps: b?.max_steps ?? d.maxSteps,
    actionTimeoutMs: b?.action_timeout_ms ?? d.actionTimeoutMs,
    idleTimeoutMinutes: b?.idle_timeout_minutes ?? d.idleTimeoutMinutes,
    xvfb: b?.xvfb ?? d.xvfb,
    display: b?.display,
    modelSlot: b?.model_slot ?? d.modelSlot,
    novncHint: b?.novnc_hint,
  };
}

/**
 * Resolve effective gateway outbound retry & exponential backoff config with safe defaults.
 */
export function resolveGatewayRetryConfig(config: HatoConfig): RetryPolicyConfig {
  const retry = config.gateway.retry;
  const d = HATO_CONFIG_DEFAULTS.gateway.retry;
  return {
    maxRetries: retry?.max_retries ?? d.maxRetries,
    initialDelayMs: retry?.initial_delay_ms ?? d.initialDelayMs,
    backoffMultiplier: retry?.backoff_multiplier ?? d.backoffMultiplier,
    maxDelayMs: retry?.max_delay_ms ?? d.maxDelayMs,
    jitter: retry?.jitter ?? d.jitter,
  };
}

/**
 * Resolve effective LLM call retry & exponential backoff config with safe defaults (5 retries, notify on 3rd).
 */
export function resolveLlmRetryConfig(config: HatoConfig): LlmRetryConfig {
  const retry = config.llm_retry;
  return {
    maxRetries: retry?.max_retries ?? DEFAULT_LLM_RETRY_CONFIG.maxRetries,
    initialDelayMs: retry?.initial_delay_ms ?? DEFAULT_LLM_RETRY_CONFIG.initialDelayMs,
    backoffMultiplier: retry?.backoff_multiplier ?? DEFAULT_LLM_RETRY_CONFIG.backoffMultiplier,
    maxDelayMs: retry?.max_delay_ms ?? DEFAULT_LLM_RETRY_CONFIG.maxDelayMs,
    jitter: retry?.jitter ?? DEFAULT_LLM_RETRY_CONFIG.jitter,
    notifyAfterRetry: retry?.notify_after_retry ?? DEFAULT_LLM_RETRY_CONFIG.notifyAfterRetry,
  };
}

export interface ResolvedTavilySearchConfig {
  provider: "tavily";
  enabled: boolean;
  apiKeyEnv: string;
  baseUrl: string;
  maxResults: number;
  searchDepth: "basic" | "advanced";
}

export type MemoryProviderName = "none" | "memoryecho" | "hindsight";
export type MemoryRecallMode = "hybrid" | "auto" | "tool" | "off";

export interface ResolvedMemoryEchoConfig {
  enabled: boolean;
  baseUrl: string;
  apiKeyEnv: string;
  timeoutMs: number;
  autoCreateVaults: boolean;
  vaults: {
    persona: string;
    tech: string;
    notebook?: string;
  };
}

export interface ResolvedHindsightConfig {
  enabled: boolean;
  baseUrl: string;
  apiKeyEnv: string;
  timeoutMs: number;
  embeddingDimensions: number;
  banks: {
    persona: string;
    tech: string;
    notebook?: string;
  };
}

export interface ResolvedMemoryRecallConfig {
  mode: MemoryRecallMode;
  maxResults: number;
  minQueryChars: number;
}

export interface ResolvedMemoryCuratorConfig {
  enabled: boolean;
  idleRetainAfterMinutes: number;
  batchMessageThreshold: number;
  maxBatchMessages: number;
}

/**
 * Resolve effective long-term memory provider from explicit `memory.provider`
 * or `memory.memoryecho.enabled`.
 */
export function resolveMemoryProvider(config: HatoConfig): MemoryProviderName {
  if (config.memory.provider) return config.memory.provider;
  if (config.memory.memoryecho?.enabled) return "memoryecho";
  return HATO_CONFIG_DEFAULTS.memory.provider;
}

/**
 * Resolve effective MemoryEcho provider config with safe defaults.
 */
export function resolveMemoryEchoConfig(config: HatoConfig): ResolvedMemoryEchoConfig {
  const me = config.memory.memoryecho;
  const d = HATO_CONFIG_DEFAULTS.memory.memoryecho;
  const provider = resolveMemoryProvider(config);
  return {
    enabled: provider === "memoryecho" && (me?.enabled ?? d.enabled),
    baseUrl: me?.base_url ?? d.baseUrl,
    apiKeyEnv: me?.api_key_env ?? d.apiKeyEnv,
    timeoutMs: me?.timeout_ms ?? d.timeoutMs,
    autoCreateVaults: me?.auto_create_vaults ?? d.autoCreateVaults,
    vaults: {
      persona: me?.vaults?.persona?.trim() ?? "",
      tech: me?.vaults?.tech?.trim() ?? "",
      notebook: me?.vaults?.notebook?.trim() ?? "",
    },
  };
}

/**
 * Resolve effective Hindsight provider config with safe defaults.
 */
export function resolveHindsightConfig(config: HatoConfig): ResolvedHindsightConfig {
  const hs = config.memory.hindsight;
  const d = HATO_CONFIG_DEFAULTS.memory.hindsight;
  const provider = resolveMemoryProvider(config);
  return {
    enabled: provider === "hindsight",
    baseUrl: hs?.base_url ?? d.baseUrl,
    apiKeyEnv: d.apiKeyEnv,
    timeoutMs: d.timeoutMs,
    embeddingDimensions: hs?.embedding_dimensions ?? d.embeddingDimensions,
    banks: {
      persona: hs?.banks?.persona?.trim() || d.banks.persona,
      tech: hs?.banks?.tech?.trim() || d.banks.tech,
      notebook: hs?.banks?.notebook?.trim() || d.banks.notebook,
    },
  };
}

export const DEFAULT_PROMPT_ORDER = HATO_CONFIG_DEFAULTS.prompts.order;

/**
 * Resolve Layer 1 static prompt assembly order from `[prompts].order`
 * (defaults to `["blocks", "system", "soul"]`).
 */
export function resolvePromptOrder(config: HatoConfig): string[] {
  const configured = config.prompts?.order;
  if (!configured || configured.length === 0) {
    return [...DEFAULT_PROMPT_ORDER];
  }
  return configured.map((item) => item.trim()).filter(Boolean);
}

/**
 * Resolve disabled Layer 1 prompt tokens from `[prompts].disabled`
 * (e.g. `["system", "block:01-user.md"]`).
 */
export function resolvePromptDisabled(config: HatoConfig): string[] {
  const configured = config.prompts?.disabled;
  if (!configured || configured.length === 0) {
    return [];
  }
  return configured.map((item) => item.trim()).filter(Boolean);
}

/**
 * Resolve effective memory recall strategy (hybrid = auto pre-recall + active recall_memory tool).
 */
export function resolveMemoryRecallConfig(config: HatoConfig): ResolvedMemoryRecallConfig {
  const r = config.memory.recall;
  const d = HATO_CONFIG_DEFAULTS.memory.recall;
  return {
    mode: r?.mode ?? d.mode,
    maxResults: r?.max_results ?? d.maxResults,
    minQueryChars: r?.min_query_chars ?? d.minQueryChars,
  };
}

export interface ResolvedContextClearConfig {
  clearMode: "cache" | "scheduled" | "idle";
  scheduledClearTime: string;
  scheduledDeferMinutes: number;
}

/**
 * Resolve effective hot-zone clear timing config ("cache" vs "scheduled").
 */
export function resolveContextClearConfig(config: HatoConfig): ResolvedContextClearConfig {
  const d = HATO_CONFIG_DEFAULTS.context;
  const rawTime = config.context.scheduled_clear_time?.trim() ?? "";
  const validTime = /^([01]?\d|2[0-3]):([0-5]\d)$/.test(rawTime) ? rawTime : d.scheduledClearTime;
  const [hh, mm] = validTime.split(":");
  return {
    clearMode: config.context.clear_mode ?? d.clearMode,
    scheduledClearTime: `${hh!.padStart(2, "0")}:${mm!}`,
    scheduledDeferMinutes: Math.max(1, config.context.scheduled_defer_minutes ?? d.scheduledDeferMinutes),
  };
}

export type ContextCompactionMode = "curator" | "reuse_conversation";

/**
 * Resolve effective Memory Curator distillation and batching config.
 */
export function resolveMemoryCuratorConfig(config: HatoConfig): ResolvedMemoryCuratorConfig {
  const c = config.memory.curator;
  const d = HATO_CONFIG_DEFAULTS.memory.curator;
  return {
    enabled: c?.enabled ?? d.enabled,
    idleRetainAfterMinutes: c?.idle_retain_after_minutes ?? d.idleRetainAfterMinutes,
    batchMessageThreshold: c?.batch_message_threshold ?? d.batchMessageThreshold,
    maxBatchMessages: c?.max_batch_messages ?? d.maxBatchMessages,
  };
}

/**
 * Resolve effective Tavily search config with safe defaults when [web.search] is omitted.
 */
export function resolveTavilySearchConfig(config: HatoConfig): ResolvedTavilySearchConfig {
  const search = config.web?.search;
  const d = HATO_CONFIG_DEFAULTS.web.search;
  return {
    provider: d.provider,
    enabled: search?.enabled ?? d.enabled,
    apiKeyEnv: search?.api_key_env ?? d.apiKeyEnv,
    baseUrl: search?.base_url ?? d.baseUrl,
    maxResults: search?.max_results ?? d.maxResults,
    searchDepth: search?.search_depth ?? d.searchDepth,
  };
}

export const DEFAULT_SKILLS_DIR = HATO_CONFIG_DEFAULTS.paths.skillsDir;

export interface ResolvedWorkerExternalCliConfig {
  allowedRepos: string[];
  reuseHostAuthAndProvider: boolean;
  inheritHostMcp: boolean;
  hostMcpAllowlist: string[];
  permissionPreset: ExternalCliPermissionPreset;
  timeoutMs: number;
}

export type WorkerBackendName = HatoConfig["worker"]["default_backend"];

export const EXTERNAL_CLI_BACKENDS = [
  "codex-cli",
  "antigravity-cli",
  "opencode-v2",
  "external-pi",
  "claude-code",
] as const;

export function resolveBackendPermissionPreset(
  config: HatoConfig,
  backend: (typeof EXTERNAL_CLI_BACKENDS)[number],
): ExternalCliPermissionPreset {
  const ext = config.worker.external_cli;
  const perBackend =
    backend === "codex-cli"
      ? ext.codex_cli?.permission_preset
      : backend === "antigravity-cli"
        ? ext.antigravity_cli?.permission_preset
        : backend === "opencode-v2"
          ? ext.opencode_v2?.permission_preset
          : backend === "external-pi"
            ? ext.external_pi?.permission_preset
            : ext.claude_code?.permission_preset;
  return perBackend ?? ext.permission_preset ?? HATO_CONFIG_DEFAULTS.worker.externalCli.permissionPreset;
}

/**
 * Determine whether a worker backend is currently enabled in HatoConfig.
 */
export function isWorkerBackendEnabled(
  config: HatoConfig,
  backend: WorkerBackendName,
): boolean {
  if (backend === "builtin-pi") return true;
  const ext = config.worker.external_cli;
  switch (backend) {
    case "codex-cli":
      return ext.codex_cli?.enabled ?? true;
    case "antigravity-cli":
      return ext.antigravity_cli?.enabled ?? true;
    case "opencode-v2":
      return ext.opencode_v2?.enabled ?? true;
    case "external-pi":
      return ext.external_pi?.enabled ?? false;
    case "claude-code":
      return ext.claude_code?.enabled ?? false;
  }
}

/**
 * List all enabled worker backends, never including disabled external CLIs.
 */
export function listEnabledWorkerBackends(config: HatoConfig): WorkerBackendName[] {
  const enabled: WorkerBackendName[] = EXTERNAL_CLI_BACKENDS.filter((b) =>
    isWorkerBackendEnabled(config, b),
  );
  enabled.push("builtin-pi");
  if (
    isWorkerBackendEnabled(config, config.worker.default_backend) &&
    enabled.includes(config.worker.default_backend)
  ) {
    return [
      config.worker.default_backend,
      ...enabled.filter((b) => b !== config.worker.default_backend),
    ];
  }
  return enabled;
}

/**
 * Resolve the effective default backend; if the configured default backend was disabled,
 * fall back to the first enabled external CLI or `builtin-pi`.
 */
export function resolveEffectiveDefaultBackend(config: HatoConfig): WorkerBackendName {
  if (isWorkerBackendEnabled(config, config.worker.default_backend)) {
    return config.worker.default_backend;
  }
  const firstExternal = EXTERNAL_CLI_BACKENDS.find((b) => isWorkerBackendEnabled(config, b));
  return firstExternal ?? "builtin-pi";
}

/**
 * Resolve worker execution mode: "isolated" (default per-ticket sandbox) or "vm_unrestricted".
 */
export function resolveWorkerExecutionMode(config: HatoConfig): "isolated" | "vm_unrestricted" {
  return config.worker.execution_mode === "vm_unrestricted"
    ? "vm_unrestricted"
    : HATO_CONFIG_DEFAULTS.worker.executionMode;
}

/**
 * Resolve persistent working directory for `vm_unrestricted` mode (defaults to user home).
 */
export function resolveWorkerVmWorkdir(config: HatoConfig): string {
  const raw = config.worker.vm_workdir?.trim();
  if (!raw) return homedir();
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return resolve(homedir(), raw.slice(2));
  }
  return resolve(raw);
}

/**
 * Resolve external CLI worker orchestration settings with safe defaults.
 */
export function resolveWorkerExternalCliConfig(
  config: HatoConfig,
): ResolvedWorkerExternalCliConfig {
  const ext = config.worker.external_cli;
  const d = HATO_CONFIG_DEFAULTS.worker.externalCli;
  return {
    allowedRepos: [...ext.allowed_repos],
    reuseHostAuthAndProvider: ext.reuse_host_auth_and_provider ?? d.reuseHostAuthAndProvider,
    inheritHostMcp: ext.inherit_host_mcp ?? d.inheritHostMcp,
    hostMcpAllowlist: [...(ext.host_mcp_allowlist ?? [])],
    permissionPreset: ext.permission_preset ?? d.permissionPreset,
    timeoutMs: ext.timeout_ms ?? d.timeoutMs,
  };
}

/**
 * Validate a parsed TOML object against HatoConfigSchema.
 */
export function validateHatoConfigObject(parsed: unknown, sourceLabel = "hato config"): HatoConfig {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rawWorker = (parsed as Record<string, unknown>).worker;
    if (rawWorker && typeof rawWorker === "object" && !Array.isArray(rawWorker)) {
      const workerObj = rawWorker as Record<string, unknown>;
      if (workerObj.default_backend === "opencode") {
        throw new Error(
          `Invalid Hato config (${sourceLabel}): bare "opencode" is unsupported; use "opencode-v2" (requires OpenCode V2).`,
        );
      }
      const extCli = workerObj.external_cli;
      if (extCli && typeof extCli === "object" && !Array.isArray(extCli) && "opencode" in extCli) {
        throw new Error(
          `Invalid Hato config (${sourceLabel}): bare [worker.external_cli.opencode] is unsupported; use [worker.external_cli.opencode_v2] (requires OpenCode V2).`,
        );
      }
    }
  }

  if (!Value.Check(HatoConfigSchema, parsed)) {
    const errors = [...Value.Errors(HatoConfigSchema, parsed)]
      .slice(0, 6)
      .map((err) => `${err.path || "<root>"}: ${err.message}`)
      .join("; ");
    throw new Error(`Invalid Hato config (${sourceLabel}): ${errors}`);
  }
  return parsed;
}

/**
 * Normalize optional config sections and safe defaults once during `loadHatoConfig()`
 * without synthesizing unconfigured external endpoints (`memoryecho`, `hindsight`, `web.search`, `persona.agy`).
 */
export function normalizeLoadedHatoConfig(config: HatoConfig): HatoConfig {
  const d = HATO_CONFIG_DEFAULTS;
  const promptOrder = resolvePromptOrder(config);
  const promptDisabled = resolvePromptDisabled(config);
  const webConsole = resolveWebConsoleConfig(config);
  const webFetch = resolveWebFetchConfig(config);
  const webBrowser = resolveWebBrowserConfig(config);
  const webLimits = resolveWebToolLimitsConfig(config);
  const gatewayRetry = resolveGatewayRetryConfig(config);
  const llmRetry = resolveLlmRetryConfig(config);
  const contextClear = resolveContextClearConfig(config);
  const memoryRecall = resolveMemoryRecallConfig(config);
  const memoryCurator = resolveMemoryCuratorConfig(config);
  const updates = resolveUpdatesConfig(config);

  const rawEnv = config.worker.external_cli.env;
  const normalizedEnv = rawEnv
    ? Object.fromEntries(
        Object.entries(rawEnv)
          .map(([k, v]) => [k.trim(), v] as const)
          .filter(([k, v]) => k.length > 0 && typeof v === "string"),
      )
    : undefined;

  return {
    ...config,
    paths: {
      ...config.paths,
      skills_dir: config.paths.skills_dir?.trim() || d.paths.skillsDir,
    },
    prompts: {
      order: promptOrder.length > 0 ? promptOrder : [...d.prompts.order],
      ...(promptDisabled.length > 0 ? { disabled: promptDisabled } : {}),
    },
    network: {
      proxies: config.network?.proxies ?? [],
    },
    llm_retry: {
      max_retries: llmRetry.maxRetries,
      initial_delay_ms: llmRetry.initialDelayMs,
      backoff_multiplier: llmRetry.backoffMultiplier,
      max_delay_ms: llmRetry.maxDelayMs,
      jitter: llmRetry.jitter,
      notify_after_retry: llmRetry.notifyAfterRetry,
    },
    web: {
      max_tool_calls_per_turn: webLimits.maxToolCallsPerTurn,
      max_consecutive_failures: webLimits.maxConsecutiveFailures,
      ...(config.web?.search ? { search: config.web.search } : {}),
      fetch: {
        enabled: webFetch.enabled,
        timeout_ms: webFetch.timeoutMs,
        max_chars: webFetch.maxChars,
      },
      browser: {
        enabled: webBrowser.enabled,
        headless: webBrowser.headless,
        channel: webBrowser.channel,
        ...(webBrowser.executablePath ? { executable_path: webBrowser.executablePath } : {}),
        profile_dir: webBrowser.profileDir,
        max_steps: webBrowser.maxSteps,
        action_timeout_ms: webBrowser.actionTimeoutMs,
        idle_timeout_minutes: webBrowser.idleTimeoutMinutes,
        xvfb: webBrowser.xvfb,
        ...(webBrowser.display ? { display: webBrowser.display } : {}),
        model_slot: webBrowser.modelSlot,
        ...(webBrowser.novncHint ? { novnc_hint: webBrowser.novncHint } : {}),
      },
      console: {
        enabled: webConsole.enabled,
        host: webConsole.host,
        port: webConsole.port,
        ...(webConsole.authTokenEnv ? { auth_token_env: webConsole.authTokenEnv } : {}),
      },
    },
    gateway: {
      ...config.gateway,
      retry: {
        max_retries: gatewayRetry.maxRetries,
        initial_delay_ms: gatewayRetry.initialDelayMs,
        backoff_multiplier: gatewayRetry.backoffMultiplier,
        max_delay_ms: gatewayRetry.maxDelayMs,
        jitter: gatewayRetry.jitter,
      },
    },
    context: {
      ...config.context,
      clear_mode: contextClear.clearMode,
      compaction_mode: config.context.compaction_mode ?? d.context.compactionMode,
      scheduled_clear_time: contextClear.scheduledClearTime,
      scheduled_defer_minutes: contextClear.scheduledDeferMinutes,
    },
    persona: {
      loop: config.persona?.loop ?? d.persona.loop,
      ...(config.persona?.agy ? { agy: config.persona.agy } : {}),
    },
    memory: {
      ...config.memory,
      provider: resolveMemoryProvider(config),
      recall: {
        mode: memoryRecall.mode,
        max_results: memoryRecall.maxResults,
        min_query_chars: memoryRecall.minQueryChars,
      },
      curator: {
        enabled: memoryCurator.enabled,
        idle_retain_after_minutes: memoryCurator.idleRetainAfterMinutes,
        batch_message_threshold: memoryCurator.batchMessageThreshold,
        max_batch_messages: memoryCurator.maxBatchMessages,
      },
    },
    worker: {
      ...config.worker,
      routing_mode: config.worker.routing_mode ?? d.worker.routingMode,
      execution_mode: config.worker.execution_mode ?? d.worker.executionMode,
      external_cli: {
        ...config.worker.external_cli,
        ...(normalizedEnv !== undefined ? { env: normalizedEnv } : {}),
      },
    },
    updates: {
      check_enabled: updates.checkEnabled,
      channel: updates.channel,
      im_notify_enabled: updates.imNotifyEnabled,
      check_interval_hours: updates.checkIntervalHours,
    },
  };
}

/**
 * Parse and validate config/hato.toml using smol-toml and TypeBox.
 */
export function loadHatoConfig(configPath = "config/hato.toml"): HatoConfig {
  const absPath = resolve(configPath);
  if (!existsSync(absPath)) {
    throw new Error(
      `Config file not found: ${absPath}. Run "npm run setup" or copy config/hato.example.toml to ${configPath} first.`,
    );
  }
  const raw = readFileSync(absPath, "utf8");
  const parsed = parseToml(raw);
  return normalizeLoadedHatoConfig(validateHatoConfigObject(parsed, absPath));
}

export interface ResolvedPersonaLoopConfig {
  loop: "builtin" | "agy";
  agy: {
    command: string;
    model: string;
    effort?: string;
    appDataDir: string;
    acpArgs: string[];
    steerDebounceMs: number;
    silentTimeoutMs: number;
    allowBuiltinTools: boolean;
    builtinReadonlyPaths?: string[];
    coreToolsOnly: boolean;
    env: Record<string, string>;
  };
}

export function resolvePersonaLoopConfig(config: HatoConfig): ResolvedPersonaLoopConfig {
  const agy = config.persona?.agy;
  const d = HATO_CONFIG_DEFAULTS.persona;
  return {
    loop: config.persona?.loop ?? d.loop,
    agy: {
      command: agy?.command?.trim() || d.agy.command,
      model: agy?.model?.trim() || d.agy.model,
      effort: agy?.effort?.trim() || undefined,
      appDataDir: agy?.app_data_dir?.trim() || d.agy.appDataDir,
      acpArgs: (agy?.acp_args ?? []).map((v) => v.trim()).filter(Boolean),
      steerDebounceMs: agy?.steer_debounce_ms ?? d.agy.steerDebounceMs,
      silentTimeoutMs: agy?.silent_timeout_ms ?? d.agy.silentTimeoutMs,
      allowBuiltinTools: agy?.allow_builtin_tools ?? d.agy.allowBuiltinTools,
      builtinReadonlyPaths:
        agy?.builtin_readonly_paths !== undefined
          ? agy.builtin_readonly_paths.map((v) => v.trim()).filter(Boolean)
          : undefined,
      coreToolsOnly: agy?.core_tools_only ?? d.agy.coreToolsOnly,
      env: Object.fromEntries(
        Object.entries(agy?.env ?? {})
          .map(([k, v]) => [k.trim(), v] as const)
          .filter(([k]) => k.length > 0),
      ),
    },
  };
}

/**
 * Enforces Antigravity ToS single-user compliance when `persona.loop = "agy"`.
 */
export function assertAgyPersonaCompliance(config: HatoConfig): void {
  if (resolvePersonaLoopConfig(config).loop !== "agy") {
    return;
  }
  if (config.owner.channels.tg.user_ids.length > 1 || config.owner.channels.qq.open_ids.length > 1) {
    throw new Error(
      `Compliance error: persona.loop="agy" is restricted to single-user use and cannot be enabled with multiple owner user IDs.`,
    );
  }
}
