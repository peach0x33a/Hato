import type { KnownApi } from "@earendil-works/pi-ai";
import { HATO_CONFIG_DEFAULTS, type HatoConfig } from "../config/app.js";
import { DEFAULT_BUBBLE_DELIMITER } from "../persona/bubbles.js";
import { getSystemTimezone } from "./timezone.js";

export interface ProviderPreset {
  id: string;
  label: string;
  hint: string;
  defaultName: string;
  defaultSlug: string;
  defaultApi?: KnownApi;
  defaultBaseUrl: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "custom",
    label: "自定义 Provider",
    hint: "自由填写名称、Slug、协议与端点 URL",
    defaultName: "",
    defaultSlug: "",
    defaultBaseUrl: "",
  },
  {
    id: "openai",
    label: "OpenAI（openai · OPENAI_API_KEY）",
    hint: "OpenAI 官方 Responses API",
    defaultName: "OpenAI",
    defaultSlug: "openai",
    defaultApi: "openai-responses",
    defaultBaseUrl: "https://api.openai.com/v1",
  },
  {
    id: "anthropic",
    label: "Anthropic（anthropic · ANTHROPIC_API_KEY）",
    hint: "Anthropic 官方 Messages API",
    defaultName: "Anthropic",
    defaultSlug: "anthropic",
    defaultApi: "anthropic-messages",
    defaultBaseUrl: "https://api.anthropic.com",
  },
  {
    id: "google",
    label: "Google Gemini（google · GOOGLE_API_KEY）",
    hint: "Google Gemini 原生接口",
    defaultName: "Google",
    defaultSlug: "google",
    defaultApi: "google-generative-ai",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
  },
  {
    id: "deepseek",
    label: "DeepSeek（deepseek · DEEPSEEK_API_KEY）",
    hint: "DeepSeek 官方兼容接口",
    defaultName: "DeepSeek",
    defaultSlug: "deepseek",
    defaultApi: "openai-completions",
    defaultBaseUrl: "https://api.deepseek.com/v1",
  },
];

export const API_PROTOCOL_DESCRIPTIONS: Record<KnownApi, string> = {
  "openai-completions": "OpenAI Chat Completions 兼容接口（vLLM / OpenRouter / NewAPI 等）",
  "openai-responses": "OpenAI Responses API",
  "anthropic-messages": "Anthropic Messages API",
  "google-generative-ai": "Google Gemini 原生 generateContent 接口",
  "google-vertex": "Google Cloud Vertex AI",
  "openai-codex-responses": "OpenAI Codex Responses API",
  "azure-openai-responses": "Azure OpenAI Responses API",
  "mistral-conversations": "Mistral Conversations API",
  "bedrock-converse-stream": "AWS Bedrock Converse Stream",
  "pi-messages": "Pi Messages 协议",
};

export function createDefaultHatoConfig(): HatoConfig {
  const d = HATO_CONFIG_DEFAULTS;
  return {
    paths: {
      sqlite: d.paths.sqlite,
      workspaces_dir: d.paths.workspacesDir,
      prompts_dir: d.paths.promptsDir,
    },
    prompts: {
      order: [...d.prompts.order],
    },
    owner: {
      canonical_user_id: d.owner.canonicalUserId,
      timezone: getSystemTimezone(),
      proactive_channel: d.owner.proactiveChannel,
      quiet_hours: { ...d.owner.quietHours },
      channels: {
        tg: { user_ids: [] },
        qq: { open_ids: [] },
      },
    },
    network: { proxies: [] },
    web: {
      max_tool_calls_per_turn: d.web.maxToolCallsPerTurn,
      max_consecutive_failures: d.web.maxConsecutiveFailures,
      search: {
        provider: d.web.search.provider,
        enabled: d.web.search.enabled,
        api_key_env: d.web.search.apiKeyEnv,
        base_url: d.web.search.baseUrl,
        max_results: d.web.search.maxResults,
        search_depth: d.web.search.searchDepth,
      },
      fetch: {
        enabled: d.web.fetch.enabled,
        timeout_ms: d.web.fetch.timeoutMs,
        max_chars: d.web.fetch.maxChars,
      },
      browser: {
        enabled: d.web.browser.enabled,
        headless: d.web.browser.headless,
        channel: d.web.browser.channel,
        profile_dir: d.web.browser.profileDir,
        max_steps: d.web.browser.maxSteps,
        action_timeout_ms: d.web.browser.actionTimeoutMs,
        idle_timeout_minutes: d.web.browser.idleTimeoutMinutes,
        xvfb: d.web.browser.xvfb,
        model_slot: d.web.browser.modelSlot,
      },
      console: {
        enabled: d.web.console.enabled,
        host: d.web.console.host,
        port: d.web.console.port,
      },
    },
    gateway: {
      debounce_ms: d.gateway.debounceMs,
      retry: {
        max_retries: d.gateway.retry.maxRetries,
        initial_delay_ms: d.gateway.retry.initialDelayMs,
        backoff_multiplier: d.gateway.retry.backoffMultiplier,
        max_delay_ms: d.gateway.retry.maxDelayMs,
        jitter: d.gateway.retry.jitter,
      },
      bubbles: {
        enabled: d.gateway.bubbles.enabled,
        max_per_turn: d.gateway.bubbles.maxPerTurn,
        delay_ms_range: [...d.gateway.bubbles.delayMsRange],
        delimiter: DEFAULT_BUBBLE_DELIMITER,
      },
      telegram: {
        enabled: d.gateway.telegram.enabled,
        base_url: d.gateway.telegram.baseUrl,
        bot_token_env: d.gateway.telegram.botTokenEnv,
        mode: d.gateway.telegram.mode,
      },
      qq: {
        enabled: d.gateway.qq.enabled,
        base_url: d.gateway.qq.baseUrl,
        app_id: d.gateway.qq.appId,
        client_secret_env: d.gateway.qq.clientSecretEnv,
        fallback_channel: d.gateway.qq.fallbackChannel,
      },
    },
    context: {
      hot_messages_high_watermark: d.context.hotMessagesHighWatermark,
      hot_messages_keep_after_compact: d.context.hotMessagesKeepAfterCompact,
      min_messages_to_compact: d.context.minMessagesToCompact,
      pre_compact_after_minutes: d.context.preCompactAfterMinutes,
      idle_commit_after_minutes: d.context.idleCommitAfterMinutes,
      clear_mode: d.context.clearMode,
      compaction_mode: d.context.compactionMode,
      scheduled_clear_time: d.context.scheduledClearTime,
      scheduled_defer_minutes: d.context.scheduledDeferMinutes,
      gap_marker_threshold_minutes: d.context.gapMarkerThresholdMinutes,
      lookback: {
        max_step_count: d.context.lookback.maxStepCount,
        max_total_messages: d.context.lookback.maxTotalMessages,
        max_hours: d.context.lookback.maxHours,
      },
    },
    memory: {
      provider: d.memory.provider,
      recall: {
        mode: d.memory.recall.mode,
        max_results: d.memory.recall.maxResults,
        min_query_chars: d.memory.recall.minQueryChars,
      },
      curator: {
        enabled: d.memory.curator.enabled,
        idle_retain_after_minutes: d.memory.curator.idleRetainAfterMinutes,
        batch_message_threshold: d.memory.curator.batchMessageThreshold,
        max_batch_messages: d.memory.curator.maxBatchMessages,
      },
      memoryecho: {
        enabled: false,
        base_url: d.memory.memoryecho.baseUrl,
        api_key_env: d.memory.memoryecho.apiKeyEnv,
        timeout_ms: d.memory.memoryecho.timeoutMs,
        auto_create_vaults: d.memory.memoryecho.autoCreateVaults,
        vaults: {
          persona: "",
          tech: "",
        },
      },
      hindsight: {
        base_url: d.memory.hindsight.baseUrl,
        embedding_dimensions: d.memory.hindsight.embeddingDimensions,
        banks: {
          persona: d.memory.hindsight.banks.persona,
          tech: d.memory.hindsight.banks.tech,
        },
      },
      open_loops: {
        defer_after_chat_minutes: d.memory.openLoops.deferAfterChatMinutes,
        max_unanswered_streak: d.memory.openLoops.maxUnansweredStreak,
      },
    },
    worker: {
      default_backend: d.worker.defaultBackend,
      workspace_ttl_days: d.worker.workspaceTtlDays,
      external_cli: {
        allowed_repos: [],
      },
    },
  };
}
