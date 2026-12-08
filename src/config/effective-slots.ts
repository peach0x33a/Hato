import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { resolvePersonaLoopConfig, type HatoConfig } from "./app.js";
import type { ModelRegistry, ModelSlot } from "./models.js";

export const AGY_PERSONA_SLOT_ERROR =
  '当前处于 persona.loop = "agy" 模式，主对话模型与思考强度由 [persona.agy] 控制，不能通过通用模型槽位或 /model 修改；请编辑 [persona.agy] 配置。';

export interface EffectiveModelSlotView {
  slot: ModelSlot;
  target: string;
  api: string;
  baseUrl: string;
  thinkingLevel: string | undefined;
  supportedThinkingLevels: string[];
  reasoning: boolean;
  input: readonly ("text" | "image")[];
  managedBy: "models_toml" | "persona_agy";
}

/**
 * Returns true when `persona.loop` resolves to `"agy"` (Antigravity CLI ACP loop).
 */
export function isAgyPersonaActive(config: HatoConfig): boolean {
  return resolvePersonaLoopConfig(config).loop === "agy";
}

/**
 * Resolve effective runtime model slot views. When `persona.loop === "agy"`,
 * the `persona` slot reflects `[persona.agy]` (`agy/<model>`, `agy-acp`) instead of
 * `[slots].persona` from `models.toml`.
 */
export function resolveEffectiveSlotViews(
  config: HatoConfig,
  registry: ModelRegistry,
): EffectiveModelSlotView[] {
  const loopCfg = resolvePersonaLoopConfig(config);
  return registry.listSlots().map((s) => {
    if (s.slot === "persona" && loopCfg.loop === "agy") {
      return {
        slot: s.slot,
        target: `agy/${loopCfg.agy.model}`,
        api: "agy-acp",
        baseUrl: "",
        thinkingLevel: loopCfg.agy.effort,
        supportedThinkingLevels: [],
        reasoning: Boolean(loopCfg.agy.effort),
        input: ["text", "image"] as const,
        managedBy: "persona_agy" as const,
      };
    }
    return {
      slot: s.slot,
      target: s.target,
      api: String(s.model.api),
      baseUrl: s.model.baseUrl,
      thinkingLevel: registry.resolveSlotThinkingLevel(s.slot),
      supportedThinkingLevels: [...getSupportedThinkingLevels(s.model)],
      reasoning: Boolean(s.model.reasoning),
      input: s.model.input,
      managedBy: "models_toml" as const,
    };
  });
}
