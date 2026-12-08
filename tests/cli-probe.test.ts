import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { augmentPathWithUserBins } from "../src/config/paths.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { probeAcpHandshake } from "../src/worker/acp/client.js";
import {
  buildExternalCliProbeEnv,
  clearExternalCliCapabilityCache,
  getCachedExternalCliAvailability,
  parseAgyModelsOutput,
  parseOpenCodeModelsOutput,
  parsePiListModelsOutput,
  probeAllExternalClis,
  probeExternalCliModels,
  readCodexCachedModels,
  readHostCliDefaults,
  verifyExternalCliBackend,
} from "../src/worker/cli-probe.js";

test("model output parsers extract agy, opencode, pi, and codex cached models", () => {
  const agyModels = parseAgyModelsOutput("gemini-4-neon\tGemini 4 Neon\nclaude-sonnet-4\tClaude Sonnet 4\n");
  assert.deepEqual(
    agyModels.map((m) => m.id),
    ["gemini-4-neon", "claude-sonnet-4"],
  );

  const ocModels = parseOpenCodeModelsOutput("anthropic/claude-sonnet-4\nopenai/gpt-5\n");
  assert.deepEqual(
    ocModels.map((m) => m.id),
    ["anthropic/claude-sonnet-4", "openai/gpt-5"],
  );

  const piModels = parsePiListModelsOutput("anthropic  claude-sonnet-4\nopenai  gpt-5\n");
  assert.deepEqual(
    piModels.map((m) => m.id),
    ["anthropic/claude-sonnet-4", "openai/gpt-5"],
  );
});

test("readHostCliDefaults, verifyExternalCliBackend, and probeAllExternalClis work with ACP handshakes", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "hato-cli-probe-home-"));
  try {
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });

    writeFileSync(
      join(fakeHome, ".codex", "config.toml"),
      'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\n',
      "utf8",
    );
    writeFileSync(
      join(fakeHome, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [{ slug: "gpt-5.4", display_name: "GPT 5.4", priority: 1 }],
      }),
      "utf8",
    );
    writeFileSync(
      join(fakeHome, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ agentMode: "auto", model: "gemini-4-neon" }),
      "utf8",
    );

    assert.equal(readHostCliDefaults("codex-cli", fakeHome).summary.model, "gpt-5.4");
    assert.equal(readCodexCachedModels(fakeHome)[0]?.id, "gpt-5.4");

    const config = createDefaultHatoConfig();
    config.worker.external_cli.antigravity_cli = { enabled: true, effort: "high" };

    const verifyOk = await verifyExternalCliBackend("antigravity-cli", config, {
      probeAcp: async ({ command, args }) => {
        assert.equal(command, "agy");
        assert.ok(args.includes("acp"));
        return {
          ok: true,
          installed: true,
          protocolVersion: 1,
          agentInfo: { name: "agy-acp", version: "2.0.0" },
          agentCapabilities: { loadSession: true },
        };
      },
    });
    assert.equal(verifyOk.ok, true);

    const verifyMissing = await verifyExternalCliBackend("claude-code", config, {
      probeAcp: async () => ({
        ok: false,
        installed: false,
        error: "command not found: claude-agent-acp",
      }),
    });
    assert.equal(verifyMissing.ok, false);
    assert.match(verifyMissing.reason ?? "", /claude-agent-acp/);

    const probes = await probeAllExternalClis(config, {
      homeDir: fakeHome,
      exec: async (cmd) => {
        if (cmd === "agy") {
          return { ok: true, stdout: "gemini-4-neon\tGemini 4 Neon\n", stderr: "" };
        }
        if (cmd === "opencode") {
          return { ok: true, stdout: "anthropic/claude-sonnet-4\n", stderr: "" };
        }
        return { ok: true, stdout: "", stderr: "" };
      },
      probeAcp: async ({ command }) => {
        if (command === "pi-acp") {
          return { ok: false, installed: false, error: "ENOENT" };
        }
        return {
          ok: true,
          installed: true,
          protocolVersion: 1,
          agentInfo: { name: `${command}-agent`, version: "1.2.3" },
          agentCapabilities: { loadSession: true },
        };
      },
    });

    assert.equal(probes.length, 5);
    const agyProbe = probes.find((p) => p.backend === "antigravity-cli")!;
    assert.equal(agyProbe.available, true);
    assert.equal(agyProbe.acp?.agentName, "agy-agent");
    assert.equal(agyProbe.acp?.loadSession, true);
    assert.ok(agyProbe.models?.some((m) => m.id === "gemini-4-neon"));

    const piProbe = probes.find((p) => p.backend === "external-pi")!;
    assert.equal(piProbe.installed, false);
    assert.equal(piProbe.available, false);
    assert.match(piProbe.reason ?? "", /pi-acp/);

    const codexModels = await probeExternalCliModels("codex-cli", config, { homeDir: fakeHome });
    assert.ok(codexModels.some((m) => m.id === "gpt-5.4"));
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("augmentPathWithUserBins appends existing user-local bin dirs without overriding PATH", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "hato-path-home-"));
  try {
    const localBin = join(fakeHome, ".local", "bin");
    mkdirSync(localBin, { recursive: true });

    const out = augmentPathWithUserBins("/usr/local/bin:/usr/bin", fakeHome);
    const parts = out.split(":");
    assert.equal(parts[0], "/usr/local/bin");
    assert.equal(parts[1], "/usr/bin");
    assert.ok(parts.includes(localBin));
    assert.equal(parts.filter((p) => p === "/usr/local/bin").length, 1);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("buildExternalCliProbeEnv and probeAllExternalClis forward custom env, HOME, and augmented PATH", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "hato-probe-env-"));
  try {
    const localBin = join(fakeHome, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const config = createDefaultHatoConfig();
    config.worker.external_cli.env = {
      CUSTOM_PROBE_VAR: "hello-probe",
      HOME: fakeHome,
      PATH: "/custom/bin:/usr/bin",
    };

    const builtEnv = buildExternalCliProbeEnv(config, fakeHome);
    assert.equal(builtEnv.CUSTOM_PROBE_VAR, "hello-probe");
    assert.ok((builtEnv.PATH ?? "").startsWith("/custom/bin:/usr/bin"));
    assert.ok((builtEnv.PATH ?? "").split(":").includes(localBin));

    const seenEnvs: Array<Record<string, string> | undefined> = [];
    await probeAllExternalClis(config, {
      homeDir: fakeHome,
      exec: async () => ({ ok: true, stdout: "", stderr: "" }),
      probeAcp: async (p) => {
        seenEnvs.push(p.env);
        return { ok: true, installed: true, protocolVersion: 1 };
      },
    });
    assert.equal(seenEnvs.length, 5);
    assert.ok(seenEnvs.every((e) => e?.CUSTOM_PROBE_VAR === "hello-probe"));
    assert.ok(seenEnvs.every((e) => e?.PATH?.split(":").includes(localBin)));

    let verifyEnv: Record<string, string> | undefined;
    await verifyExternalCliBackend("antigravity-cli", config, {
      force: true,
      probeAcp: async (p) => {
        verifyEnv = p.env;
        return { ok: true, installed: true, protocolVersion: 1 };
      },
    });
    assert.equal(verifyEnv?.CUSTOM_PROBE_VAR, "hello-probe");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("probeAcpHandshake honors params.env.PATH in Bun.which pre-check", async () => {
  const fakeDir = mkdtempSync(join(tmpdir(), "hato-acp-which-"));
  try {
    const binName = "hato-fake-acp-cli-test";
    const binPath = join(fakeDir, binName);
    writeFileSync(binPath, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(binPath, 0o755);

    const missingRes = await probeAcpHandshake({
      command: binName,
      args: ["acp"],
      env: { PATH: "/usr/bin:/bin", HOME: fakeDir },
      timeoutMs: 1000,
    });
    assert.equal(missingRes.installed, false);
    assert.match(missingRes.error ?? "", /command not found/);

    const foundRes = await probeAcpHandshake({
      command: binName,
      args: ["acp"],
      env: { PATH: `${fakeDir}:/usr/bin:/bin`, HOME: fakeDir },
      timeoutMs: 1000,
    });
    assert.equal(foundRes.installed, true);
    assert.equal(foundRes.ok, false);
  } finally {
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("cli capability negative cache expires after TTL and clears via clearExternalCliCapabilityCache", async () => {
  clearExternalCliCapabilityCache();
  try {
    const config = createDefaultHatoConfig();
    const missingCmd = `/nonexistent/hato-missing-agy-${Date.now()}`;
    config.worker.external_cli.antigravity_cli = { enabled: true, command: missingCmd };

    const verifyRes = await verifyExternalCliBackend("antigravity-cli", config, { force: true });
    assert.equal(verifyRes.ok, false);

    const immediateHit = getCachedExternalCliAvailability("antigravity-cli", missingCmd);
    assert.equal(immediateHit?.available, false);

    // Negative cache remains valid within TTL, and expires past 60s
    const expiredHit = getCachedExternalCliAvailability(
      "antigravity-cli",
      missingCmd,
      Date.now() + 61_000,
    );
    assert.equal(expiredHit, undefined);

    // Re-populate and verify explicit invalidation
    await verifyExternalCliBackend("antigravity-cli", config, { force: true });
    assert.equal(getCachedExternalCliAvailability("antigravity-cli", missingCmd)?.available, false);
    clearExternalCliCapabilityCache();
    assert.equal(getCachedExternalCliAvailability("antigravity-cli", missingCmd), undefined);
  } finally {
    clearExternalCliCapabilityCache();
  }
});
