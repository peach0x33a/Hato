import type { AgentTool } from "@earendil-works/pi-agent-core";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Type } from "@sinclair/typebox";
import { formatAgyUsageMarkdown, queryAgyUsage } from "../../agy/usage.js";
import { DEFAULT_SKILLS_DIR, resolvePersonaLoopConfig } from "../../config/app.js";
import { loadZoneSkills, readSkillContent } from "../../skills/loader.js";
import {
  isSilentSelfConfigAction,
  preflightSelfConfigInput,
  runSelfConfigAction,
  type SelfConfigAction,
  type SelfConfigInput,
} from "../self-config.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";

const SelfConfigParams = obj({
  action: oneOf([
    "inspect",
    "patch_hato",
    "set_model_slot",
    "set_thinking_level",
    "edit_soul",
    "upsert_prompt_block",
    "delete_prompt_block",
    "set_relationship_fact",
    "delete_relationship_fact",
  ]),
  config_patch: opt(
    Type.Record(Type.String(), Type.Unknown(), {
      description:
        "Structured JSON object of allowlisted hato.toml patches (preferred over config_patch_json), e.g. {\"gateway\":{\"debounce_ms\":2500}}",
    }),
  ),
  config_patch_json: opt(
    str({
      description:
        "JSON object string for patch_hato, e.g. '{\"gateway\":{\"debounce_ms\":2500}}' or '{\"prompts\":{\"order\":[\"soul\",\"system\",\"blocks\"]}}'",
    }),
  ),
  slot: opt(str({ description: "Model slot name for set_model_slot / set_thinking_level (persona/router/curator/worker/hindsight_llm/vision)" })),
  target: opt(str({ description: "Qualified model target <provider>/<model_id> for set_model_slot" })),
  thinking_level: opt(
    str({
      description:
        "Thinking intensity for set_thinking_level (auto/off/minimal/low/medium/high/xhigh/max)",
    }),
  ),
  content: opt(str({ description: "Full text content for edit_soul or upsert_prompt_block" })),
  append_note: opt(str({ description: "Single new rule/note line to append to soul.md in edit_soul" })),
  block_name: opt(str({ description: "Block filename under blocks/ for upsert_prompt_block or delete_prompt_block (e.g. 02-rules.md)" })),
  fact_key: opt(str({ description: "Key name for set_relationship_fact or delete_relationship_fact" })),
  fact_value: opt(str({ description: "Value text for set_relationship_fact" })),
});

const SetThinkingLevelParams = obj({
  level: oneOf(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"], {
    description:
      "Desired thinking/reasoning intensity. Use 'high'/'medium' for complex multi-step planning or debugging, 'low'/'minimal' for quick casual chat, or 'auto' to revert to default.",
  }),
  slot: opt(
    oneOf(["persona", "worker", "router", "curator", "hindsight_llm", "vision"], {
      description: "Target model slot (defaults to 'persona')",
    }),
  ),
  scope: opt(
    oneOf(["persist", "turn"], {
      description:
        "Whether to apply only to the current turn ('turn', default for persona) or persist across turns ('persist')",
    }),
  ),
  reason: opt(str({ description: "Optional brief reason for adjusting thinking intensity" })),
});

const ReadSkillParams = obj({
  name: str({ description: "Skill name from <available_skills> in the personal zone" }),
  reference_path: opt(
    str({ description: "Optional relative file inside that skill directory (e.g. references/guide.md)" }),
  ),
});

const AgyUsageParams = obj({
  refresh: opt(
    bool({
      description: "Whether to bypass the short cache and fetch fresh quota from agy CLI",
    }),
  ),
});

/**
 * Builds self-config, thinking-level control, personal skill reader, and AGY quota tools.
 */
export function buildSelfConfigTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const tools: AgentTool<any>[] = [];

  if (params.selfConfigDeps) {
    const scDeps = params.selfConfigDeps;
    tools.push({
      name: "self_config",
      label: "Self Config",
      description:
        "Safely inspect or update Hato runtime config. Supports Tier 0 (inspect, relationship facts), Tier 1 (allowlisted soft runtime config, model slots, thinking_level, soul.md, blocks/*.md), and Tier 2 controlled runtime options (worker.default_backend, worker.routing_mode, worker.external_cli.<backend>.{enabled,model,effort}, persona.agy.{model,effort}) with preflight probing and owner confirmation.",
      parameters: SelfConfigParams,
      async execute(_toolCallId, input) {
        let parsedPatch: Record<string, unknown> | undefined;
        if (
          input.config_patch &&
          typeof input.config_patch === "object" &&
          !Array.isArray(input.config_patch)
        ) {
          parsedPatch = input.config_patch as Record<string, unknown>;
        } else if (input.config_patch_json !== undefined) {
          if (
            typeof input.config_patch_json === "object" &&
            input.config_patch_json !== null &&
            !Array.isArray(input.config_patch_json)
          ) {
            parsedPatch = input.config_patch_json as Record<string, unknown>;
          } else {
            try {
              const raw = JSON.parse(input.config_patch_json) as unknown;
              if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                return {
                  content: [{ type: "text", text: "config_patch_json 必须是合法的 JSON 对象。" }],
                  details: { ok: false },
                };
              }
              parsedPatch = raw as Record<string, unknown>;
            } catch (err) {
              return {
                content: [
                  {
                    type: "text",
                    text: `config_patch_json JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
                  },
                ],
                details: { ok: false },
              };
            }
          }
        }

        const scInput: SelfConfigInput = {
          action: input.action as SelfConfigAction,
          config_patch: parsedPatch,
          slot: input.slot,
          target: input.target,
          thinking_level: input.thinking_level,
          content: input.content,
          append_note: input.append_note,
          block_name: input.block_name,
          fact_key: input.fact_key,
          fact_value: input.fact_value,
        };

        try {
          if (isSilentSelfConfigAction(scInput.action)) {
            const out = await runSelfConfigAction(scDeps, scInput);
            return {
              content: [{ type: "text", text: out.summary }],
              details: out.details,
            };
          }

          const validation = await preflightSelfConfigInput(scDeps, scInput);
          if (!validation.ok) {
            return {
              content: [{ type: "text", text: validation.summary }],
              details: validation.details,
            };
          }

          if (!params.onRequestSelfConfigConfirm) {
            return {
              content: [
                {
                  type: "text",
                  text: "修改设置需要主人点击按钮二次确认，当前未接入确认通道，已拒绝直接修改。",
                },
              ],
              details: { ok: false, requiresConfirm: true, action: input.action },
            };
          }

          const confirmRes = await params.onRequestSelfConfigConfirm({
            action: scInput,
            summaryTitle: validation.summaryTitle,
            promptText: validation.promptText,
            tier: validation.tier,
            diff: validation.diff,
          });
          return {
            content: [{ type: "text", text: confirmRes.message }],
            details: {
              ok: confirmRes.ok,
              requiresConfirm: true,
              ticketId: confirmRes.ticketId,
              action: input.action,
            },
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `自我配置执行失败: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            details: { ok: false },
          };
        }
      },
    } satisfies AgentTool<typeof SelfConfigParams>);
  }

  const skillsDir = params.getHatoConfig().paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR;
  const shouldExposeReadSkill =
    params.enableReadSkillTool ?? loadZoneSkills(skillsDir, "personal").length > 0;
  if (shouldExposeReadSkill) {
    tools.push({
      name: "read_skill",
      label: "Read Personal Skill",
      description:
        "Read-only loader for a personal skill's full SKILL.md instructions or its reference files (call only when <available_skills> matches the current task).",
      parameters: ReadSkillParams,
      async execute(_toolCallId, input) {
        try {
          const activeSkillsDir = params.getHatoConfig().paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR;
          const loaded = readSkillContent(
            activeSkillsDir,
            "personal",
            input.name,
            input.reference_path,
          );
          const refFooter =
            loaded.references.length > 0
              ? `\n\n[同目录参考文件]: ${loaded.references.join(", ")}`
              : "";
          return {
            content: [
              {
                type: "text",
                text: `[skill: ${loaded.name} (${loaded.filePath})]\n${loaded.content}${refFooter}`,
              },
            ],
            details: {
              ok: true,
              name: loaded.name,
              filePath: loaded.filePath,
              references: loaded.references,
              truncated: loaded.truncated,
            },
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `读取 Skill 失败: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            details: { ok: false },
          };
        }
      },
    } satisfies AgentTool<typeof ReadSkillParams>);
  }

  if (params.onSetThinkingLevel) {
    const setThinkingFn = params.onSetThinkingLevel;
    tools.push({
      name: "set_thinking_level",
      label: "Set Thinking Level",
      description:
        "Adjust your own (or another model slot's) reasoning/thinking intensity (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `auto`). Use `scope: \"turn\"` to boost thinking immediately on the next step for hard problems, or `scope: \"persist\"` to persist across turns.",
      parameters: SetThinkingLevelParams,
      async execute(_toolCallId, input) {
        const res = await setThinkingFn({
          level: input.level,
          slot: input.slot,
          scope: input.scope,
          reason: input.reason,
        });
        if (!res.ok) {
          return {
            content: [{ type: "text", text: res.error ?? `无法调整 ${res.slot} 思考强度` }],
            details: res,
          };
        }
        const suffix = !res.reasoningSupported
          ? "（注意：当前所选模型不支持推理控制，已自动回退为 off）"
          : "";
        return {
          content: [
            {
              type: "text",
              text: `已调整 ${res.slot} 思考强度为 ${res.effective}（requested=${res.requested}, scope=${res.scope}）${suffix}`,
            },
          ],
          details: res,
        };
      },
    } satisfies AgentTool<typeof SetThinkingLevelParams>);
  }

  if (resolvePersonaLoopConfig(params.getHatoConfig()).loop === "agy") {
    tools.push({
      name: "agy_usage",
      label: "Query Antigravity (agy) quota usage",
      description:
        "Query the current Antigravity (agy) account quota and remaining limits (5-hour and weekly) for Gemini and Claude/GPT model groups.",
      parameters: AgyUsageParams,
      async execute(_toolCallId, input) {
        const snapshot = await queryAgyUsage(params.getHatoConfig(), {
          refresh: input.refresh,
        });
        const text = formatAgyUsageMarkdown(snapshot, params.getTimezone());
        return {
          content: [{ type: "text", text }],
          details: snapshot,
        };
      },
    } satisfies AgentTool<typeof AgyUsageParams>);
  }

  return tools;
}
