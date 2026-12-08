import type { AgentTool } from "@earendil-works/pi-agent-core";
import { buildDeliveryTools } from "./tools/delivery.js";
import { buildMediaTools } from "./tools/media.js";
import { buildMemoryTools } from "./tools/memory.js";
import { buildScheduleTools } from "./tools/schedule.js";
import { buildSelfConfigTools } from "./tools/self-config.js";
import { buildTicketTools } from "./tools/tickets.js";
import type { PersonaReadOnlyToolsParams } from "./tools/types.js";
import { buildWebTools } from "./tools/web.js";

export { isSensitiveEnvFilePath, isSensitiveFilePath } from "../utils/sensitive-path.js";
export type { PersonaReadOnlyToolsParams } from "./tools/types.js";

/**
 * Zero-side-effect, read-only micro-tools + isolated web/browser + personal skills/MCP + guarded self-config + fast delegate() exposed to Persona.
 */
export function createPersonaReadOnlyTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const tools: AgentTool<any>[] = [
    ...buildScheduleTools(params),
    ...buildTicketTools(params),
    ...buildMemoryTools(params),
    ...buildWebTools(params),
    ...buildDeliveryTools(params),
    ...buildSelfConfigTools(params),
    ...buildMediaTools(params),
  ];

  if (params.extraTools && params.extraTools.length > 0) {
    const existingNames = new Set(tools.map((t) => t.name));
    for (const extra of params.extraTools) {
      if (existingNames.has(extra.name)) continue;
      existingNames.add(extra.name);
      tools.push(extra);
    }
  }

  if (!params.onBeforeToolExecute) {
    return tools;
  }

  const hook = params.onBeforeToolExecute;
  return tools.map((tool) => ({
    ...tool,
    execute: async (toolCallId, input, signal, onUpdate) => {
      await hook(tool.name, input);
      return tool.execute(toolCallId, input, signal, onUpdate);
    },
  }));
}
