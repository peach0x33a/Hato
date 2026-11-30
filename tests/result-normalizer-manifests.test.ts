import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  loadArtifactImagesForModel,
  partitionTicketArtifacts,
} from "../src/dispatch/artifact-delivery.js";
import type { WorkerResult } from "../src/dispatch/schema.js";
import { isSensitiveEnvFilePath } from "../src/persona/tools.js";
import {
  isTruncatedStructuredWorkerResultText,
  normalizeExternalCliResult,
  resolveAuthorizedWorkspacePath,
  snapshotWorkspaceFiles,
} from "../src/worker/result-normalizer.js";

const MINIMAL_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function classifyDownstreamLikeMain(
  artifacts: WorkerResult["artifacts"],
  workspaceDir: string,
) {
  const dedupByRealPath = new Map<
    string,
    { artifact: WorkerResult["artifacts"][number]; isSensitive: boolean }
  >();
  for (const artifact of artifacts) {
    const sensitiveByInput =
      Boolean(artifact.sensitive) ||
      isSensitiveEnvFilePath(artifact.path) ||
      isSensitiveEnvFilePath(artifact.filename);
    const safePath = resolveAuthorizedWorkspacePath(artifact.path, workspaceDir);
    if (!safePath) continue;
    const isSensitive = sensitiveByInput || isSensitiveEnvFilePath(safePath);
    const existing = dedupByRealPath.get(safePath);
    if (existing) {
      existing.isSensitive = existing.isSensitive || isSensitive;
      if (isSensitive && !isSensitiveEnvFilePath(existing.artifact.filename)) {
        existing.artifact = {
          ...existing.artifact,
          filename: isSensitiveEnvFilePath(artifact.filename)
            ? artifact.filename
            : basename(artifact.path),
          sensitive: true,
        };
      }
    } else {
      dedupByRealPath.set(safePath, {
        artifact: {
          ...artifact,
          path: safePath,
          ...(isSensitive ? { sensitive: true } : {}),
        },
        isSensitive,
      });
    }
  }
  const verifiedArtifacts = [...dedupByRealPath.values()];
  const safeArtifacts = verifiedArtifacts
    .filter((item) => !item.isSensitive)
    .map((item) => item.artifact);
  const sensitiveArtifacts = verifiedArtifacts
    .filter((item) => item.isSensitive)
    .map((item) => item.artifact);
  const partition = partitionTicketArtifacts({
    artifacts: safeArtifacts,
    canAutoSend: true,
    deliverFiles: true,
  });
  const loadedImages = await loadArtifactImagesForModel(safeArtifacts);
  return {
    safeArtifacts,
    sensitiveArtifacts,
    partition,
    loadedImages,
  };
}

describe("P1-3: Multiple disk manifests & read-failure conservative protection", () => {
  test("baseline minimal PNG is genuinely auto-delivered and loaded as image when non-sensitive", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-baseline-"));
    try {
      const pngPath = join(root, "report.png");
      writeFileSync(pngPath, MINIMAL_PNG_BYTES);
      const downstream = await classifyDownstreamLikeMain(
        [{ path: pngPath, filename: "report.png", send_as: "photo" }],
        root,
      );
      expect(downstream.partition.autoDelivered).toHaveLength(1);
      expect(downstream.loadedImages).toHaveLength(1);
      expect(downstream.sensitiveArtifacts).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("two valid manifests in same round preserve sensitive:true in both directions and across symlink/path aliases", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-dual-"));
    try {
      const runEpoch = Date.now() - 2000;
      const ticketId = "t_dual_1";
      const reportPath = join(root, "report.png");
      const aliasPath = join(root, "alias.png");
      writeFileSync(reportPath, MINIMAL_PNG_BYTES);
      symlinkSync(reportPath, aliasPath);

      const epochManifest = join(root, `_hato_result.${ticketId}.${runEpoch}.json`);
      const ticketManifest = join(root, `_hato_result.${ticketId}.json`);

      // Direction 1: sensitive:true ONLY in primary (epoch) manifest; secondary marks sensitive:false via symlink alias
      writeFileSync(
        epochManifest,
        JSON.stringify({
          ticket_id: ticketId,
          run_epoch: runEpoch,
          status: "needs_input",
          narration_hint: "primary epoch hint",
          question: "Need confirmation?",
          artifacts: [{ path: "./report.png", sensitive: true }],
        }),
        "utf8",
      );
      writeFileSync(
        ticketManifest,
        JSON.stringify({
          ticket_id: ticketId,
          status: "done",
          narration_hint: "secondary ticket hint",
          artifacts: [{ path: "alias.png", sensitive: false }],
        }),
        "utf8",
      );

      const resDir1 = normalizeExternalCliResult({
        ticketId,
        runEpoch,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "",
        stderrText: "",
      });

      expect(resDir1.status).toBe("needs_input");
      expect(resDir1.narration_hint).toBe("primary epoch hint");
      expect(resDir1.artifacts).toHaveLength(1);
      expect(resDir1.artifacts[0]?.sensitive).toBe(true);

      const downstream1 = await classifyDownstreamLikeMain(resDir1.artifacts, root);
      expect(downstream1.partition.autoDelivered).toHaveLength(0);
      expect(downstream1.loadedImages).toHaveLength(0);
      expect(downstream1.sensitiveArtifacts).toHaveLength(1);

      // Direction 2: primary manifest marks sensitive:false (or omits sensitive), secondary marks sensitive:true via abs path/alias
      writeFileSync(
        epochManifest,
        JSON.stringify({
          ticket_id: ticketId,
          run_epoch: runEpoch,
          status: "done",
          narration_hint: "primary done hint",
          artifacts: [{ path: "./report.png", sensitive: false }],
        }),
        "utf8",
      );
      writeFileSync(
        ticketManifest,
        JSON.stringify({
          ticket_id: ticketId,
          status: "failed",
          narration_hint: "secondary should not override status",
          artifacts: [{ path: aliasPath, sensitive: true }],
        }),
        "utf8",
      );

      const resDir2 = normalizeExternalCliResult({
        ticketId,
        runEpoch,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "",
        stderrText: "",
      });

      expect(resDir2.status).toBe("done");
      expect(resDir2.narration_hint).toBe("primary done hint");
      expect(resDir2.artifacts).toHaveLength(1);
      expect(resDir2.artifacts[0]?.sensitive).toBe(true);

      const downstream2 = await classifyDownstreamLikeMain(resDir2.artifacts, root);
      expect(downstream2.partition.autoDelivered).toHaveLength(0);
      expect(downstream2.loadedImages).toHaveLength(0);
      expect(downstream2.sensitiveArtifacts).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ticket manifest + shared _hato_result.json (same ticket) preserves secondary sensitive:true and supplements extra sensitive artifact", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-shared-dual-"));
    try {
      const ticketId = "t_shared_dual";
      const runEpoch = Date.now() - 2000;
      const reportPath = join(root, "report.png");
      const extraPath = join(root, "extra.png");
      writeFileSync(reportPath, MINIMAL_PNG_BYTES);
      writeFileSync(extraPath, MINIMAL_PNG_BYTES);

      // Primary per-ticket manifest marks report.png non-sensitive and omits extra.png
      writeFileSync(
        join(root, `_hato_result.${ticketId}.json`),
        JSON.stringify({
          ticket_id: ticketId,
          status: "done",
          narration_hint: "ticket manifest primary",
          artifacts: [{ path: "./report.png" }],
        }),
        "utf8",
      );
      // Secondary shared manifest (matching ticket_id) marks report.png sensitive and adds sensitive extra.png
      writeFileSync(
        join(root, "_hato_result.json"),
        JSON.stringify({
          ticket_id: ticketId,
          status: "failed",
          narration_hint: "shared secondary",
          artifacts: [
            { path: reportPath, sensitive: true },
            { path: "extra.png", sensitive: true },
          ],
        }),
        "utf8",
      );

      // Test both with runEpoch and without runEpoch in shared workspace
      for (const epochArg of [runEpoch, undefined]) {
        const res = normalizeExternalCliResult({
          ticketId,
          ...(epochArg !== undefined ? { runEpoch: epochArg } : {}),
          workspaceDir: root,
          isHostRepo: true,
          isSharedWorkspace: true,
          exitCode: 0,
          signal: null,
          finalText: "",
          stderrText: "",
        });
        expect(res.status).toBe("done");
        expect(res.narration_hint).toBe("ticket manifest primary");
        expect(res.artifacts).toHaveLength(2);
        expect(res.artifacts.every((a) => a.sensitive === true)).toBe(true);

        const downstream = await classifyDownstreamLikeMain(res.artifacts, root);
        expect(downstream.partition.autoDelivered).toHaveLength(0);
        expect(downstream.loadedImages).toHaveLength(0);
        expect(downstream.sensitiveArtifacts).toHaveLength(2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("unreadable current-round manifest (directory EISDIR and chmod 000 when enforced) conservatively marks artifacts sensitive and blocks auto-delivery & model image loading", async () => {
    // Case A: directory at manifest path -> deterministic EISDIR regardless of uid
    const dirRoot = mkdtempSync(join(tmpdir(), "hato-norm-eisdir-"));
    try {
      const ticketId = "t_eisdir";
      const runEpoch = Date.now() - 2000;
      const before = snapshotWorkspaceFiles(dirRoot);
      writeFileSync(join(dirRoot, "chart.png"), MINIMAL_PNG_BYTES);
      mkdirSync(join(dirRoot, `_hato_result.${ticketId}.${runEpoch}.json`));

      const resIsolated = normalizeExternalCliResult({
        ticketId,
        runEpoch,
        workspaceDir: dirRoot,
        isHostRepo: false,
        isSharedWorkspace: false,
        beforeFilesSnapshot: before,
        exitCode: 0,
        signal: null,
        finalText: "Generated chart.png",
        stderrText: "",
      });

      const chartIso = resIsolated.artifacts.find((a) => a.filename === "chart.png");
      expect(chartIso?.sensitive).toBe(true);
      expect(resIsolated.caveats.some((c) => c.includes("损坏"))).toBe(true);

      const downstreamIso = await classifyDownstreamLikeMain(resIsolated.artifacts, dirRoot);
      expect(downstreamIso.partition.autoDelivered).toHaveLength(0);
      expect(downstreamIso.loadedImages).toHaveLength(0);
      expect(downstreamIso.sensitiveArtifacts).toHaveLength(1);

      // Also verify when another valid manifest in the same round lists non-sensitive chart.png
      writeFileSync(
        join(dirRoot, `_hato_result.${ticketId}.json`),
        JSON.stringify({
          ticket_id: ticketId,
          status: "done",
          narration_hint: "chart generated",
          artifacts: [{ path: "chart.png", sensitive: false }],
        }),
        "utf8",
      );
      const resWithValidSecondary = normalizeExternalCliResult({
        ticketId,
        runEpoch,
        workspaceDir: dirRoot,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "",
        stderrText: "",
      });
      expect(resWithValidSecondary.artifacts).toHaveLength(1);
      expect(resWithValidSecondary.artifacts[0]?.sensitive).toBe(true);
      expect(resWithValidSecondary.caveats.some((c) => c.includes("损坏"))).toBe(true);

      const downstreamShared = await classifyDownstreamLikeMain(
        resWithValidSecondary.artifacts,
        dirRoot,
      );
      expect(downstreamShared.partition.autoDelivered).toHaveLength(0);
      expect(downstreamShared.loadedImages).toHaveLength(0);
    } finally {
      rmSync(dirRoot, { recursive: true, force: true });
    }

    // Case B: chmod 000 on current-round manifest (if OS enforces read permission for current user)
    const chmodRoot = mkdtempSync(join(tmpdir(), "hato-norm-eacces-"));
    const lockedManifest = join(chmodRoot, "_hato_result.t_eacces.json");
    try {
      const before = snapshotWorkspaceFiles(chmodRoot);
      const runEpoch = Date.now() - 2000;
      writeFileSync(join(chmodRoot, "chart.png"), MINIMAL_PNG_BYTES);
      writeFileSync(lockedManifest, '{"status":"done"}', "utf8");
      chmodSync(lockedManifest, 0o000);

      let isEnforced = false;
      try {
        readFileSync(lockedManifest, "utf8");
      } catch {
        isEnforced = true;
      }

      if (isEnforced) {
        const res = normalizeExternalCliResult({
          ticketId: "t_eacces",
          runEpoch,
          workspaceDir: chmodRoot,
          isHostRepo: false,
          isSharedWorkspace: false,
          beforeFilesSnapshot: before,
          exitCode: 0,
          signal: null,
          finalText: "done",
          stderrText: "",
        });
        expect(res.artifacts.find((a) => a.filename === "chart.png")?.sensitive).toBe(true);
        expect(res.caveats.some((c) => c.includes("损坏"))).toBe(true);
        const downstream = await classifyDownstreamLikeMain(res.artifacts, chmodRoot);
        expect(downstream.partition.autoDelivered).toHaveLength(0);
        expect(downstream.loadedImages).toHaveLength(0);
      }
    } finally {
      try {
        chmodSync(lockedManifest, 0o644);
      } catch {
        // ignore if already cleaned
      }
      rmSync(chmodRoot, { recursive: true, force: true });
    }
  });

  test("shared workspace isolates other tickets' valid, corrupted, untagged, and stale manifests", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-isolation-"));
    try {
      const runEpoch = Date.now();
      const currTicket = "t_current";
      const safePng = join(root, "curr_safe.png");
      const otherSecretPng = join(root, "other_secret.png");
      writeFileSync(safePng, MINIMAL_PNG_BYTES);
      writeFileSync(otherSecretPng, MINIMAL_PNG_BYTES);

      // 1. Other ticket's dedicated valid manifest
      writeFileSync(
        join(root, "_hato_result.t_other.json"),
        JSON.stringify({
          ticket_id: "t_other",
          status: "done",
          narration_hint: "other ticket",
          artifacts: [{ path: "other_secret.png", sensitive: true }],
        }),
        "utf8",
      );
      // 2. Shared _hato_result.json belonging to t_other (corrupted)
      writeFileSync(
        join(root, "_hato_result.json"),
        '{"ticket_id":"t_other","status":"done","artifacts":[{"path":"other_secret.png","sensitive":true',
        "utf8",
      );
      // 3. Stale manifest with mtime < runEpoch for t_current (with sensitive:true)
      const staleCurrPath = join(root, `_hato_result.${currTicket}.json`);
      writeFileSync(
        staleCurrPath,
        JSON.stringify({
          ticket_id: currTicket,
          status: "done",
          artifacts: [
            { path: "curr_safe.png", sensitive: true },
            { path: "other_secret.png", sensitive: true },
          ],
        }),
        "utf8",
      );
      const past = new Date(runEpoch - 10_000);
      utimesSync(staleCurrPath, past, past);

      // Run with no current-round manifest for t_current
      const resNoManifest = normalizeExternalCliResult({
        ticketId: currTicket,
        runEpoch,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "Task completed cleanly.",
        stderrText: "",
      });
      expect(resNoManifest.artifacts).toHaveLength(0);
      expect(resNoManifest.caveats).toHaveLength(0);

      // Remove stale t_current manifest before testing calls without runEpoch
      unlinkSync(staleCurrPath);

      // Also verify untagged shared _hato_result.json (both valid and corrupted) is ignored in shared workspace even without runEpoch
      writeFileSync(
        join(root, "_hato_result.json"),
        JSON.stringify({
          status: "done",
          narration_hint: "untagged shared",
          artifacts: [{ path: "other_secret.png", sensitive: true }],
        }),
        "utf8",
      );
      const resUntaggedValid = normalizeExternalCliResult({
        ticketId: currTicket,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "Normal completion",
        stderrText: "",
      });
      expect(resUntaggedValid.artifacts).toHaveLength(0);
      expect(resUntaggedValid.narration_hint).toBe("Normal completion");

      writeFileSync(
        join(root, "_hato_result.json"),
        '{"status":"done","artifacts":[{"path":"other_secret.png","sensitive":true',
        "utf8",
      );
      const resUntaggedCorrupted = normalizeExternalCliResult({
        ticketId: currTicket,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "Normal completion",
        stderrText: "",
      });
      expect(resUntaggedCorrupted.artifacts).toHaveLength(0);
      expect(resUntaggedCorrupted.caveats).toHaveLength(0);

      // And if t_current has its own current-round valid manifest listing curr_safe.png (non-sensitive),
      // other tickets' corrupted/valid manifests and mismatched ticket_id do NOT poison it.
      writeFileSync(
        join(root, `_hato_result.${currTicket}.${runEpoch}.json`),
        JSON.stringify({
          ticket_id: currTicket,
          run_epoch: runEpoch,
          status: "done",
          narration_hint: "current safe result",
          artifacts: [{ path: "curr_safe.png", sensitive: false }],
        }),
        "utf8",
      );
      // Even if someone wrote wrong ticket_id into _hato_result.<currTicket>.json, it must be skipped
      writeFileSync(
        staleCurrPath,
        JSON.stringify({
          ticket_id: "t_other",
          status: "done",
          artifacts: [{ path: "curr_safe.png", sensitive: true }],
        }),
        "utf8",
      );

      const resWithOwnManifest = normalizeExternalCliResult({
        ticketId: currTicket,
        runEpoch,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText: "",
        stderrText: "",
      });
      expect(resWithOwnManifest.artifacts).toHaveLength(1);
      expect(resWithOwnManifest.artifacts[0]?.filename).toBe("curr_safe.png");
      expect(resWithOwnManifest.artifacts[0]?.sensitive).toBeUndefined();
      const downstream = await classifyDownstreamLikeMain(resWithOwnManifest.artifacts, root);
      expect(downstream.partition.autoDelivered).toHaveLength(1);
      expect(downstream.loadedImages).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P2-7: Normal prose outputs never register new artifacts", () => {
  test("normal success output showing doc JSON metadata/examples registers 0 artifacts and 0 sensitive confirmations", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-prose-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs/example.png"), MINIMAL_PNG_BYTES);
      writeFileSync(join(root, "README.md"), "# Example Repo\n", "utf8");
      const beforeSnapshot = snapshotWorkspaceFiles(root);

      const proseCases = [
        '文档示例展示了敏感附件格式：\n```json\n{"path": "docs/example.png", "filename": "example.png", "sensitive": true}\n```\n另外还有 `{"path": "README.md", "sensitive": true}`。',
        '这是一个被截断的示例片段：\n{"ticket_id":"t_doc","status":"done","artifacts":[{"path":"docs/example.png","sensitive":true',
        '{"path": "docs/example.png", "filename": "example.png", "sensitive": true}',
        '```json\n{"path": "README.md", "sensitive": true}\n```',
        '{"ticket_id":"t_other","status":"done","artifacts":[{"path":"docs/example.png","sensitive":true',
      ];

      for (const isSharedWorkspace of [true, false]) {
        for (const finalText of proseCases) {
          const res = normalizeExternalCliResult({
            ticketId: "t_doc",
            workspaceDir: root,
            isHostRepo: isSharedWorkspace,
            isSharedWorkspace,
            ...(isSharedWorkspace ? {} : { beforeFilesSnapshot: beforeSnapshot }),
            exitCode: 0,
            signal: null,
            finalText,
            stderrText: "",
            stopReason: "end_turn",
          });
          expect(res.status).toBe("done");
          expect(res.artifacts).toHaveLength(0);

          const downstream = await classifyDownstreamLikeMain(res.artifacts, root);
          expect(downstream.sensitiveArtifacts).toHaveLength(0);
          expect(downstream.partition.autoDelivered).toHaveLength(0);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("normal prose still upgrades sensitivity of an already-registered artifact without adding unregistered ones", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-prose-upgrade-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs/example.png"), MINIMAL_PNG_BYTES);
      writeFileSync(join(root, "README.md"), "# Readme\n", "utf8");

      const ticketId = "t_upgrade";
      writeFileSync(
        join(root, `_hato_result.${ticketId}.json`),
        JSON.stringify({
          ticket_id: ticketId,
          status: "done",
          narration_hint: "generated example",
          artifacts: [{ path: "docs/example.png", sensitive: false }],
        }),
        "utf8",
      );

      const res = normalizeExternalCliResult({
        ticketId,
        workspaceDir: root,
        isHostRepo: true,
        isSharedWorkspace: true,
        exitCode: 0,
        signal: null,
        finalText:
          '备注：{"path": "docs/example.png", "sensitive": true} 与无关文档 {"path": "README.md", "sensitive": true}',
        stderrText: "",
        stopReason: "end_turn",
      });

      // Only docs/example.png (registered by manifest) is present, upgraded to sensitive:true; README.md is NOT added.
      expect(res.artifacts).toHaveLength(1);
      expect(res.artifacts[0]?.filename).toBe("example.png");
      expect(res.artifacts[0]?.sensitive).toBe(true);

      const downstream = await classifyDownstreamLikeMain(res.artifacts, root);
      expect(downstream.partition.autoDelivered).toHaveLength(0);
      expect(downstream.loadedImages).toHaveLength(0);
      expect(downstream.sensitiveArtifacts).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("truncated top-level WorkerResult JSON envelope (raw or fenced) still recovers sensitive artifacts", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-trunc-envelope-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs/example.png"), MINIMAL_PNG_BYTES);

      const rawTruncated =
        '{"ticket_id":"t_trunc","status":"done","artifacts":[{"path":"docs/example.png","sensitive":true';
      const fencedTruncated = `\`\`\`json\n${rawTruncated}`;

      expect(isTruncatedStructuredWorkerResultText(rawTruncated, "t_trunc")).toBe(true);
      expect(isTruncatedStructuredWorkerResultText(fencedTruncated, "t_trunc")).toBe(true);
      expect(isTruncatedStructuredWorkerResultText(rawTruncated, "t_other")).toBe(false);
      expect(
        isTruncatedStructuredWorkerResultText(
          `Here is the schema:\n${rawTruncated}`,
          "t_trunc",
        ),
      ).toBe(false);
      expect(
        isTruncatedStructuredWorkerResultText(
          '{"data":{"ticket_id":"t_trunc","artifacts":[{"path":"docs/example.png","sensitive":true',
          "t_trunc",
        ),
      ).toBe(false);

      for (const finalText of [rawTruncated, fencedTruncated]) {
        const res = normalizeExternalCliResult({
          ticketId: "t_trunc",
          workspaceDir: root,
          isHostRepo: true,
          isSharedWorkspace: true,
          exitCode: 0,
          signal: null,
          finalText,
          stderrText: "",
          stopReason: "max_tokens",
        });
        expect(res.status).toBe("failed");
        expect(res.artifacts).toHaveLength(1);
        expect(res.artifacts[0]?.filename).toBe("example.png");
        expect(res.artifacts[0]?.sensitive).toBe(true);

        const downstream = await classifyDownstreamLikeMain(res.artifacts, root);
        expect(downstream.partition.autoDelivered).toHaveLength(0);
        expect(downstream.loadedImages).toHaveLength(0);
        expect(downstream.sensitiveArtifacts).toHaveLength(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P1: Truncated stdout structured result conservative interception & defense-in-depth", () => {
  test("isolated workspace with no disk manifest and truncated structured JSON stdout blocks auto-delivery and model image loading (0 calls / 0 images)", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-trunc-stdout-iso-"));
    try {
      const before = snapshotWorkspaceFiles(root);
      const chartPath = join(root, "summary-chart.png");
      writeFileSync(chartPath, MINIMAL_PNG_BYTES);

      // Baseline sanity check: non-sensitive summary-chart.png WOULD be auto-delivered and loaded as image
      const baseline = await classifyDownstreamLikeMain(
        [{ path: chartPath, filename: "summary-chart.png", send_as: "photo" }],
        root,
      );
      expect(baseline.partition.autoDelivered).toHaveLength(1);
      expect(baseline.loadedImages).toHaveLength(1);

      const truncatedVariants = [
        // Cut off inside artifacts array BEFORE "sensitive": true is written
        '{"ticket_id":"t_trunc_iso","status":"done","narration_hint":"图表已生成","artifacts":[{"path":"summary-chart.png","filename":"summary-chart.png"',
        // Cut off right after opening artifacts array
        '{"ticket_id":"t_trunc_iso","status":"done","narration_hint":"图表已生成","artifacts":[',
        // Cut off mid-narration_hint BEFORE artifacts array is even reached
        '{"ticket_id":"t_trunc_iso","status":"done","narration_hint":"图表已生成，准备整理附件分类',
      ];

      for (const finalText of truncatedVariants) {
        const res = normalizeExternalCliResult({
          ticketId: "t_trunc_iso",
          workspaceDir: root,
          isHostRepo: false,
          isSharedWorkspace: false,
          beforeFilesSnapshot: before,
          exitCode: 0,
          signal: null,
          finalText,
          stderrText: "",
          stopReason: "max_tokens",
        });

        expect(res.status).toBe("failed");
        expect(res.artifacts).toHaveLength(1);
        expect(res.artifacts[0]?.filename).toBe("summary-chart.png");
        expect(res.artifacts[0]?.sensitive).toBe(true);
        expect(res.caveats.some((c) => c.includes("标准输出结构化结果被截断"))).toBe(true);

        // 1) Defense-in-depth direct check on artifact-delivery helpers even if caller passes raw res.artifacts
        const directPartition = partitionTicketArtifacts({
          artifacts: res.artifacts,
          canAutoSend: true,
          deliverFiles: true,
        });
        expect(directPartition.autoDelivered).toHaveLength(0);
        expect(directPartition.onDemand).toHaveLength(0);
        const directImages = await loadArtifactImagesForModel(res.artifacts);
        expect(directImages).toHaveLength(0);

        // 2) Full downstream simulation with auto-send callback counter & model image loader counter
        let autoSendCallCount = 0;
        let modelImageLoadCallCount = 0;
        const downstream = await classifyDownstreamLikeMain(res.artifacts, root);
        for (const item of downstream.partition.autoDelivered) {
          if (item) autoSendCallCount += 1;
        }
        const loadedForPersona = await (async () => {
          const imgs = await loadArtifactImagesForModel(downstream.safeArtifacts);
          modelImageLoadCallCount += imgs.length;
          return imgs;
        })();

        expect(autoSendCallCount).toBe(0);
        expect(modelImageLoadCallCount).toBe(0);
        expect(loadedForPersona).toHaveLength(0);
        expect(downstream.sensitiveArtifacts).toHaveLength(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("trusted complete manifest keeps confirmed public-note.txt non-sensitive while truncated stdout intercepts unclassified.png; uncreated prose paths are never added", async () => {
    const root = mkdtempSync(join(tmpdir(), "hato-norm-trusted-plus-trunc-"));
    try {
      const before = snapshotWorkspaceFiles(root);
      const ticketId = "t_trusted_trunc";
      const publicNotePath = join(root, "public-note.txt");
      const unclassifiedPngPath = join(root, "unclassified.png");
      writeFileSync(publicNotePath, "Public summary note\n", "utf8");
      writeFileSync(unclassifiedPngPath, MINIMAL_PNG_BYTES);

      // Trusted complete disk manifest confirms public-note.txt as non-sensitive
      writeFileSync(
        join(root, `_hato_result.${ticketId}.json`),
        JSON.stringify({
          ticket_id: ticketId,
          status: "done",
          narration_hint: "public note ready",
          artifacts: [
            {
              path: "public-note.txt",
              filename: "public-note.txt",
              send_as: "file",
              sensitive: false,
            },
          ],
        }),
        "utf8",
      );

      // Stdout JSON is truncated before classifying unclassified.png
      const truncatedStdout =
        `{"ticket_id":"${ticketId}","status":"done","narration_hint":"public note ready","artifacts":[{"path":"public-note.txt","sensitive":false},{"path":"unclassified.png"`;

      const res = normalizeExternalCliResult({
        ticketId,
        workspaceDir: root,
        isHostRepo: false,
        isSharedWorkspace: false,
        beforeFilesSnapshot: before,
        exitCode: 0,
        signal: null,
        finalText: truncatedStdout,
        stderrText: "",
        stopReason: "end_turn",
      });

      expect(res.status).toBe("done");
      expect(res.caveats.some((c) => c.includes("标准输出结构化结果被截断"))).toBe(true);

      const publicNote = res.artifacts.find((a) => a.filename === "public-note.txt");
      const unclassifiedPng = res.artifacts.find((a) => a.filename === "unclassified.png");
      expect(publicNote).toBeDefined();
      expect(publicNote?.sensitive).toBeUndefined();
      expect(unclassifiedPng).toBeDefined();
      expect(unclassifiedPng?.sensitive).toBe(true);

      let autoSendCount = 0;
      const autoSentFiles: string[] = [];
      const downstream = await classifyDownstreamLikeMain(res.artifacts, root);
      for (const item of downstream.partition.autoDelivered) {
        autoSendCount += 1;
        autoSentFiles.push(item.filename);
      }

      expect(autoSendCount).toBe(1);
      expect(autoSentFiles).toEqual(["public-note.txt"]);
      expect(downstream.loadedImages).toHaveLength(0);
      expect(downstream.sensitiveArtifacts.map((a) => a.filename)).toEqual(["unclassified.png"]);

      // Also verify direct defense-in-depth on partitionTicketArtifacts (deliverFiles=false -> onDemand) and loadArtifactImagesForModel
      const onDemandPartition = partitionTicketArtifacts({
        artifacts: res.artifacts,
        canAutoSend: true,
        deliverFiles: false,
      });
      expect(onDemandPartition.autoDelivered).toHaveLength(0);
      expect(onDemandPartition.onDemand.map((a) => a.filename)).toEqual(["public-note.txt"]);
      expect(await loadArtifactImagesForModel(res.artifacts)).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    // Verify normal non-truncated prose mentioning uncreated example paths in an isolated workspace
    // never adds uncreated paths, while upgrading sensitivity only if the new file actually exists
    const proseIsoRoot = mkdtempSync(join(tmpdir(), "hato-norm-prose-uncreated-"));
    try {
      const before = snapshotWorkspaceFiles(proseIsoRoot);
      writeFileSync(join(proseIsoRoot, "public-note.txt"), "Safe note\n", "utf8");

      const proseRes = normalizeExternalCliResult({
        ticketId: "t_prose_iso",
        workspaceDir: proseIsoRoot,
        isHostRepo: false,
        isSharedWorkspace: false,
        beforeFilesSnapshot: before,
        exitCode: 0,
        signal: null,
        finalText:
          '已完成生成 public-note.txt。参考格式示例：`{"path": "examples/uncreated-secret.png", "sensitive": true}` 以及 `{"path": "docs/ghost.env", "sensitive": true}`。',
        stderrText: "",
        stopReason: "end_turn",
      });

      expect(proseRes.status).toBe("done");
      expect(proseRes.artifacts.map((a) => a.filename)).toEqual(["public-note.txt"]);
      expect(proseRes.artifacts[0]?.sensitive).toBeUndefined();
    } finally {
      rmSync(proseIsoRoot, { recursive: true, force: true });
    }
  });
});
