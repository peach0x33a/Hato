import {
  DEFAULT_SKILLS_DIR,
  resolvePromptDisabled,
  resolvePromptOrder,
  type HatoConfig,
} from "../config/app.js";
import {
  formatSkillsIndexBlock,
  loadZoneSkills,
  type SkillEntry,
} from "../skills/loader.js";
import { loadLayeredPrompts, type LoadedLayeredPrompts } from "./prompts.js";

export interface LoadedPersonaPromptBundle {
  layeredPrompts: LoadedLayeredPrompts;
  basePersonaPrompt: string;
  personalSkills: SkillEntry[];
  personalSkillsIndexText: string;
}

/**
 * Loads layered persona prompt files and personal skills index from disk.
 * Shared across Persona runtimes so prompt/skill hot-reload stays identical.
 */
export function loadPersonaPromptBundle(hatoConfig: HatoConfig): LoadedPersonaPromptBundle {
  const layeredPrompts = loadLayeredPrompts(
    hatoConfig.paths.prompts_dir,
    resolvePromptOrder(hatoConfig),
    resolvePromptDisabled(hatoConfig),
  );
  const personalSkills = loadZoneSkills(
    hatoConfig.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR,
    "personal",
  );
  return {
    layeredPrompts,
    basePersonaPrompt: layeredPrompts.combinedText,
    personalSkills,
    personalSkillsIndexText: formatSkillsIndexBlock(personalSkills),
  };
}
