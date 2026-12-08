import type { AgentTool } from "@earendil-works/pi-agent-core";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { resolveMemoryRecallConfig } from "../../config/app.js";
import type { MemoryRecallItem } from "../../memory/store.js";
import { formatLocalDateTime } from "../../time/clock.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";

const SearchPastSessionsParams = obj({
  query: opt(str({ description: "Optional keyword to match in archived session titles, summaries, or messages" })),
  session_id: opt(str({ description: "Optional archived session ID to read messages from" })),
  limit: opt(num({ description: "Maximum number of sessions or matching messages to return (1-30)" })),
});

const RecallMemoryParams = obj({
  query: str({ description: "Semantic query or question to recall from long-term memory" }),
  bank: opt(
    oneOf(["persona", "tech", "all"], {
      description: "Which memory bank to search: persona (life/preferences), tech (dev/env), or all",
    }),
  ),
  limit: opt(num({ description: "Maximum number of memories per bank (1-20)" })),
});

function dedupeMemoryItems(items: readonly MemoryRecallItem[]): MemoryRecallItem[] {
  const seen = new Set<string>();
  const out: MemoryRecallItem[] = [];
  for (const item of items) {
    const key = `${item.bank}:${item.id}:${item.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Builds archived-session search and long-term semantic memory recall tools.
 */
export function buildMemoryTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const tools: AgentTool<any>[] = [
    {
      name: "search_past_sessions",
      label: "Search Past Sessions",
      description:
        "Read-only search of archived chat sessions cleared by /new. Call only when the user refers to earlier conversations or asks to look up past chats.",
      parameters: SearchPastSessionsParams,
      async execute(_toolCallId, input) {
        const tz = params.getTimezone();
        const result = params.repo.searchPastSessions(params.canonicalUserId, {
          query: input.query,
          sessionId: input.session_id,
          limit: input.limit,
        });

        if (result.sessions.length === 0 && result.matches.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: input.session_id
                  ? `未找到 ID 为 ${input.session_id} 的已归档历史会话或匹配消息。`
                  : input.query
                    ? `未在已归档历史会话中找到包含 "${input.query}" 的消息或会话。`
                    : "目前尚无通过 /new 归档的历史会话记录。",
              },
            ],
            details: { sessionCount: 0, matchCount: 0 },
          };
        }

        const lines: string[] = [];
        if (result.sessions.length > 0) {
          lines.push(`【历史会话列表 (${result.sessions.length})】`);
          for (const s of result.sessions) {
            const startStr = formatLocalDateTime(s.startedAt, tz).compactStamp;
            const endStr = formatLocalDateTime(s.endedAt, tz).compactStamp;
            const summarySuffix = s.summaryText ? ` | 摘要: ${s.summaryText.slice(0, 140)}` : "";
            lines.push(
              `- [${s.id}] ${s.title} (${startStr} ~ ${endStr}, 消息 ${s.messageCount} 条)${summarySuffix}`,
            );
          }
        }

        if (result.matches.length > 0) {
          lines.push(`【匹配历史消息 (${result.matches.length})】`);
          for (const m of result.matches) {
            const stamp = formatLocalDateTime(m.createdAt, tz).compactStamp;
            const roleLabel =
              m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : "事件";
            const clipped = m.content.replace(/\s+/g, " ").trim().slice(0, 260);
            lines.push(`- [${m.sessionId} · ${stamp}] ${roleLabel}: ${clipped}`);
          }
        }

        const text = lines.join("\n");
        return {
          content: [{ type: "text", text }],
          details: {
            sessionCount: result.sessions.length,
            matchCount: result.matches.length,
          },
        };
      },
    } satisfies AgentTool<typeof SearchPastSessionsParams>,
  ];

  if (params.getMemoryStore) {
    const getStore = params.getMemoryStore;
    tools.push({
      name: "recall_memory",
      label: "Recall Long-Term Memory",
      description:
        "Read-only semantic search of long-term memory (persona preferences/life and tech environment/habits). Call when recalling past facts, preferences, or technical context.",
      parameters: RecallMemoryParams,
      async execute(_toolCallId, input) {
        const recallCfg = resolveMemoryRecallConfig(params.getHatoConfig());
        if (recallCfg.mode === "off") {
          return {
            content: [{ type: "text", text: "长期记忆召回当前已在配置中关闭（memory.recall.mode = off）。" }],
            details: { ok: false, count: 0 },
          };
        }

        const store = getStore();
        if (!store || !store.isConfigured()) {
          return {
            content: [{ type: "text", text: "长期记忆服务当前未配置或未启用。" }],
            details: { ok: false, count: 0 },
          };
        }

        const query = input.query.trim();
        if (!query) {
          return {
            content: [{ type: "text", text: "检索问题不能为空。" }],
            details: { ok: false, count: 0 },
          };
        }

        const limit = Math.max(1, Math.min(20, Math.round(input.limit ?? recallCfg.maxResults)));
        const bankChoice = input.bank ?? "persona";
        const banks = bankChoice === "all" ? (["persona", "tech"] as const) : ([bankChoice] as const);

        const responses = await Promise.all(
          banks.map((bank) => store.recall(params.canonicalUserId, { bank, query, limit })),
        );

        const errorNotices: string[] = [];
        const recalledItems: MemoryRecallItem[] = [];
        const fallbackItems: MemoryRecallItem[] = [];
        let degraded = false;

        for (const res of responses) {
          if (res.degraded) degraded = true;
          if (!res.ok && res.errorCode) {
            errorNotices.push(`[${res.bank}] 配额受限 (${res.errorCode}): ${res.errorMessage ?? "请检查余额或地区配置"}`);
          } else if (!res.ok && res.errorMessage) {
            errorNotices.push(`[${res.bank}] 召回异常: ${res.errorMessage}`);
          }
          recalledItems.push(...res.items);
          if (res.fallbackMessages) {
            fallbackItems.push(...res.fallbackMessages);
          }
        }

        const deduped = dedupeMemoryItems(recalledItems).slice(0, limit * banks.length);
        if (deduped.length > 0) {
          params.onMemoryRecalled?.(deduped.map((i) => `${i.bank}:${i.id}`));
        }

        const lines: string[] = [];
        if (errorNotices.length > 0) {
          lines.push(`【记忆服务状态提示】\n${errorNotices.join("\n")}`);
        }
        if (deduped.length > 0) {
          lines.push(`【召回记忆 (${deduped.length})】`);
          for (const item of deduped) {
            const stamp = item.createdAt ? ` · ${item.createdAt.slice(0, 10)}` : "";
            lines.push(`- [${item.bank}:${item.id}${stamp}] ${item.content}`);
          }
        } else if (degraded && fallbackItems.length > 0) {
          lines.push("【记忆引擎处于降级模式，返回近期原始消息兜底】");
          for (const item of dedupeMemoryItems(fallbackItems).slice(0, limit)) {
            lines.push(`- [${item.bank}:fallback] ${item.content}`);
          }
        } else if (errorNotices.length === 0) {
          lines.push(`未在 ${bankChoice} 记忆库中检索到与 "${query}" 相关的长期记忆。`);
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            ok: errorNotices.length === 0,
            degraded,
            count: deduped.length,
            recalledIds: deduped.map((i) => `${i.bank}:${i.id}`),
          },
        };
      },
    } satisfies AgentTool<typeof RecallMemoryParams>);
  }

  return tools;
}
