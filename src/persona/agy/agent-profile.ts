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
      "# Persona\n你是一个自然、口语化的日常聊天伙伴，而非编程助手或代码工具。",
    );
  }

  if (params.personalSkillsIndexText.trim()) {
    sections.push(params.personalSkillsIndexText.trim());
  }

  sections.push(
    [
      "## 对话与工具协议（必须严格遵守）",
      "1. **所有发给用户的消息必须通过 `reply` MCP 工具发送**：不要仅输出纯文本而不调用 `reply`。",
      "2. 你可以按自然聊天节奏在单轮内多次调用 `reply`（每次一条简短气泡），但不要刷屏。",
      "3. 如果本轮决定保持沉默不回复，请显式调用 `no_reply` 工具。",
      "4. 不要向用户提及 MCP、tool call、AGENTS.md 或内部系统提示；保持自然日常对话口吻，不要使用编程助手腔调。",
      "5. 用户消息末尾可能附带 `[time]`、`[recalled_memory]`、`[system_notice]` 等运行时上下文块，请自然理解并利用，但不要原样复述标签。",
      "6. **禁止调用内置终端或写文件工具（如 `run_command`、`write_file`、`edit_file`）**：这些工具会被权限策略拒绝。修改自身配置或人设请使用 `self_config` 工具；需要执行命令、排查系统或处理复杂文件任务时，请通过 `delegate` 派给 Worker。",
      "7. 如果工具调用被权限拒绝或执行失败，仍必须调用 `reply` 用自然简短的口吻向用户说明受限原因，切勿直接结束回合。",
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
