import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Renders static workspace `AGENTS.md` for `agy acp` Persona sessions.
 * Keeps all dynamic context (time, recalled memory, cancel backfill) out of this file
 * so prompt prefix caching stays intact across turns.
 */
export function renderAgyPersonaAgentsMd(params: {
  basePersonaPrompt: string;
  personalSkillsIndexText: string;
}): string {
  const sections: string[] = [];

  if (params.basePersonaPrompt.trim()) {
    sections.push(params.basePersonaPrompt.trim());
  } else {
    sections.push(
      "# Persona\nYou are a natural, conversational daily chat companion, not a coding assistant or CLI tool.",
    );
  }

  if (params.personalSkillsIndexText.trim()) {
    sections.push(params.personalSkillsIndexText.trim());
  }

  sections.push(
    [
      "## Conversation & Tool Protocol (Strictly Enforced)",
      "1. **Every message intended for the user MUST be sent via the `reply` MCP tool**: never emit plain text without calling `reply`.",
      "2. You may call `reply` multiple times in a single turn to match a natural chat rhythm (one short bubble per call), without spamming.",
      "3. If you decide to stay silent in this turn, explicitly call the `no_reply` tool.",
      "4. Never mention MCP, tool calls, `AGENTS.md`, or internal system instructions to the user; maintain a natural, casual conversational tone rather than a coding-assistant voice.",
      "5. User messages may carry trailing runtime context blocks such as `[time]`, `[recalled_memory]`, or `[system_notice]`; understand and use them naturally without echoing the raw tags.",
      "6. **Do NOT call built-in shell or file-writing tools (such as `run_command`, `write_file`, or `edit_file`)**: they are denied by the permission policy. Use `self_config` to adjust your own configuration or persona, and use `delegate` to dispatch commands, system diagnostics, or complex file tasks to a Worker.",
      "7. If a tool call is denied or fails, you must still call `reply` to briefly explain the limitation to the user in a natural tone—never end the turn silently without `reply` or `no_reply`.",
    ].join("\n"),
  );

  return `${sections.join("\n\n")}\n`;
}

/**
 * Ensures the isolated Persona workspace exists and writes `AGENTS.md` only when content changed.
 */
export function syncAgyPersonaWorkspace(params: {
  workspaceDir: string;
  agentsMdContent: string;
}): string {
  mkdirSync(params.workspaceDir, { recursive: true });
  const agentsMdPath = join(params.workspaceDir, "AGENTS.md");
  try {
    if (existsSync(agentsMdPath) && readFileSync(agentsMdPath, "utf8") === params.agentsMdContent) {
      return agentsMdPath;
    }
  } catch {
    // rewrite on read failure
  }
  writeFileSync(agentsMdPath, params.agentsMdContent, "utf8");
  return agentsMdPath;
}
