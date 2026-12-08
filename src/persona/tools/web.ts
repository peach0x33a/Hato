import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { resolveTavilySearchConfig, resolveWebFetchConfig } from "../../config/app.js";
import { wrapExternalFetchText } from "../context.js";
import { runWebFetch } from "../web-fetch.js";
import { runTavilySearch } from "../web-search.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";

const WebSearchParams = obj({
  query: str({ description: "Search query keywords or question for Tavily web search" }),
  topic: opt(oneOf(["general", "news", "finance"])),
  search_depth: opt(oneOf(["basic", "advanced"])),
  max_results: opt(num({ description: "Maximum results to return (1-20), defaults to config" })),
  time_range: opt(oneOf(["day", "week", "month", "year"])),
  include_domains: opt(arr(str())),
  exclude_domains: opt(arr(str())),
});

const WebFetchParams = obj({
  url: str({ description: "HTTP/HTTPS URL to fetch readable text from" }),
  max_chars: opt(num({ description: "Optional max text length (500-50000)" })),
});

const BrowserTaskParams = obj({
  goal: str({ description: "Clear task objective for the isolated browser worker to execute" }),
  start_url: opt(str({ description: "Optional initial HTTP/HTTPS URL to open" })),
  resume: opt(bool({ description: "Set true when continuing after user takeover/login/captcha" })),
});

/**
 * Builds isolated web lookup (`web_search`, `web_fetch`) and browser automation (`browser_task`) tools.
 */
export function buildWebTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const webSearchTool: AgentTool<typeof WebSearchParams> = {
    name: "web_search",
    label: "Web Search",
    description:
      "Real-time web search via Tavily for news, facts, documentation, or current info. Call only when external or up-to-date facts are needed.",
    parameters: WebSearchParams,
    async execute(_toolCallId, input, signal) {
      const blockedMsg = params.onBeforeWebTool?.("web_search");
      if (blockedMsg) {
        return {
          content: [{ type: "text", text: blockedMsg }],
          details: { ok: false, blocked: true, error: blockedMsg },
        };
      }
      const searchConfig = resolveTavilySearchConfig(params.getHatoConfig());
      const out = await runTavilySearch({
        config: searchConfig,
        proxyRouter: params.proxyRouter,
        input: {
          query: input.query,
          topic: input.topic,
          searchDepth: input.search_depth,
          maxResults: input.max_results,
          timeRange: input.time_range,
          includeDomains: input.include_domains,
          excludeDomains: input.exclude_domains,
        },
        signal,
      });
      params.onAfterWebTool?.("web_search", out.ok);
      return {
        content: [{ type: "text", text: out.formattedText }],
        details: {
          ok: out.ok,
          resultCount: out.results.length,
          error: out.error,
        },
      };
    },
  };

  const webFetchTool: AgentTool<typeof WebFetchParams> = {
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Lightweight HTTP/HTTPS text fetch without launching a browser. Prefer this for static articles/docs; use browser_task only for JS-rendered, authenticated, or interactive pages. For code repositories, multi-file docs, or installation guides requiring local setup/scripting, prefer `delegate` so the worker digests them into neutral facts.",
    parameters: WebFetchParams,
    async execute(_toolCallId, input, signal) {
      const blockedMsg = params.onBeforeWebTool?.("web_fetch");
      if (blockedMsg) {
        return {
          content: [{ type: "text", text: blockedMsg }],
          details: { ok: false, blocked: true, error: blockedMsg },
        };
      }
      const fetchConfig = resolveWebFetchConfig(params.getHatoConfig());
      const out = await runWebFetch({
        config: fetchConfig,
        proxyRouter: params.proxyRouter,
        input: {
          url: input.url,
          maxChars: input.max_chars,
        },
        signal,
      });
      params.onAfterWebTool?.("web_fetch", out.ok);
      return {
        content: [{ type: "text", text: out.ok ? wrapExternalFetchText(out.text) : out.text }],
        details: {
          ok: out.ok,
          finalUrl: out.finalUrl,
          error: out.error,
        },
      };
    },
  };

  const tools: AgentTool<any>[] = [webSearchTool, webFetchTool];

  if (params.browserRuntime) {
    const runtime = params.browserRuntime;
    tools.push({
      name: "browser_task",
      label: "Browser Task",
      description:
        "Run an isolated headless/headed browser worker for JS-rendered pages, UI interaction, screenshots, or manual takeover. When status=needs_takeover is returned, tell the user a screenshot was sent and resume with resume=true after they finish.",
      parameters: BrowserTaskParams,
      async execute(_toolCallId, input) {
        const out = await runtime.runTask({
          goal: input.goal,
          startUrl: input.start_url,
          resume: input.resume,
        });
        return {
          content: [{ type: "text", text: out.formattedText }],
          details: {
            status: out.status,
            currentUrl: out.currentUrl,
            sentScreenshot: out.sentScreenshot,
          },
        };
      },
    } satisfies AgentTool<typeof BrowserTaskParams>);
  }

  return tools;
}
