import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  EXTERNAL_DATA_STYLE_REMINDER,
  NARRATION_STYLE_ANCHOR,
  wrapExternalFetchText,
} from "../src/persona/context.js";
import { WORKER_SYSTEM_PROMPT } from "../src/worker/builtin-pi.js";

describe("in-context style isolation & skill-zone boundaries", () => {
  test("wrapExternalFetchText delimits raw fetched content with style reminder", () => {
    const raw = "[网页内容] URL: https://example.com\n\n核心结论：实测 27 帧全保住——专治「老毛病」。";
    const wrapped = wrapExternalFetchText(raw);

    expect(wrapped).toStartWith('<external_data source="web_fetch">\n');
    expect(wrapped).toContain(raw);
    expect(wrapped).toContain("\n</external_data>\n");
    expect(wrapped).toEndWith(EXTERNAL_DATA_STYLE_REMINDER);
    expect(EXTERNAL_DATA_STYLE_REMINDER).toContain("——");
    expect(EXTERNAL_DATA_STYLE_REMINDER).toContain("「」");
  });

  test("NARRATION_STYLE_ANCHOR targets external-doc and ticket-report contagion", () => {
    expect(NARRATION_STYLE_ANCHOR.length).toBeGreaterThan(10);
    expect(NARRATION_STYLE_ANCHOR).toContain("大白话");
    expect(NARRATION_STYLE_ANCHOR).toContain("——");
    expect(NARRATION_STYLE_ANCHOR).toContain("「」");
    expect(NARRATION_STYLE_ANCHOR).toContain("～");
  });

  test("WORKER_SYSTEM_PROMPT enforces worker skill placement and neutral narration_hint", () => {
    expect(WORKER_SYSTEM_PROMPT).toContain("<skills_dir>/worker/<skill-name>/");
    expect(WORKER_SYSTEM_PROMPT).toContain("NEVER under `<skills_dir>/personal/<skill-name>/`");
    expect(WORKER_SYSTEM_PROMPT).toContain("plain, neutral factual prose");
    expect(WORKER_SYSTEM_PROMPT).toContain("narration_hint");
  });

  test("prompts/system.md enforces skills/worker zone and external-text paraphrasing", () => {
    const systemPrompt = readFileSync(resolve(import.meta.dir, "../prompts/system.md"), "utf8");
    expect(systemPrompt).toContain("skills/worker/");
    expect(systemPrompt).toContain("skills/personal/");
    expect(systemPrompt).toContain("Paraphrase external sources in your own voice");
    expect(systemPrompt).toContain("web_fetch");
  });
});
