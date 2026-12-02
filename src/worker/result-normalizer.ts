import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { WorkerResultSchema, type WorkerResult } from "../dispatch/schema.js";
import { isSensitiveEnvFilePath } from "../persona/tools.js";

export interface NormalizeExternalCliResultParams {
  ticketId: string;
  runEpoch?: number;
  workspaceDir: string;
  isHostRepo: boolean;
  isSharedWorkspace?: boolean;
  beforeFilesSnapshot?: ReadonlySet<string>;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  finalText: string;
  stderrText: string;
  structuredError?: string;
  permissionDeniedReason?: string;
  confirmRequired?: { key: string; reason: string };
  stopReason?: string;
  timedOut?: boolean;
}

export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const IGNORED_ARTIFACT_NAMES = new Set([
  "_hato_result.json",
  "_hato_stream.jsonl",
]);
const IGNORED_ARTIFACT_EXTENSIONS = new Set([".jsonl", ".log", ".tmp", ".bak"]);
// Linux kernels assign inode mtimes from CLOCK_REALTIME_COARSE (typically 1-10ms behind Date.now()).
const FS_MTIME_COARSE_SLOP_MS = 25;

/**
 * Snapshot regular files in an isolated workspace before worker execution
 * so newly created/updated artifacts can be detected deterministically afterward.
 */
export function snapshotWorkspaceFiles(workspaceDir: string): Set<string> {
  const out = new Set<string>();
  if (!existsSync(workspaceDir)) return out;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name === "node_modules" || name === ".agents") continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile()) {
          out.add(relative(workspaceDir, full).replace(/\\/g, "/"));
        }
      } catch {
        // ignore transient files
      }
    }
  };
  walk(workspaceDir, 0);
  return out;
}

/**
 * Combine 4 signals (optional `_hato_result.json`, exit code/signal, final text/JSONL status,
 * and workspace file diff) into a uniform Wall-3 `WorkerResult`.
 */
export function normalizeExternalCliResult(
  params: NormalizeExternalCliResultParams,
): WorkerResult {
  const isSharedWorkspace = params.isSharedWorkspace ?? params.isHostRepo;

  if (params.confirmRequired && !params.timedOut) {
    return {
      ticket_id: params.ticketId,
      status: "awaiting_confirm",
      narration_hint: params.confirmRequired.reason,
      verbatim_blocks: [],
      artifacts: [],
      required_secrets: [],
      caveats: [],
      confirm_action: params.confirmRequired.reason,
      confirm_key: params.confirmRequired.key,
    };
  }

  const hasHardFailure = Boolean(
    params.timedOut ||
      (params.exitCode !== null && params.exitCode !== 0) ||
      params.signal ||
      params.structuredError ||
      params.stopReason === "refusal" ||
      params.stopReason === "cancelled" ||
      params.stopReason === "max_tokens" ||
      params.stopReason === "max_turn_requests",
  );
  const explicitInspection = inspectExplicitResultFiles(
    params.ticketId,
    params.workspaceDir,
    params.runEpoch,
    params.exitCode,
    isSharedWorkspace,
    hasHardFailure,
    Boolean(params.timedOut),
  );
  const explicit = explicitInspection.parsed;
  const hasCorruptedManifest = explicitInspection.corruptedManifestPaths.length > 0;

  const parsedJsonText = tryParseJsonWorkerResult(
    params.ticketId,
    params.finalText,
    params.workspaceDir,
    hasHardFailure,
    Boolean(params.timedOut),
  );

  const diffStat =
    !isSharedWorkspace && params.isHostRepo ? tryReadGitDiffStat(params.workspaceDir) : "";
  const newFiles = isSharedWorkspace
    ? []
    : collectNewArtifacts(params.workspaceDir, params.beforeFilesSnapshot);

  const isTruncatedFinalJson =
    !parsedJsonText && isTruncatedStructuredWorkerResultText(params.finalText, params.ticketId);
  const hasIncompleteStructuredResult = hasCorruptedManifest || isTruncatedFinalJson;
  const partialSensitiveArtifacts = [
    ...explicitInspection.partialSensitiveArtifacts,
    ...(isTruncatedFinalJson
      ? extractPartialSensitiveArtifacts(params.finalText, params.workspaceDir)
      : []),
  ];
  const partialTruncatedArtifacts = [
    ...explicitInspection.partialTruncatedArtifacts,
    ...(isTruncatedFinalJson
      ? extractPartialTruncatedArtifacts(params.finalText, params.workspaceDir)
      : []),
  ];
  const proseSensitiveHints =
    !parsedJsonText && !isTruncatedFinalJson
      ? extractPartialSensitiveArtifacts(params.finalText, params.workspaceDir)
      : [];

  const baseResult = resolveBaseWorkerResult({
    params,
    explicit,
    parsedJsonText,
    diffStat,
    newFiles,
  });

  const confirmedManifestPaths = new Set<string>();
  if (!explicitInspection.hasUnreadableManifest) {
    const trustedLists: ReadonlyArray<readonly WorkerResult["artifacts"][number][]> = [
      explicit?.accepted ? explicit.result.artifacts : [],
      explicitInspection.secondaryAcceptedArtifacts,
      parsedJsonText?.accepted ? parsedJsonText.result.artifacts : [],
    ];
    for (const list of trustedLists) {
      for (const item of list) {
        const resolvedPath = resolveAuthorizedWorkspacePath(item.path, params.workspaceDir);
        if (resolvedPath) {
          confirmedManifestPaths.add(resolvedPath);
        }
      }
    }
  }

  const conservativeNewFiles = hasIncompleteStructuredResult
    ? newFiles.map((artifact) =>
        confirmedManifestPaths.has(artifact.path)
          ? artifact
          : { ...artifact, sensitive: true as const },
      )
    : newFiles;

  const conservativePartialTruncated = hasIncompleteStructuredResult
    ? partialTruncatedArtifacts.map((artifact) =>
        confirmedManifestPaths.has(artifact.path)
          ? artifact
          : { ...artifact, sensitive: true as const },
      )
    : [];

  // Always aggregate artifact sensitivity across every round source (explicit manifests,
  // finalText JSON, partial/corrupted manifest or truncated envelope, and new workspace files
  // when relevant) so an accepted result from one source cannot drop `sensitive: true` from another.
  const mergedArtifactsRaw = mergeArtifacts(
    params.workspaceDir,
    baseResult.artifacts,
    explicit?.result.artifacts ?? [],
    explicitInspection.secondaryArtifacts,
    parsedJsonText?.result.artifacts ?? [],
    partialSensitiveArtifacts,
    conservativePartialTruncated,
    hasIncompleteStructuredResult ? conservativeNewFiles : [],
  );
  const proseSensitivePaths = new Set(proseSensitiveHints.map((item) => item.path));
  const finalArtifacts = mergedArtifactsRaw.map((artifact) => {
    const unconfirmedIncomplete =
      hasIncompleteStructuredResult && !confirmedManifestPaths.has(artifact.path);
    return artifact.sensitive === true ||
      unconfirmedIncomplete ||
      proseSensitivePaths.has(artifact.path)
      ? { ...artifact, sensitive: true as const }
      : artifact;
  });

  const caveats = [...baseResult.caveats];
  if (hasCorruptedManifest) {
    const corruptedCaveat =
      "结果清单文件无法读取、损坏或截断，未确认的新增文件已按敏感文件拦截，未自动外发或载入图片上下文。";
    if (!caveats.includes(corruptedCaveat)) {
      caveats.push(corruptedCaveat);
    }
  }
  if (isTruncatedFinalJson) {
    const truncatedStdoutCaveat =
      "标准输出结构化结果被截断，未由完整清单确认分类的附件已按敏感文件暂缓自动外发与图片上下文载入。";
    if (!caveats.includes(truncatedStdoutCaveat)) {
      caveats.push(truncatedStdoutCaveat);
    }
  }

  return {
    ...baseResult,
    artifacts: finalArtifacts,
    caveats,
  };
}

function resolveBaseWorkerResult(ctx: {
  params: NormalizeExternalCliResultParams;
  explicit: ParsedStructuredWorkerResult | null;
  parsedJsonText: ParsedStructuredWorkerResult | null;
  diffStat: string;
  newFiles: WorkerResult["artifacts"];
}): WorkerResult {
  const { params, explicit, parsedJsonText, diffStat, newFiles } = ctx;
  if (explicit?.accepted) {
    return explicit.result;
  }
  if (parsedJsonText?.accepted) {
    return parsedJsonText.result;
  }

  if (params.timedOut) {
    return {
      ticket_id: params.ticketId,
      status: "failed",
      narration_hint: "后台执行超时中止，请检查任务范围或分步执行。",
      verbatim_blocks: buildDiagnosticBlocks(params.finalText, params.stderrText, diffStat),
      artifacts: newFiles,
      required_secrets: [],
      caveats: ["执行超时被中止"],
    };
  }

  if (params.permissionDeniedReason) {
    return {
      ticket_id: params.ticketId,
      status: "needs_input",
      narration_hint: `后台工具权限受限，需要你的确认或调整：${params.permissionDeniedReason}`,
      verbatim_blocks: [],
      artifacts: [],
      required_secrets: [],
      caveats: [],
      question: params.permissionDeniedReason,
    };
  }

  if ((params.exitCode !== null && params.exitCode !== 0) || params.signal || params.structuredError) {
    const reason =
      params.structuredError ||
      params.stderrText.trim().split(/\r?\n/).slice(-3).join(" | ") ||
      `exitCode=${String(params.exitCode)} signal=${String(params.signal)}`;
    return {
      ticket_id: params.ticketId,
      status: "failed",
      narration_hint: `后台执行失败：${reason.slice(0, 200)}`,
      verbatim_blocks: buildDiagnosticBlocks(params.finalText, params.stderrText, diffStat),
      artifacts: newFiles,
      required_secrets: [],
      caveats: [reason.slice(0, 240)],
    };
  }

  if (params.stopReason === "refusal") {
    return {
      ticket_id: params.ticketId,
      status: "failed",
      narration_hint: "后台执行被代理拒绝。",
      verbatim_blocks: buildDiagnosticBlocks(params.finalText, params.stderrText, diffStat),
      artifacts: newFiles,
      required_secrets: [],
      caveats: ["ACP stopReason=refusal"],
    };
  }

  if (params.stopReason === "cancelled") {
    return {
      ticket_id: params.ticketId,
      status: "failed",
      narration_hint: "后台任务已被取消。",
      verbatim_blocks: buildDiagnosticBlocks(params.finalText, params.stderrText, diffStat),
      artifacts: newFiles,
      required_secrets: [],
      caveats: ["ACP stopReason=cancelled"],
    };
  }

  if (params.stopReason === "max_tokens" || params.stopReason === "max_turn_requests") {
    const limitLabel =
      params.stopReason === "max_tokens"
        ? "达到最大输出 token 限制 (max_tokens)"
        : "达到最大轮次请求限制 (max_turn_requests)";
    const partialSummary = summarizeCleanText(params.finalText);
    return {
      ticket_id: params.ticketId,
      status: "failed",
      narration_hint: partialSummary
        ? `后台任务未完成（${limitLabel}）：${partialSummary}`
        : `后台任务未完成：${limitLabel}。`,
      verbatim_blocks: buildDiagnosticBlocks(params.finalText, params.stderrText, diffStat),
      artifacts: newFiles,
      required_secrets: [],
      caveats: [`ACP stopReason=${params.stopReason}`],
    };
  }

  const trimmedFinal = params.finalText.trim();
  const hasWorkspaceChanges = newFiles.length > 0 || diffStat.length > 0;

  if (!hasWorkspaceChanges && looksLikeNeedsInputQuestion(trimmedFinal)) {
    return {
      ticket_id: params.ticketId,
      status: "needs_input",
      narration_hint: trimmedFinal,
      verbatim_blocks: [],
      artifacts: [],
      required_secrets: [],
      caveats: [],
      question: trimmedFinal,
    };
  }

  const summary =
    summarizeCleanText(trimmedFinal) ||
    (hasWorkspaceChanges ? "已完成后台工作区修改与产物生成。" : "后台任务执行完成。");

  const verbatimBlocks = buildCompletionBlocks(trimmedFinal, diffStat);
  return {
    ticket_id: params.ticketId,
    status: "done",
    narration_hint: summary,
    verbatim_blocks: verbatimBlocks,
    artifacts: newFiles,
    required_secrets: [],
    caveats: [],
  };
}

export function looksLikeNeedsInputQuestion(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  const lastLines = clean.split(/\r?\n/).slice(-4).join("\n");
  if (!/[？?]\s*$/.test(lastLines) && !/(请确认|请提供|请问|告诉我|需要你|which option|please provide|please confirm|clarify)/i.test(lastLines)) {
    return false;
  }
  if (clean.length > 1200) return false;
  return true;
}

/**
 * Resolve `rawPath` inside `workspaceDir` and verify (via `realpathSync` when present)
 * that it does not escape the authorized workspace via `..`, absolute paths, or symlinks.
 */
export function resolveAuthorizedWorkspacePath(
  rawPath: string,
  workspaceDir: string,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const workspaceResolved = resolve(workspaceDir);
  const candidate = resolve(workspaceResolved, trimmed);
  try {
    const workspaceReal = existsSync(workspaceResolved)
      ? realpathSync(workspaceResolved)
      : workspaceResolved;
    if (existsSync(candidate)) {
      const targetReal = realpathSync(candidate);
      const rel = relative(workspaceReal, targetReal);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        return null;
      }
      return targetReal;
    }
    const rel = relative(workspaceResolved, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function canAcceptStructuredResult(params: {
  result: WorkerResult;
  hasExplicitStatus: boolean;
  hasHardFailure: boolean;
  timedOut: boolean;
}): boolean {
  if (params.timedOut) {
    return false;
  }
  if (params.hasHardFailure && params.result.status === "done") {
    return false;
  }
  if (params.hasHardFailure && !params.hasExplicitStatus) {
    return false;
  }
  return true;
}

interface ParsedStructuredWorkerResult {
  result: WorkerResult;
  accepted: boolean;
}

interface ExplicitResultInspection {
  parsed: ParsedStructuredWorkerResult | null;
  secondaryArtifacts: WorkerResult["artifacts"];
  secondaryAcceptedArtifacts: WorkerResult["artifacts"];
  corruptedManifestPaths: string[];
  hasUnreadableManifest: boolean;
  partialSensitiveArtifacts: WorkerResult["artifacts"];
  partialTruncatedArtifacts: WorkerResult["artifacts"];
}

function inspectExplicitResultFiles(
  ticketId: string,
  workspaceDir: string,
  runEpoch?: number,
  exitCode?: number | null,
  isSharedWorkspace = false,
  hasHardFailure = false,
  timedOut = false,
): ExplicitResultInspection {
  const safeTicketId = ticketId.replace(/[^A-Za-z0-9._-]+/g, "_");
  const candidates: Array<{ path: string; isShared: boolean; isEpochScoped: boolean }> = [];
  if (runEpoch !== undefined) {
    candidates.push({
      path: join(workspaceDir, `_hato_result.${safeTicketId}.${runEpoch}.json`),
      isShared: false,
      isEpochScoped: true,
    });
  }
  candidates.push({
    path: join(workspaceDir, `_hato_result.${safeTicketId}.json`),
    isShared: false,
    isEpochScoped: false,
  });
  candidates.push({
    path: join(workspaceDir, "_hato_result.json"),
    isShared: true,
    isEpochScoped: false,
  });

  let parsedResult: ParsedStructuredWorkerResult | null = null;
  const secondaryArtifacts: WorkerResult["artifacts"] = [];
  const secondaryAcceptedArtifacts: WorkerResult["artifacts"] = [];
  const corruptedManifestPaths: string[] = [];
  let hasUnreadableManifest = false;
  const partialSensitiveArtifacts: WorkerResult["artifacts"] = [];
  const partialTruncatedArtifacts: WorkerResult["artifacts"] = [];

  for (const { path, isShared, isEpochScoped } of candidates) {
    let lstat: Stats;
    try {
      lstat = lstatSync(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      if (!isShared || !isSharedWorkspace) {
        corruptedManifestPaths.push(path);
        hasUnreadableManifest = true;
      }
      continue;
    }

    let st: Stats = lstat;
    let statError = false;
    if (lstat.isSymbolicLink()) {
      const authorizedPath = resolveAuthorizedWorkspacePath(path, workspaceDir);
      if (!authorizedPath) {
        statError = true;
      } else {
        try {
          st = statSync(authorizedPath);
        } catch {
          statError = true;
        }
      }
    }

    if (!isEpochScoped && runEpoch !== undefined) {
      const freshnessMtimeMs = lstat.isSymbolicLink()
        ? Math.max(lstat.mtimeMs, statError ? 0 : st.mtimeMs)
        : st.mtimeMs;
      if (freshnessMtimeMs + FS_MTIME_COARSE_SLOP_MS < runEpoch) {
        continue;
      }
    }

    let rawText = "";
    let readFailed = statError || !st.isFile();
    if (!readFailed) {
      try {
        rawText = readFileSync(path, "utf8");
      } catch {
        readFailed = true;
      }
    }

    if (readFailed) {
      // Only trigger conservative protection when we can attribute this manifest path
      // to the current ticket and round without risking cross-ticket interference.
      if (!isShared || !isSharedWorkspace) {
        corruptedManifestPaths.push(path);
        hasUnreadableManifest = true;
      }
      continue;
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(rawText) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }

    if (!parsed) {
      if (runEpoch !== undefined) {
        const epochMatch = rawText.match(/"run_epoch"\s*:\s*(\d+)/);
        if (epochMatch?.[1] && Number(epochMatch[1]) !== runEpoch) {
          continue;
        }
      }
      const ticketIdMatch = rawText.match(/"ticket_id"\s*:\s*"((?:\\.|[^"\\])*)"/);
      const matchedTicketId = ticketIdMatch?.[1]
        ? unescapeJsonStringLiteral(ticketIdMatch[1]).trim()
        : "";
      if (matchedTicketId && matchedTicketId !== ticketId) {
        continue;
      }
      if (isShared && isSharedWorkspace && matchedTicketId !== ticketId) {
        continue;
      }
      corruptedManifestPaths.push(path);
      partialSensitiveArtifacts.push(...extractPartialSensitiveArtifacts(rawText, workspaceDir));
      partialTruncatedArtifacts.push(...extractPartialTruncatedArtifacts(rawText, workspaceDir));
      continue;
    }

    if (
      runEpoch !== undefined &&
      typeof parsed.run_epoch === "number" &&
      parsed.run_epoch !== runEpoch
    ) {
      continue;
    }
    if (
      typeof parsed.ticket_id === "string" &&
      parsed.ticket_id.trim() &&
      parsed.ticket_id.trim() !== ticketId
    ) {
      continue;
    }
    if (
      isShared &&
      isSharedWorkspace &&
      (typeof parsed.ticket_id !== "string" || parsed.ticket_id.trim() !== ticketId)
    ) {
      continue;
    }
    const coerced = coerceWorkerResult(ticketId, parsed, workspaceDir);
    if (!coerced) {
      corruptedManifestPaths.push(path);
      partialSensitiveArtifacts.push(...extractPartialSensitiveArtifacts(rawText, workspaceDir));
      partialTruncatedArtifacts.push(...extractPartialTruncatedArtifacts(rawText, workspaceDir));
      continue;
    }
    if (
      isShared &&
      exitCode !== null &&
      exitCode !== undefined &&
      exitCode !== 0 &&
      coerced.status === "done" &&
      (typeof parsed.ticket_id !== "string" || parsed.ticket_id.trim() !== ticketId)
    ) {
      continue;
    }
    const hasExplicitStatus = typeof parsed.status === "string" && parsed.status.trim().length > 0;
    const accepted = canAcceptStructuredResult({
      result: coerced,
      hasExplicitStatus,
      hasHardFailure,
      timedOut,
    });
    if (!parsedResult) {
      parsedResult = { result: coerced, accepted };
    } else {
      secondaryArtifacts.push(...coerced.artifacts);
      if (accepted) {
        secondaryAcceptedArtifacts.push(...coerced.artifacts);
      }
    }
  }

  return {
    parsed: parsedResult,
    secondaryArtifacts,
    secondaryAcceptedArtifacts,
    corruptedManifestPaths,
    hasUnreadableManifest,
    partialSensitiveArtifacts,
    partialTruncatedArtifacts,
  };
}

const WORKER_RESULT_ALLOWED_KEYS = new Set([
  "ticket_id",
  "status",
  "narration_hint",
  "verbatim_blocks",
  "artifacts",
  "required_secrets",
  "caveats",
  "question",
  "confirm_action",
  "confirm_key",
  "run_epoch",
]);

const WORKER_RESULT_SIGNATURE_KEYS = new Set([
  "ticket_id",
  "narration_hint",
  "verbatim_blocks",
  "artifacts",
  "required_secrets",
  "caveats",
  "question",
  "confirm_action",
]);

function isLikelyWorkerResultJson(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const keys = Object.keys(raw as Record<string, unknown>);
  if (keys.length === 0) return false;
  if (keys.some((k) => !WORKER_RESULT_ALLOWED_KEYS.has(k))) return false;
  return keys.some((k) => WORKER_RESULT_SIGNATURE_KEYS.has(k));
}

function tryParseJsonWorkerResult(
  ticketId: string,
  finalText: string,
  workspaceDir?: string,
  hasHardFailure = false,
  timedOut = false,
): ParsedStructuredWorkerResult | null {
  const trimmed = finalText.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  const candidateText = fencedMatch ? fencedMatch[1]!.trim() : trimmed;
  if (!candidateText.startsWith("{") || !candidateText.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(candidateText) as unknown;
    if (!isLikelyWorkerResultJson(parsed)) return null;
    const coerced = coerceWorkerResult(ticketId, parsed, workspaceDir);
    if (!coerced) return null;
    const hasExplicitStatus = typeof parsed.status === "string" && parsed.status.trim().length > 0;
    const accepted = canAcceptStructuredResult({
      result: coerced,
      hasExplicitStatus,
      hasHardFailure,
      timedOut,
    });
    return { result: coerced, accepted };
  } catch {
    return null;
  }
}

function stripTopLevelJsonFenceForTruncation(text: string): string {
  const trimmed = text.trim();
  const closedFence = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (closedFence) {
    return closedFence[1]!.trim();
  }
  const openFence = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*)$/i);
  if (openFence) {
    return openFence[1]!.trim();
  }
  return trimmed;
}

/**
 * Returns true only when `finalText` is a truncated top-level WorkerResult JSON envelope
 * belonging to `ticketId` (as opposed to ordinary prose containing JSON examples).
 */
export function isTruncatedStructuredWorkerResultText(
  finalText: string,
  ticketId: string,
): boolean {
  const candidateText = stripTopLevelJsonFenceForTruncation(finalText);
  if (!candidateText.startsWith("{")) return false;
  try {
    JSON.parse(candidateText);
    return false;
  } catch {
    // Expected for truncated JSON envelopes
  }

  const ticketIdMatch = candidateText.match(/"ticket_id"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (ticketIdMatch?.[1] !== undefined) {
    const parsedTicketId = unescapeJsonStringLiteral(ticketIdMatch[1]).trim();
    if (parsedTicketId !== ticketId) {
      return false;
    }
  }

  const topLevelKeys = new Set<string>();
  let sawValueForArtifacts = false;
  let topLevelArtifactsArray = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  let expectingTopLevelValueForKey: string | null = null;
  let sawColonForTopLevelKey = false;
  let closedAtRoot = false;

  for (let i = 0; i < candidateText.length; i++) {
    const ch = candidateText[i]!;
    if (closedAtRoot) {
      if (!/\s/.test(ch)) {
        return false;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        if (depth === 1 && stringStart !== -1 && expectingTopLevelValueForKey === null) {
          const rawKey = candidateText.slice(stringStart + 1, i);
          const key = unescapeJsonStringLiteral(rawKey);
          let j = i + 1;
          while (j < candidateText.length && /\s/.test(candidateText[j]!)) j++;
          if (candidateText[j] === ":") {
            topLevelKeys.add(key);
            expectingTopLevelValueForKey = key;
            sawColonForTopLevelKey = false;
          }
        }
        stringStart = -1;
      }
      continue;
    }

    if (depth === 1 && expectingTopLevelValueForKey !== null) {
      if (!sawColonForTopLevelKey) {
        if (ch === ":") {
          sawColonForTopLevelKey = true;
        }
        continue;
      }
      if (/\s/.test(ch)) continue;
      if (expectingTopLevelValueForKey === "artifacts") {
        sawValueForArtifacts = true;
        if (ch === "[") {
          topLevelArtifactsArray = true;
        }
      }
      expectingTopLevelValueForKey = null;
      sawColonForTopLevelKey = false;
    }

    if (ch === '"') {
      inString = true;
      stringStart = i;
      continue;
    }

    if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        closedAtRoot = true;
      }
    }
  }

  if (topLevelKeys.size === 0) return false;
  if (sawValueForArtifacts && !topLevelArtifactsArray) return false;
  let hasSignatureKey = false;
  for (const key of topLevelKeys) {
    if (!WORKER_RESULT_ALLOWED_KEYS.has(key)) {
      return false;
    }
    if (WORKER_RESULT_SIGNATURE_KEYS.has(key)) {
      hasSignatureKey = true;
    }
  }
  return hasSignatureKey;
}

function unescapeJsonStringLiteral(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

export function extractPartialTruncatedArtifacts(
  finalText: string,
  workspaceDir: string,
): WorkerResult["artifacts"] {
  if (!finalText || !workspaceDir) return [];
  const artifactsIdx = finalText.search(/"artifacts"\s*:\s*\[/);
  if (artifactsIdx < 0) return [];
  const tail = finalText.slice(artifactsIdx);
  const artifacts: WorkerResult["artifacts"] = [];
  const seen = new Set<string>();
  const objectPattern = /\{[^{}]*(?:\}|$)/g;
  for (const match of tail.matchAll(objectPattern)) {
    const segment = match[0];
    const pathMatch = segment.match(/"path"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (!pathMatch?.[1]) continue;
    const rawPath = unescapeJsonStringLiteral(pathMatch[1]);
    const resolvedPath = resolveAuthorizedWorkspacePath(rawPath, workspaceDir);
    if (!resolvedPath || seen.has(resolvedPath) || !existsSync(resolvedPath)) continue;
    seen.add(resolvedPath);
    const filenameMatch = segment.match(/"filename"\s*:\s*"((?:\\.|[^"\\])*)"/);
    const filename =
      (filenameMatch?.[1] ? unescapeJsonStringLiteral(filenameMatch[1]) : "") ||
      basename(rawPath) ||
      resolvedPath.split("/").pop() ||
      rawPath;
    const ext = filename.includes(".") ? `.${filename.split(".").pop()!.toLowerCase()}` : "";
    const sendAsMatch = segment.match(/"send_as"\s*:\s*"(photo|file)"/);
    const sendAs: "photo" | "file" =
      sendAsMatch?.[1] === "photo" || IMAGE_EXTENSIONS.has(ext) ? "photo" : "file";
    const markedSensitive = /"sensitive"\s*:\s*true\b/.test(segment);
    artifacts.push({
      path: resolvedPath,
      filename,
      send_as: sendAs,
      ...(markedSensitive ? { sensitive: true } : {}),
    });
  }
  return artifacts;
}

export function extractPartialSensitiveArtifacts(
  finalText: string,
  workspaceDir: string,
): WorkerResult["artifacts"] {
  if (!finalText || !workspaceDir) return [];
  const artifacts: WorkerResult["artifacts"] = [];
  const seen = new Set<string>();
  const objectPattern = /\{[^{}]*(?:\}|$)/g;
  for (const match of finalText.matchAll(objectPattern)) {
    const segment = match[0];
    if (!/"sensitive"\s*:\s*true\b/.test(segment)) continue;
    const pathMatch = segment.match(/"path"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (!pathMatch?.[1]) continue;
    const rawPath = unescapeJsonStringLiteral(pathMatch[1]);
    const resolvedPath = resolveAuthorizedWorkspacePath(rawPath, workspaceDir);
    if (!resolvedPath || seen.has(resolvedPath) || !existsSync(resolvedPath)) continue;
    seen.add(resolvedPath);
    const filenameMatch = segment.match(/"filename"\s*:\s*"((?:\\.|[^"\\])*)"/);
    const filename =
      (filenameMatch?.[1] ? unescapeJsonStringLiteral(filenameMatch[1]) : "") ||
      basename(rawPath) ||
      resolvedPath.split("/").pop() ||
      rawPath;
    const ext = filename.includes(".") ? `.${filename.split(".").pop()!.toLowerCase()}` : "";
    const sendAsMatch = segment.match(/"send_as"\s*:\s*"(photo|file)"/);
    const sendAs: "photo" | "file" =
      sendAsMatch?.[1] === "photo" || IMAGE_EXTENSIONS.has(ext) ? "photo" : "file";
    artifacts.push({
      path: resolvedPath,
      filename,
      send_as: sendAs,
      sensitive: true,
    });
  }
  return artifacts;
}

export function mergeArtifacts(
  workspaceDir?: string,
  ...lists: Array<readonly WorkerResult["artifacts"][number][]>
): WorkerResult["artifacts"] {
  const deduped = new Map<string, WorkerResult["artifacts"][number]>();
  for (const list of lists) {
    for (const item of list) {
      const rawPath = typeof item.path === "string" ? item.path.trim() : "";
      if (!rawPath) continue;
      const resolvedPath = workspaceDir
        ? resolveAuthorizedWorkspacePath(rawPath, workspaceDir)
        : rawPath;
      if (!resolvedPath) continue;
      const filename =
        (typeof item.filename === "string" && item.filename ? item.filename : "") ||
        basename(rawPath) ||
        resolvedPath.split("/").pop() ||
        rawPath;
      const ext = filename.includes(".") ? `.${filename.split(".").pop()!.toLowerCase()}` : "";
      const sendAs: "photo" | "file" =
        item.send_as === "photo" || IMAGE_EXTENSIONS.has(ext) ? "photo" : "file";
      const isSensitive =
        item.sensitive === true ||
        isSensitiveEnvFilePath(rawPath) ||
        isSensitiveEnvFilePath(filename) ||
        isSensitiveEnvFilePath(resolvedPath);
      const existing = deduped.get(resolvedPath);
      if (existing) {
        if (isSensitive && existing.sensitive !== true) {
          existing.sensitive = true;
        }
        if (sendAs === "photo" && existing.send_as !== "photo") {
          existing.send_as = "photo";
        }
        if (
          isSensitive &&
          !isSensitiveEnvFilePath(existing.filename) &&
          isSensitiveEnvFilePath(filename)
        ) {
          existing.filename = filename;
        }
      } else {
        deduped.set(resolvedPath, {
          path: resolvedPath,
          filename,
          send_as: sendAs,
          ...(isSensitive ? { sensitive: true } : {}),
        });
      }
    }
  }
  return [...deduped.values()];
}

function coerceWorkerResult(
  ticketId: string,
  raw: Record<string, unknown>,
  workspaceDir?: string,
): WorkerResult | null {
  if (typeof raw.ticket_id === "string" && raw.ticket_id.trim() && raw.ticket_id.trim() !== ticketId) {
    return null;
  }
  const rawArtifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
  const dedupedArtifacts = new Map<string, Record<string, unknown>>();
  const nonObjectArtifacts: unknown[] = [];
  for (const item of rawArtifacts) {
    if (!item || typeof item !== "object") {
      nonObjectArtifacts.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rawPath = typeof rec.path === "string" ? rec.path.trim() : "";
    const resolvedPath = workspaceDir
      ? resolveAuthorizedWorkspacePath(rawPath, workspaceDir)
      : rawPath;
    if (!resolvedPath) {
      continue;
    }
    const filename =
      typeof rec.filename === "string" && rec.filename
        ? rec.filename
        : (rawPath ? basename(rawPath) : "") || resolvedPath.split("/").pop() || rawPath;
    const ext = filename.includes(".") ? `.${filename.split(".").pop()!.toLowerCase()}` : "";
    const sendAs =
      rec.send_as === "photo" || IMAGE_EXTENSIONS.has(ext) ? "photo" : "file";
    const isSensitive =
      rec.sensitive === true ||
      isSensitiveEnvFilePath(rawPath) ||
      isSensitiveEnvFilePath(filename) ||
      isSensitiveEnvFilePath(resolvedPath);
    const { sensitive: _ignoredSensitive, ...restRec } = rec;
    const normalizedItem: Record<string, unknown> = {
      ...restRec,
      path: resolvedPath,
      filename,
      send_as: sendAs,
      ...(isSensitive ? { sensitive: true } : {}),
    };
    const existing = dedupedArtifacts.get(resolvedPath);
    if (existing) {
      const mergedSensitive = existing.sensitive === true || isSensitive;
      if (mergedSensitive && existing.sensitive !== true) {
        existing.sensitive = true;
      }
      if (
        isSensitive &&
        typeof existing.filename === "string" &&
        !isSensitiveEnvFilePath(existing.filename) &&
        isSensitiveEnvFilePath(filename)
      ) {
        existing.filename = filename;
      }
    } else {
      dedupedArtifacts.set(resolvedPath, normalizedItem);
    }
  }
  const normalizedArtifacts = [...dedupedArtifacts.values(), ...nonObjectArtifacts];
  const candidate: Record<string, unknown> = {
    ticket_id: ticketId,
    status: raw.status ?? "done",
    narration_hint: typeof raw.narration_hint === "string" ? raw.narration_hint : "",
    verbatim_blocks: Array.isArray(raw.verbatim_blocks) ? raw.verbatim_blocks : [],
    artifacts: normalizedArtifacts,
    required_secrets: Array.isArray(raw.required_secrets) ? raw.required_secrets : [],
    caveats: Array.isArray(raw.caveats) ? raw.caveats : [],
    ...(typeof raw.question === "string" ? { question: raw.question } : {}),
    ...(typeof raw.confirm_action === "string" ? { confirm_action: raw.confirm_action } : {}),
  };
  return Value.Check(WorkerResultSchema, candidate) ? (candidate as WorkerResult) : null;
}

export function collectNewArtifacts(
  workspaceDir: string,
  beforeSnapshot?: ReadonlySet<string>,
): WorkerResult["artifacts"] {
  if (!beforeSnapshot || !existsSync(workspaceDir)) return [];
  const after = snapshotWorkspaceFiles(workspaceDir);
  const artifacts: WorkerResult["artifacts"] = [];
  for (const rel of [...after].sort()) {
    if (beforeSnapshot.has(rel)) continue;
    const baseName = rel.split("/").pop() ?? rel;
    if (IGNORED_ARTIFACT_NAMES.has(baseName) || /^_hato_result(?:\..+)?\.json$/.test(baseName)) continue;
    const ext = baseName.includes(".") ? `.${baseName.split(".").pop()!.toLowerCase()}` : "";
    if (IGNORED_ARTIFACT_EXTENSIONS.has(ext)) continue;
    const safePath = resolveAuthorizedWorkspacePath(rel, workspaceDir);
    if (!safePath) continue;
    const isSensitive =
      isSensitiveEnvFilePath(rel) ||
      isSensitiveEnvFilePath(baseName) ||
      isSensitiveEnvFilePath(safePath);
    artifacts.push({
      path: safePath,
      filename: baseName,
      send_as: IMAGE_EXTENSIONS.has(ext) ? "photo" : "file",
      ...(isSensitive ? { sensitive: true } : {}),
    });
    if (artifacts.length >= 6) break;
  }
  return artifacts;
}

function tryReadGitDiffStat(workspaceDir: string): string {
  try {
    const out = execFileSync("git", ["diff", "--stat"], {
      cwd: workspaceDir,
      timeout: 3000,
      encoding: "utf8",
    });
    return out.trim();
  } catch {
    return "";
  }
}

function summarizeCleanText(text: string): string {
  if (!text) return "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > 280 ? `${singleLine.slice(0, 277)}...` : singleLine;
}

function buildCompletionBlocks(
  finalText: string,
  diffStat: string,
): WorkerResult["verbatim_blocks"] {
  const blocks: WorkerResult["verbatim_blocks"] = [];
  if (diffStat) {
    blocks.push({ title: "工作区变更摘要 (git diff --stat)", format: "text", content: diffStat });
  }
  if (finalText && (finalText.includes("```") || finalText.length > 280)) {
    blocks.push({
      title: "执行输出详情",
      format: "markdown",
      content: finalText.slice(0, 3500),
    });
  }
  return blocks;
}

function buildDiagnosticBlocks(
  finalText: string,
  stderrText: string,
  diffStat: string,
): WorkerResult["verbatim_blocks"] {
  const blocks: WorkerResult["verbatim_blocks"] = [];
  if (stderrText.trim()) {
    blocks.push({
      title: "错误输出 (stderr)",
      format: "text",
      content: stderrText.trim().slice(-2000),
    });
  }
  if (finalText.trim()) {
    blocks.push({
      title: "末轮输出",
      format: "markdown",
      content: finalText.trim().slice(-2000),
    });
  }
  if (diffStat) {
    blocks.push({ title: "工作区变更 (git diff --stat)", format: "text", content: diffStat });
  }
  return blocks;
}
