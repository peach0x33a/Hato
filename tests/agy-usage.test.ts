import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAgyUsageCache,
  formatAgyUsageMarkdown,
  parseAgyUsagePayload,
  queryAgyUsage,
  resolveAgyUsageContext,
  type AgyUsageExecFn,
  type AgyUsageSnapshot,
} from "../src/agy/usage.js";
import {
  createDefaultSlashCommandRegistry,
  type SlashCommandDeps,
} from "../src/commands/slash.js";
import type { HatoConfig } from "../src/config/app.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { AGY_CORE_TOOL_NAMES } from "../src/persona/agy/mcp-server.js";
import { createPersonaReadOnlyTools } from "../src/persona/tools.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t57%\t2026-12-08T06:18:14Z\nGemini Models\tFive Hour Limit Remaining\t99%\t2026-12-03T06:07:06Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.5657298564910889,
              reset_time: "2026-12-08T06:18:14Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.9899333119392395,
              reset_time: "2026-12-03T06:07:06Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-08T03:45:31Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const tempDirs: string[] = [];

function makeTempDir(prefix = "hato-agy-usage-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(overrides?: {
  personaLoop?: "builtin" | "agy";
  workerBackend?: HatoConfig["worker"]["default_backend"];
  workerAgyEnabled?: boolean;
  personaAgyCommand?: string;
  workerAgyCommand?: string;
  personaEnv?: Record<string, string>;
  workerEnv?: Record<string, string>;
}): HatoConfig {
  const cfg = createDefaultHatoConfig();
  cfg.persona = {
    ...(cfg.persona ?? {}),
    loop: overrides?.personaLoop ?? "builtin",
    agy: {
      ...(overrides?.personaAgyCommand ? { command: overrides.personaAgyCommand } : {}),
      ...(overrides?.personaEnv ? { env: overrides.personaEnv } : {}),
    },
  };
  cfg.worker.default_backend = overrides?.workerBackend ?? "builtin-pi";
  cfg.worker.external_cli.antigravity_cli = {
    enabled: overrides?.workerAgyEnabled ?? false,
    ...(overrides?.workerAgyCommand ? { command: overrides.workerAgyCommand } : {}),
  };
  if (overrides?.workerEnv) {
    cfg.worker.external_cli.env = overrides.workerEnv;
  }
  return cfg;
}

afterEach(() => {
  clearAgyUsageCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("agy usage context & parsing", () => {
  test("resolveAgyUsageContext detects persona, worker, both, neither, and env precedence", () => {
    const inactive = resolveAgyUsageContext(
      makeConfig({ personaLoop: "builtin", workerBackend: "builtin-pi", workerAgyEnabled: false }),
    );
    expect(inactive.active).toBe(false);
    expect(inactive.roles).toEqual([]);

    const personaOnly = resolveAgyUsageContext(
      makeConfig({
        personaLoop: "agy",
        workerBackend: "builtin-pi",
        workerAgyEnabled: false,
        personaAgyCommand: "/opt/bin/agy-p",
        personaEnv: { FOO: "persona" },
      }),
    );
    expect(personaOnly.active).toBe(true);
    expect(personaOnly.roles).toEqual(["persona"]);
    expect(personaOnly.command).toBe("/opt/bin/agy-p");
    expect(personaOnly.env).toEqual({ FOO: "persona" });

    const workerDefault = resolveAgyUsageContext(
      makeConfig({
        personaLoop: "builtin",
        workerBackend: "antigravity-cli",
        workerAgyEnabled: false,
        workerAgyCommand: "/usr/local/bin/agy-w",
        workerEnv: { FOO: "worker", BAR: "1" },
      }),
    );
    expect(workerDefault.active).toBe(true);
    expect(workerDefault.roles).toEqual(["worker"]);
    expect(workerDefault.command).toBe("/usr/local/bin/agy-w");
    expect(workerDefault.env).toEqual({ FOO: "worker", BAR: "1" });

    const workerEnabled = resolveAgyUsageContext(
      makeConfig({
        personaLoop: "builtin",
        workerBackend: "builtin-pi",
        workerAgyEnabled: true,
      }),
    );
    expect(workerEnabled.active).toBe(true);
    expect(workerEnabled.roles).toEqual(["worker"]);

    const both = resolveAgyUsageContext(
      makeConfig({
        personaLoop: "agy",
        workerBackend: "antigravity-cli",
        workerAgyEnabled: true,
        personaAgyCommand: "agy-persona",
        workerAgyCommand: "agy-worker",
        personaEnv: { SHARED: "from-persona" },
        workerEnv: { SHARED: "from-worker", ONLY_WORKER: "yes" },
      }),
    );
    expect(both.active).toBe(true);
    expect(both.roles).toEqual(["persona", "worker"]);
    expect(both.command).toBe("agy-persona");
    expect(both.env).toEqual({ SHARED: "from-persona", ONLY_WORKER: "yes" });
  });

  test("parseAgyUsagePayload parses real output and treats 1970-01-01 reset_time as null", () => {
    const parsed = parseAgyUsagePayload(SAMPLE_AGY_USAGE_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.groups).toHaveLength(2);
    expect(parsed.groups[0]!.name).toBe("Gemini Models");
    expect(parsed.groups[0]!.buckets[0]).toMatchObject({
      id: "gemini-weekly",
      window: "weekly",
      remainingPercent: 57,
      usedPercent: 43,
      resetTime: "2026-12-08T06:18:14.000Z",
    });

    const fullBucket = parsed.groups[1]!.buckets[1]!;
    expect(fullBucket.id).toBe("3p-5h");
    expect(fullBucket.remainingPercent).toBe(100);
    expect(fullBucket.usedPercent).toBe(0);
    expect(fullBucket.resetTime).toBeNull();
  });

  test("parseAgyUsagePayload rejects malformed JSON and non-SUCCESS status", () => {
    expect(parseAgyUsagePayload("not json").ok).toBe(false);
    expect(parseAgyUsagePayload(JSON.stringify({ status: "ERROR", error: "not logged in" }))).toEqual({
      ok: false,
      error: "agy usage 返回失败：not logged in",
    });
  });

  test("queryAgyUsage skips inactive config unless force=true, and handles CLI failures", async () => {
    const inactiveCfg = makeConfig({ personaLoop: "builtin", workerBackend: "builtin-pi", workerAgyEnabled: false });
    let execCalls = 0;
    const mockExec: AgyUsageExecFn = async () => {
      execCalls += 1;
      return { ok: true, stdout: SAMPLE_AGY_USAGE_JSON, stderr: "" };
    };

    const skipped = await queryAgyUsage(inactiveCfg, { exec: mockExec });
    expect(skipped.ok).toBe(false);
    expect(skipped.active).toBe(false);
    expect(execCalls).toBe(0);

    const forced = await queryAgyUsage(inactiveCfg, { exec: mockExec, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.active).toBe(false);
    expect(execCalls).toBe(1);

    const activeCfg = makeConfig({ personaLoop: "agy" });
    const failingExec: AgyUsageExecFn = async () => ({
      ok: false,
      stdout: "",
      stderr: "agy not found",
      error: "spawn agy ENOENT",
    });
    const failed = await queryAgyUsage(activeCfg, { exec: failingExec });
    expect(failed.ok).toBe(false);
    expect(failed.active).toBe(true);
    expect(failed.roles).toEqual(["persona"]);
    expect(failed.error).toContain("ENOENT");
  });

  test("queryAgyUsage populates HOME when process.env.HOME is unset", async () => {
    const activeCfg = makeConfig({ personaLoop: "agy" });
    const prevHome = process.env.HOME;
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    try {
      delete process.env.HOME;
      const res = await queryAgyUsage(activeCfg, {
        force: true,
        exec: async (_cmd, _args, options) => {
          capturedEnv = options.env;
          return { ok: true, stdout: SAMPLE_AGY_USAGE_JSON, stderr: "" };
        },
      });
      expect(res.ok).toBe(true);
      expect(capturedEnv?.HOME?.trim().length).toBeGreaterThan(0);
    } finally {
      if (prevHome !== undefined) {
        process.env.HOME = prevHome;
      } else {
        delete process.env.HOME;
      }
    }
  });

  test("formatAgyUsageMarkdown renders roles, percentages, reset times, and error states", () => {
    const parsed = parseAgyUsagePayload(SAMPLE_AGY_USAGE_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const snapshot: AgyUsageSnapshot = {
      ok: true,
      active: true,
      roles: ["persona", "worker"],
      command: "agy",
      fetchedAt: "2026-12-03T01:07:05.000Z",
      groups: parsed.groups,
    };

    const text = formatAgyUsageMarkdown(snapshot, "Asia/Shanghai");
    expect(text).toContain("Persona / Worker");
    expect(text).toContain("**Gemini Models**");
    expect(text).toContain("每周剩余：**57%**");
    expect(text).toContain("5小时剩余：**99%**");
    expect(text).toContain("5小时剩余：**100%**（满额）");

    const inactiveText = formatAgyUsageMarkdown({
      ok: false,
      active: false,
      roles: [],
      command: "agy",
      fetchedAt: "2026-12-03T01:07:05.000Z",
      groups: [],
    });
    expect(inactiveText).toContain("/usage force");
  });
});

describe("/usage slash command & agy_usage persona tool gating", () => {
  test("/usage and /quota slash commands forward refresh/force flags and format output", async () => {
    const dir = makeTempDir();
    const { db } = openDatabase(join(dir, "test.sqlite"));
    const repo = new HatoRepository(db);
    const registry = createDefaultSlashCommandRegistry();

    const calls: Array<{ refresh?: boolean; force?: boolean }> = [];
    const parsed = parseAgyUsagePayload(SAMPLE_AGY_USAGE_JSON);
    if (!parsed.ok) throw new Error("expected sample payload to parse");

    const deps: SlashCommandDeps = {
      repo,
      listModelSlots: () => [],
      listAvailableModels: () => [],
      setModelSlot: () => {
        throw new Error("not implemented");
      },
      reloadAll: async () => ({ slots: [], proxyCount: 0 }),
      forceCompact: async () => false,
      getTimezone: () => "Asia/Shanghai",
      getAgyUsage: async (opts) => {
        calls.push(opts ?? {});
        return {
          ok: true,
          active: true,
          roles: ["worker"],
          command: "agy",
          fetchedAt: "2026-12-03T01:07:05.000Z",
          groups: parsed.groups,
        };
      },
    };

    const r1 = await registry.execute({ canonicalUserId: "owner", text: "/usage", deps });
    expect(r1?.text).toContain("Worker");
    expect(r1?.text).toContain("57%");

    await registry.execute({ canonicalUserId: "owner", text: "/quota refresh", deps });
    await registry.execute({ canonicalUserId: "owner", text: "/usage force", deps });

    expect(calls).toEqual([
      { refresh: false, force: false },
      { refresh: true, force: false },
      { refresh: true, force: true },
    ]);
  });

  test("agy_usage Persona tool is registered ONLY when persona.loop === 'agy'", () => {
    const dir = makeTempDir();
    const { db } = openDatabase(join(dir, "test.sqlite"));
    const repo = new HatoRepository(db);

    const buildTools = (cfg: HatoConfig) =>
      createPersonaReadOnlyTools({
        repo,
        canonicalUserId: "owner",
        getTimezone: () => "Asia/Shanghai",
        getHatoConfig: () => cfg,
        proxyRouter: new ScopedProxyRouter([]),
        getMemoryStore: () => null,
        enableReadSkillTool: false,
      });

    const agyPersonaTools = buildTools(
      makeConfig({ personaLoop: "agy", workerBackend: "builtin-pi", workerAgyEnabled: false }),
    );
    expect(agyPersonaTools.some((t) => t.name === "agy_usage")).toBe(true);
    expect(AGY_CORE_TOOL_NAMES.has("agy_usage")).toBe(true);

    // Even when Worker uses antigravity-cli, builtin Persona must NOT get agy_usage
    const builtinPersonaWithAgyWorkerTools = buildTools(
      makeConfig({ personaLoop: "builtin", workerBackend: "antigravity-cli", workerAgyEnabled: true }),
    );
    expect(builtinPersonaWithAgyWorkerTools.some((t) => t.name === "agy_usage")).toBe(false);
  });
});
