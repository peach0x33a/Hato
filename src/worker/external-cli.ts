import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import type { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SKILLS_DIR,
  isWorkerBackendEnabled,
  resolveBackendPermissionPreset,
  resolveWorkerExternalCliConfig,
  type HatoConfig,
} from "../config/app.js";
import { resolveMcpServerEntries, type McpConfig } from "../config/mcp.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import { computeContextToken, getProcessContextSecret } from "../dispatch/context-slice.js";
import type { WorkerMandate, WorkerResult } from "../dispatch/schema.js";
import { selectWorkerSkills } from "../skills/loader.js";
import { logInfo, logWarn, summarizeError } from "../utils/logger.js";
import {
  AcpSessionConnection,
  abortAllActiveAcpProbes,
  type AcpCloseOutcome,
} from "./acp/client.js";
import { evaluateAcpPermissionRequest } from "./acp/permission-policy.js";
import type { WorkerExecutionMode } from "./acp/types.js";
import { workerActivityHub } from "./activity-stream.js";
import { verifyExternalCliBackend, type ExternalCliBackend } from "./cli-probe.js";
import {
  prepareExternalCliOverlay,
  resolveBackendCommand,
  type ContextMcpSpec,
} from "./overlay.js";
import { normalizeExternalCliResult, snapshotWorkspaceFiles } from "./result-normalizer.js";
import {
  mergeWorkerAbortOutcomes,
  type ExecutionProgressCallback,
  type ExecutionRunner,
  type TicketExecutionHandle,
  type WorkerAbortOutcome,
} from "./backend.js";

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|credential|credentials|hato_context_secret|hato_context_token)$/i;

const SENSITIVE_QUERY_PARAM_RE =
  /(?:token|api[_-]?key|key|secret|auth|password|passwd|sig|signature|credential)/i;

const SENSITIVE_CLI_FLAG_RE =
  /^--?(?:token|api[_-]?key|apikey|secret|password|passwd|auth|authorization|bearer|credential|headers?|H)$/i;

function redactUrlSecrets(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    if (parsed.username) {
      parsed.username = "REDACTED";
      mutated = true;
    }
    if (parsed.password) {
      parsed.password = "REDACTED";
      mutated = true;
    }
    for (const [k] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        parsed.searchParams.set(k, "REDACTED");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl.replace(
      /([?&][^=&]*(?:token|api[_-]?key|key|secret|auth|password|passwd|sig|signature|credential)[^=&]*=)[^&\s]*/gi,
      "$1REDACTED",
    );
  }
}

function redactInlineArgSecret(arg: string): string {
  let out = arg.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  if (/^https?:\/\//i.test(out)) {
    return redactUrlSecrets(out);
  }
  const eqIdx = out.indexOf("=");
  if (eqIdx > 0) {
    const lhs = out.slice(0, eqIdx).replace(/^--?/, "");
    if (SENSITIVE_KEY_RE.test(lhs) || SENSITIVE_QUERY_PARAM_RE.test(lhs)) {
      return `${out.slice(0, eqIdx + 1)}[REDACTED]`;
    }
  }
  const colonIdx = out.indexOf(":");
  if (colonIdx > 0) {
    const headerName = out.slice(0, colonIdx).trim();
    if (SENSITIVE_KEY_RE.test(headerName)) {
      return `${out.slice(0, colonIdx + 1)} [REDACTED]`;
    }
  }
  return out;
}

const SAFE_STARTUP_VALUE_FLAGS = new Set([
  "--model",
  "-m",
  "--approval-mode",
  "--permission-mode",
  "--mode",
  "--format",
  "--output-format",
  "--cwd",
  "--dir",
]);

const BACKEND_BOOLEAN_FLAGS: Partial<Record<ExternalCliBackend, ReadonlySet<string>>> = {
  "antigravity-cli": new Set(["--sandbox", "--dangerously-skip-permissions"]),
};

/**
 * Format CLI startup args for application logs using an allowlist so arbitrary flag values
 * (such as `--access-token <secret>`) are never logged in plaintext.
 */
export function formatSafeStartupArgsForLog(
  args: readonly string[],
  backend?: ExternalCliBackend,
): string {
  const out: string[] = [];
  const booleanFlags = backend ? BACKEND_BOOLEAN_FLAGS[backend] : undefined;
  let expectAllowlistedValue = false;
  let expectRedactedValue = false;

  for (const arg of args) {
    if (expectAllowlistedValue) {
      if (arg.startsWith("-")) {
        expectAllowlistedValue = false;
      } else {
        out.push(redactInlineArgSecret(arg));
        expectAllowlistedValue = false;
        continue;
      }
    }
    if (expectRedactedValue) {
      if (arg.startsWith("-")) {
        expectRedactedValue = false;
      } else {
        out.push("[REDACTED]");
        expectRedactedValue = false;
        continue;
      }
    }
    if (arg.startsWith("-")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flagName = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        out.push(
          SAFE_STARTUP_VALUE_FLAGS.has(flagName) && !booleanFlags?.has(flagName)
            ? `${flagName}=${redactInlineArgSecret(val)}`
            : `${flagName}=[REDACTED]`,
        );
      } else {
        out.push(arg);
        if (booleanFlags?.has(arg)) {
          // Boolean switch: takes no value argument.
        } else if (SAFE_STARTUP_VALUE_FLAGS.has(arg)) {
          expectAllowlistedValue = true;
        } else {
          expectRedactedValue = true;
        }
      }
      continue;
    }
    out.push(redactInlineArgSecret(arg));
  }
  return out.join(" ");
}

function redactCliArgs(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  let redactNext = false;
  for (const item of args) {
    if (typeof item !== "string") {
      redactNext = false;
      out.push(item);
      continue;
    }
    if (redactNext) {
      out.push("[REDACTED]");
      redactNext = false;
      continue;
    }
    if (SENSITIVE_CLI_FLAG_RE.test(item)) {
      out.push(item);
      redactNext = true;
      continue;
    }
    out.push(redactInlineArgSecret(item));
  }
  return out;
}

function redactMcpServerEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const obj = { ...(entry as Record<string, unknown>) };
  if (typeof obj.url === "string") {
    obj.url = redactUrlSecrets(obj.url);
  }
  if (Array.isArray(obj.args)) {
    obj.args = redactCliArgs(obj.args);
  }
  if (Array.isArray(obj.env)) {
    obj.env = obj.env.map((item) => {
      if (item && typeof item === "object" && "name" in item) {
        return { ...(item as Record<string, unknown>), value: "[REDACTED]" };
      }
      return item;
    });
  } else if (obj.env && typeof obj.env === "object") {
    const redactedEnv: Record<string, string> = {};
    for (const k of Object.keys(obj.env as Record<string, unknown>)) {
      redactedEnv[k] = "[REDACTED]";
    }
    obj.env = redactedEnv;
  }
  if (Array.isArray(obj.headers)) {
    obj.headers = obj.headers.map((item) => {
      if (item && typeof item === "object" && "name" in item) {
        return { ...(item as Record<string, unknown>), value: "[REDACTED]" };
      }
      return item;
    });
  } else if (obj.headers && typeof obj.headers === "object") {
    const redactedHeaders: Record<string, string> = {};
    for (const k of Object.keys(obj.headers as Record<string, unknown>)) {
      redactedHeaders[k] = "[REDACTED]";
    }
    obj.headers = redactedHeaders;
  }
  return obj;
}

function redactProtocolValue(value: unknown, keyName?: string): unknown {
  if (value === null || value === undefined) return value;
  if (keyName && SENSITIVE_KEY_RE.test(keyName)) {
    return "[REDACTED]";
  }
  if (typeof value === "string" && keyName && /^(?:url|uri|endpoint)$/i.test(keyName)) {
    return redactUrlSecrets(value);
  }
  if (Array.isArray(value)) {
    if (keyName === "mcpServers") {
      return value.map((item) => redactMcpServerEntry(item));
    }
    return value.map((item) => redactProtocolValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactProtocolValue(v, k);
    }
    return out;
  }
  return value;
}

/**
 * Redact MCP environment variables, HTTP headers, and credential fields from ACP protocol log lines.
 */
export function redactAcpProtocolLogLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return line;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return JSON.stringify(redactProtocolValue(parsed));
    } catch {
      // fall through to regex redaction for malformed JSON
    }
  }
  return line.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
}

export interface ExternalCliRunnerDeps {
  getHatoConfig: () => HatoConfig;
  getMcpConfig: () => McpConfig;
  proxyRouter: ScopedProxyRouter;
  spawnProcess?: typeof spawn;
  cancelGraceMs?: number;
  killGraceMs?: number;
  postKillWaitMs?: number;
  verifyBackendCapabilities?: (
    backend: ExternalCliBackend,
    command: string,
  ) => Promise<{ ok: boolean; reason?: string }>;
}

interface PooledAcpSession {
  conn: AcpSessionConnection;
  sessionId: string;
  backend: ExternalCliBackend;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveAcpExecution {
  controller: AbortController;
  conn?: AcpSessionConnection;
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return { aborted: true };
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          reject(err);
        }
      },
    );
  });
}

const SESSION_POOL_TTL_MS = 15 * 60 * 1000;

/**
 * Unified ACP ExecutionRunner for external coding agents:
 * `codex-cli`, `antigravity-cli`, `opencode-v2`, `external-pi`, and `claude-code`.
 * Uses Agent Client Protocol (JSON-RPC 2.0 over stdio) for session lifecycle,
 * MCP injection, permission mediation, live activity streaming, and cancellation.
 */
function summarizeAcpCloseOutcomes(outcomes: readonly AcpCloseOutcome[]): WorkerAbortOutcome {
  const uniqueOutcomes = new Set(outcomes);
  let processExitUnconfirmed = false;
  const unconfirmedPids = new Set<number>();
  const unconfirmedPgids = new Set<number>();

  for (const outcome of uniqueOutcomes) {
    if (!outcome.confirmed) {
      processExitUnconfirmed = true;
      if (outcome.pid !== undefined) {
        unconfirmedPids.add(outcome.pid);
      }
      if (outcome.pgid !== undefined) {
        unconfirmedPgids.add(outcome.pgid);
      }
    }
  }

  if (!processExitUnconfirmed) {
    return { processExitUnconfirmed: false };
  }
  return {
    processExitUnconfirmed: true,
    unconfirmedPids: [...unconfirmedPids],
    ...(unconfirmedPgids.size > 0 ? { unconfirmedPgids: [...unconfirmedPgids] } : {}),
  };
}

export class ExternalCliRunner implements ExecutionRunner {
  private readonly activeExecutions = new Map<string, ActiveAcpExecution>();
  private readonly pooledSessions = new Map<string, PooledAcpSession>();
  private readonly abortingTickets = new Map<string, number>();
  private readonly pendingConfirmKeyByTicket = new Map<string, string>();
  private readonly approvedConfirmKeysByTicket = new Map<string, Set<string>>();
  private readonly inFlightCloses = new Map<
    AcpSessionConnection,
    { ticketId: string; promise: Promise<AcpCloseOutcome> }
  >();

  constructor(private readonly deps: ExternalCliRunnerDeps) {}

  private closeTrackedConnection(
    ticketId: string,
    conn: AcpSessionConnection,
  ): Promise<AcpCloseOutcome> {
    const existing = this.inFlightCloses.get(conn);
    if (existing) {
      return existing.promise;
    }
    const promise = conn
      .closeDetailed()
      .catch((): AcpCloseOutcome => ({ confirmed: false }))
      .finally(() => {
        this.inFlightCloses.delete(conn);
      });
    this.inFlightCloses.set(conn, { ticketId, promise });
    return promise;
  }

  async execute(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    callbacks?: ExecutionProgressCallback,
  ): Promise<WorkerResult> {
    return this.runAcp({
      mode: "start",
      ticket,
      mandate,
      callbacks,
    });
  }

  async resume(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    userReply: string,
    callbacks?: ExecutionProgressCallback,
  ): Promise<WorkerResult> {
    if (callbacks?.approvedConfirm) {
      let approved = this.approvedConfirmKeysByTicket.get(ticket.ticketId);
      if (!approved) {
        approved = new Set();
        this.approvedConfirmKeysByTicket.set(ticket.ticketId, approved);
      }
      const pendingKey = this.pendingConfirmKeyByTicket.get(ticket.ticketId) ?? callbacks.approvedConfirmKey;
      if (pendingKey) {
        approved.add(pendingKey);
        this.pendingConfirmKeyByTicket.delete(ticket.ticketId);
      }
    }

    if (!ticket.externalSessionId && !this.pooledSessions.has(ticket.ticketId)) {
      return this.runAcp({
        mode: "start",
        ticket,
        mandate,
        userReplyFallback: userReply,
        callbacks,
      });
    }
    return this.runAcp({
      mode: "resume",
      ticket,
      mandate,
      userReply,
      callbacks,
    });
  }

  private isTicketAborted(ticketId: string, signal: AbortSignal): boolean {
    return signal.aborted || this.abortingTickets.has(ticketId);
  }

  async abort(ticketId: string): Promise<WorkerAbortOutcome> {
    const prevCount = this.abortingTickets.get(ticketId) ?? 0;
    this.abortingTickets.set(ticketId, prevCount + 1);
    // Keep the event loop alive until all ACP cancel() + closeDetailed() promises finish.
    const keepaliveTimer = setInterval(() => undefined, 1000);
    try {
      // Abort active execution and detach pooled session synchronously before any await
      // so a concurrent resume() cannot slip in and start prompting.
      const execution = this.activeExecutions.get(ticketId);
      if (execution) {
        execution.controller.abort();
      }
      const pooled = this.pooledSessions.get(ticketId);
      if (pooled) {
        clearTimeout(pooled.timer);
        this.pooledSessions.delete(ticketId);
      }

      const closePromises = new Set<Promise<AcpCloseOutcome>>();
      for (const entry of this.inFlightCloses.values()) {
        if (entry.ticketId === ticketId) {
          closePromises.add(entry.promise);
        }
      }

      if (pooled) {
        closePromises.add(this.closeTrackedConnection(ticketId, pooled.conn));
      }
      if (execution?.conn) {
        await execution.conn.cancel().catch(() => undefined);
        closePromises.add(this.closeTrackedConnection(ticketId, execution.conn));
      }

      for (const entry of this.inFlightCloses.values()) {
        if (entry.ticketId === ticketId) {
          closePromises.add(entry.promise);
        }
      }

      const outcomes = closePromises.size > 0 ? await Promise.all([...closePromises]) : [];
      return summarizeAcpCloseOutcomes(outcomes);
    } finally {
      clearInterval(keepaliveTimer);
      const cur = this.abortingTickets.get(ticketId) ?? 1;
      if (cur <= 1) {
        this.abortingTickets.delete(ticketId);
      } else {
        this.abortingTickets.set(ticketId, cur - 1);
      }
    }
  }

  async abortAll(): Promise<WorkerAbortOutcome> {
    const keepaliveTimer = setInterval(() => undefined, 1000);
    try {
      const ids = new Set<string>([
        ...this.activeExecutions.keys(),
        ...this.pooledSessions.keys(),
        ...[...this.inFlightCloses.values()].map((entry) => entry.ticketId),
      ]);
      const ticketOutcomes = await Promise.all([...ids].map((id) => this.abort(id)));
      const remainingCloseOutcomes =
        this.inFlightCloses.size > 0
          ? await Promise.all([...this.inFlightCloses.values()].map((entry) => entry.promise))
          : [];
      const probeOutcomes = await abortAllActiveAcpProbes();
      return mergeWorkerAbortOutcomes([
        ...ticketOutcomes,
        summarizeAcpCloseOutcomes(remainingCloseOutcomes),
        summarizeAcpCloseOutcomes(probeOutcomes),
      ]);
    } finally {
      clearInterval(keepaliveTimer);
    }
  }

  private buildAbortedResult(ticketId: string, activityPersistDir: string): WorkerResult {
    workerActivityHub.upsert(
      ticketId,
      {
        kind: "lifecycle",
        state: "error",
        title: "任务已手动中止",
      },
      { persistDir: activityPersistDir, flushImmediate: true },
    );
    return {
      ticket_id: ticketId,
      status: "failed",
      narration_hint: "后台任务已被手动中止。",
      verbatim_blocks: [],
      artifacts: [],
      required_secrets: [],
      caveats: ["用户取消或系统中止"],
    };
  }

  private takePooledSession(
    ticketId: string,
    backend: ExternalCliBackend,
  ): PooledAcpSession | null {
    const entry = this.pooledSessions.get(ticketId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.pooledSessions.delete(ticketId);
    if (entry.backend !== backend || !entry.conn.isAlive) {
      void this.closeTrackedConnection(ticketId, entry.conn);
      return null;
    }
    return entry;
  }

  private parkPooledSession(
    ticketId: string,
    backend: ExternalCliBackend,
    conn: AcpSessionConnection,
    sessionId: string,
  ): void {
    const existing = this.pooledSessions.get(ticketId);
    if (existing) {
      clearTimeout(existing.timer);
      void this.closeTrackedConnection(ticketId, existing.conn);
    }
    const timer = setTimeout(() => {
      const cur = this.pooledSessions.get(ticketId);
      if (cur && cur.conn === conn) {
        this.pooledSessions.delete(ticketId);
        void this.closeTrackedConnection(ticketId, conn);
      }
    }, SESSION_POOL_TTL_MS);
    timer.unref();
    this.pooledSessions.set(ticketId, { conn, sessionId, backend, timer });
  }

  private async runAcp(params: {
    mode: "start" | "resume";
    ticket: TicketExecutionHandle;
    mandate: WorkerMandate;
    userReply?: string;
    userReplyFallback?: string;
    callbacks?: ExecutionProgressCallback;
  }): Promise<WorkerResult> {
    const { ticket, mandate, callbacks } = params;
    if (ticket.backend === "builtin-pi") {
      throw new Error("ExternalCliRunner cannot execute builtin-pi backend");
    }

    const backend = ticket.backend as ExternalCliBackend;
    const hatoConfig = this.deps.getHatoConfig();
    if (!isWorkerBackendEnabled(hatoConfig, backend)) {
      return {
        ticket_id: ticket.ticketId,
        status: "failed",
        narration_hint: `外部 CLI 后端 "${backend}" 已在设置中禁用，请改用已启用的后端。`,
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [`backend "${backend}" is disabled in config`],
      };
    }

    const workerCliRoot = resolve(dirname(hatoConfig.paths.workspaces_dir), "worker-cli");
    const activityPersistDir = join(workerCliRoot, "activity");

    const execution: ActiveAcpExecution = {
      controller: new AbortController(),
    };
    this.activeExecutions.set(ticket.ticketId, execution);
    const { signal } = execution.controller;
    let logStream: ReturnType<typeof createWriteStream> | null = null;

    try {
      if (this.isTicketAborted(ticket.ticketId, signal)) {
        execution.controller.abort();
        return this.buildAbortedResult(ticket.ticketId, activityPersistDir);
      }
      const capRace = await raceWithAbort(
        this.checkBackendCapabilitiesGate(backend, hatoConfig),
        signal,
      );
      if (capRace.aborted || this.isTicketAborted(ticket.ticketId, signal)) {
        return this.buildAbortedResult(ticket.ticketId, activityPersistDir);
      }
      const capCheck = capRace.value;
      if (!capCheck.ok) {
        const reason =
          capCheck.reason || `外部 CLI 后端 "${backend}" 未通过 ACP 协议握手校验。`;
        return {
          ticket_id: ticket.ticketId,
          status: "failed",
          narration_hint: reason,
          verbatim_blocks: [],
          artifacts: [],
          required_secrets: [],
          caveats: [reason],
        };
      }

    const executionMode: WorkerExecutionMode =
      mandate.execution_mode === "vm_unrestricted" ? "vm_unrestricted" : "isolated";
    const isVmUnrestricted = executionMode === "vm_unrestricted";
    const isSharedWorkspace =
      isVmUnrestricted || mandate.is_host_repo || mandate.workspace_mode === "host_repo";
    mkdirSync(mandate.workspace_dir, { recursive: true });
    const beforeSnapshot = isSharedWorkspace
      ? undefined
      : snapshotWorkspaceFiles(mandate.workspace_dir);

    const selectedSkills = selectWorkerSkills(
      hatoConfig.paths.skills_dir?.trim() || DEFAULT_SKILLS_DIR,
      mandate.skills,
    );
    const workerProxyEnv =
      mandate.network === "none"
        ? {
            HTTP_PROXY: "http://127.0.0.1:0",
            HTTPS_PROXY: "http://127.0.0.1:0",
            ALL_PROXY: "socks5://127.0.0.1:0",
            NO_PROXY: "",
          }
        : mandate.network === "egress"
          ? this.deps.proxyRouter.getWorkerProxyEnv("worker")
          : this.deps.proxyRouter.getWorkerProxyEnv("llm-calling");

    const contextMcp = buildContextMcpSpec({
      hatoConfig,
      ticketId: ticket.ticketId,
      contextId: ticket.contextId,
    });

    const mcpConfig = this.deps.getMcpConfig();
    const allowSet = new Set(mandate.allowed_mcp_servers.map((n) => n.trim()).filter(Boolean));
    const workerMcpPolicies = resolveMcpServerEntries(mcpConfig, "worker")
      .filter((srv) => srv.enabled && allowSet.has(srv.name))
      .map((srv) => ({
        name: srv.name,
        allowedTools: srv.allowedTools,
        deniedTools: srv.disabledTools,
        confirmTools: srv.confirmTools,
      }));

    const overlay = prepareExternalCliOverlay({
      backend,
      ticketId: ticket.ticketId,
      workspaceDir: mandate.workspace_dir,
      isHostRepo: mandate.is_host_repo,
      executionMode,
      hatoConfig,
      mcpConfig,
      allowedMcpServers: mandate.allowed_mcp_servers,
      selectedSkills,
      contextMcp,
      workerProxyEnv,
      proxyRouter: mandate.network === "none" ? undefined : this.deps.proxyRouter,
    });

    const extCfg = resolveWorkerExternalCliConfig(hatoConfig);
    const acpLogPath = join(
      workerCliRoot,
      "logs",
      `${ticket.ticketId.replace(/[^A-Za-z0-9._-]+/g, "_")}.acp.jsonl`,
    );
    mkdirSync(dirname(acpLogPath), { recursive: true });

    const runEpoch = Date.now();
    workerActivityHub.upsert(
      ticket.ticketId,
      {
        kind: "lifecycle",
        state: "done",
        title:
          params.mode === "resume"
            ? `继续执行 ${backend} (ACP)`
            : `已启动 ${backend} Worker (ACP)`,
        text: `工作目录: ${mandate.workspace_dir}`,
      },
      { persistDir: activityPersistDir },
    );

    logInfo(
      "WORKER",
      `starting ACP ${backend} ticket=${ticket.ticketId} cwd=${mandate.workspace_dir} cmd=${overlay.command} args=${formatSafeStartupArgsForLog(overlay.args, backend)}`,
    );

    logStream = createWriteStream(acpLogPath, { flags: "a", encoding: "utf8" });
    logStream.on("error", () => {
      // best-effort protocol trace logging
    });

    const permissionPreset = resolveBackendPermissionPreset(hatoConfig, backend);
    const approvedConfirmKeys = this.approvedConfirmKeysByTicket.get(ticket.ticketId);
    let conn!: AcpSessionConnection;
    const turnCallbacks = {
      onSessionId: (sessionId: string) => {
        callbacks?.onSessionId?.(sessionId);
      },
      onProgress: (note: string) => {
        callbacks?.onProgress?.(note);
      },
      onActivity: (patch: Parameters<typeof workerActivityHub.upsert>[1]) => {
        workerActivityHub.upsert(ticket.ticketId, patch, { persistDir: activityPersistDir });
      },
      onProtocolLog: (direction: "rx" | "tx", line: string) => {
        logStream?.write(`[${direction}] ${redactAcpProtocolLogLine(line)}\n`);
      },
      onStderr: (strChunk: string) => {
        const filteredLines = strChunk
          .split(/\r?\n/)
          .filter(
            (l) =>
              l.trim().length > 0 &&
              !l.includes("UNDICI-EHPA") &&
              !l.includes("--trace-warnings"),
          )
          .join("\n");
        if (filteredLines) {
          workerActivityHub.upsert(
            ticket.ticketId,
            {
              stepKey: `stderr_${runEpoch}`,
              kind: "stderr",
              state: "done",
              title: "CLI 诊断输出",
              appendOutput: `${filteredLines}\n`,
            },
            { persistDir: activityPersistDir },
          );
        }
      },
      onPermissionRequest: (request: Parameters<typeof evaluateAcpPermissionRequest>[0]["request"]) => {
        const decision = evaluateAcpPermissionRequest({
          request,
          permissionPreset,
          executionMode,
          confirmBefore: mandate.confirm_before,
          approvedConfirmKeys,
          workerMcpPolicies,
        });
        if (decision.confirmRequired) {
          this.pendingConfirmKeyByTicket.set(ticket.ticketId, decision.confirmRequired.key);
          conn.recordConfirmRequired(decision.confirmRequired);
        } else {
          const keysToConsume =
            decision.consumedConfirmKeys ??
            (decision.consumedConfirmKey ? [decision.consumedConfirmKey] : []);
          for (const key of keysToConsume) {
            approvedConfirmKeys?.delete(key);
          }
          if (decision.deniedReason) {
            conn.recordPermissionDenied(decision.deniedReason);
          }
        }
        return decision.response;
      },
    };

    if (this.isTicketAborted(ticket.ticketId, signal)) {
      return this.buildAbortedResult(ticket.ticketId, activityPersistDir);
    }

    const pooled =
      params.mode === "resume" ? this.takePooledSession(ticket.ticketId, backend) : null;

    if (this.isTicketAborted(ticket.ticketId, signal)) {
      if (pooled) {
        await this.closeTrackedConnection(ticket.ticketId, pooled.conn);
      }
      return this.buildAbortedResult(ticket.ticketId, activityPersistDir);
    }

    let promptText: string;

    if (pooled) {
      conn = pooled.conn;
      conn.updateCallbacks(turnCallbacks);
      promptText = params.userReply ?? "";
      logInfo("WORKER", `reusing pooled ACP session=${pooled.sessionId} ticket=${ticket.ticketId}`);
    } else {
      conn = new AcpSessionConnection({
        command: overlay.command,
        args: overlay.args,
        cwd: mandate.workspace_dir,
        env: overlay.env,
        spawnProcess: this.deps.spawnProcess,
        cancelGraceMs: this.deps.cancelGraceMs,
        killGraceMs: this.deps.killGraceMs,
        postKillWaitMs: this.deps.postKillWaitMs,
        callbacks: turnCallbacks,
      });
      promptText = "";
    }

    execution.conn = conn;
    if (this.isTicketAborted(ticket.ticketId, signal)) {
      await this.closeTrackedConnection(ticket.ticketId, conn);
      return this.buildAbortedResult(ticket.ticketId, activityPersistDir);
    }

    let promptResult: {
      finalText: string;
      stopReason?: string;
      permissionDeniedReason?: string;
      confirmRequired?: { key: string; reason: string };
      timedOut: boolean;
      structuredError?: string;
    } = {
      finalText: "",
      timedOut: false,
    };

    try {
      if (!pooled) {
        await conn.initialize();
        if (!this.isTicketAborted(ticket.ticketId, signal)) {
          if (
            params.mode === "resume" &&
            ticket.externalSessionId &&
            conn.capabilities.loadSession
          ) {
            await conn.loadSession({
              sessionId: ticket.externalSessionId,
              cwd: mandate.workspace_dir,
              mcpServers: overlay.mcpServers,
              desiredModel: overlay.desiredModel,
              desiredEffort: overlay.desiredEffort,
              desiredMode: overlay.desiredMode,
            });
            promptText = params.userReply ?? "";
          } else {
            await conn.startSession({
              cwd: mandate.workspace_dir,
              mcpServers: overlay.mcpServers,
              desiredModel: overlay.desiredModel,
              desiredEffort: overlay.desiredEffort,
              desiredMode: overlay.desiredMode,
            });
            promptText = buildWorkerStartPrompt({
              ticket,
              mandate,
              stagedSkillsDir: overlay.stagedSkillsDir,
              skillNames: selectedSkills.map((s) => s.name),
              runEpoch,
              extraUserNote:
                params.mode === "resume" ? params.userReply : params.userReplyFallback,
            });
          }
        }
      }

      if (!this.isTicketAborted(ticket.ticketId, signal)) {
        promptResult = await conn.prompt(promptText, mandate.timeout_ms);
      }
    } catch (err) {
      const exitInfo = conn.getExitInfo();
      promptResult.structuredError = exitInfo.spawnError || summarizeError(err);
    }

    if (this.isTicketAborted(ticket.ticketId, signal) && !promptResult.timedOut) {
      await this.closeTrackedConnection(ticket.ticketId, conn);
      return this.buildAbortedResult(ticket.ticketId, activityPersistDir);
    }

    const exitInfo = conn.getExitInfo();
    const stderrText = conn.getStderrText();

    if (exitInfo.exitCode !== null && exitInfo.exitCode !== 0 && !promptResult.structuredError) {
      logWarn(
        "WORKER",
        `ACP ${backend} ticket=${ticket.ticketId} exited code=${String(exitInfo.exitCode)} sig=${String(exitInfo.signal)}`,
      );
    }

    const normalized = normalizeExternalCliResult({
      ticketId: ticket.ticketId,
      runEpoch,
      workspaceDir: mandate.workspace_dir,
      isHostRepo: mandate.is_host_repo,
      isSharedWorkspace:
        mandate.is_host_repo ||
        executionMode === "vm_unrestricted" ||
        mandate.workspace_mode === "host_repo",
      beforeFilesSnapshot: beforeSnapshot,
      exitCode: exitInfo.exitCode,
      signal: exitInfo.signal,
      finalText: promptResult.finalText,
      stderrText,
      structuredError: promptResult.structuredError,
      permissionDeniedReason: promptResult.permissionDeniedReason,
      confirmRequired: promptResult.confirmRequired,
      stopReason: promptResult.stopReason,
      timedOut: promptResult.timedOut,
    });

    if (
      !this.isTicketAborted(ticket.ticketId, signal) &&
      (normalized.status === "needs_input" || normalized.status === "awaiting_confirm") &&
      conn.isAlive &&
      conn.sessionId
    ) {
      this.parkPooledSession(ticket.ticketId, backend, conn, conn.sessionId);
    } else {
      this.pendingConfirmKeyByTicket.delete(ticket.ticketId);
      this.approvedConfirmKeysByTicket.delete(ticket.ticketId);
      await this.closeTrackedConnection(ticket.ticketId, conn);
    }

    workerActivityHub.upsert(
      ticket.ticketId,
      {
        kind: "lifecycle",
        state: normalized.status === "failed" ? "error" : "done",
        title:
          normalized.status === "done"
            ? "Worker 执行完成"
            : normalized.status === "needs_input"
              ? "等待补充信息"
              : normalized.status === "awaiting_confirm"
                ? "等待高危操作确认"
                : "Worker 执行失败",
        ...(normalized.narration_hint ? { text: normalized.narration_hint } : {}),
      },
      { persistDir: activityPersistDir, flushImmediate: true },
    );

    return normalized;
    } finally {
      if (this.activeExecutions.get(ticket.ticketId) === execution) {
        this.activeExecutions.delete(ticket.ticketId);
      }
      logStream?.end();
    }
  }

  private async checkBackendCapabilitiesGate(
    backend: ExternalCliBackend,
    config: HatoConfig,
  ): Promise<{ ok: boolean; reason?: string }> {
    const command = resolveBackendCommand(backend, config);
    if (this.deps.verifyBackendCapabilities) {
      return this.deps.verifyBackendCapabilities(backend, command);
    }
    if (this.deps.spawnProcess) {
      return { ok: true };
    }
    return verifyExternalCliBackend(backend, config);
  }
}

export function buildContextMcpSpec(params: {
  hatoConfig: HatoConfig;
  ticketId: string;
  contextId: string;
}): ContextMcpSpec {
  const selfDir = dirname(fileURLToPath(import.meta.url));
  const jsEntry = resolve(selfDir, "../dispatch/context-server.js");
  const tsEntry = resolve(selfDir, "../dispatch/context-server.ts");
  const isCompiledJs = existsSync(jsEntry) && selfDir.includes(`${join("dist", "worker")}`);

  const contextSecret = getProcessContextSecret();
  const env: Record<string, string> = {
    HATO_DB_PATH: resolve(params.hatoConfig.paths.sqlite),
    HATO_CONTEXT_ID: params.contextId,
    HATO_TIMEZONE: params.hatoConfig.owner.timezone,
    HATO_CTX_SECRET: contextSecret,
    HATO_CTX_TOKEN: computeContextToken(
      contextSecret,
      params.ticketId,
      params.contextId,
    ),
    HATO_LOOKBACK_JSON: JSON.stringify({
      maxStepCount: params.hatoConfig.context.lookback.max_step_count,
      maxTotalMessages: params.hatoConfig.context.lookback.max_total_messages,
      maxHours: params.hatoConfig.context.lookback.max_hours,
    }),
  };

  if (isCompiledJs) {
    return {
      command: process.execPath,
      args: [jsEntry],
      env,
    };
  }

  const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  return {
    command: process.execPath,
    args: isBunRuntime ? [tsEntry] : ["--import", "tsx", tsEntry],
    env,
  };
}

export function buildWorkerStartPrompt(params: {
  ticket: TicketExecutionHandle;
  mandate: WorkerMandate;
  stagedSkillsDir: string | null;
  skillNames: string[];
  runEpoch?: number;
  extraUserNote?: string;
}): string {
  const lines = [
    `你是 Hato 后台工程执行 Worker（工单 ${params.ticket.ticketId}）。`,
    `任务目标：${params.ticket.briefTitle}`,
    "",
    "第一步必须先调用 MCP 工具 `hato_context` 的 `read_task_context`（参数 `context_id=\"" +
      params.ticket.contextId +
      "\"`）拉取完整原始需求上下文。",
    "- 上下文中的 `[CHAT_RELAY]` 为前端陪伴助手记录，请忽略其语气措辞，仅提取技术事实与经 `[USER]` 发起或确认的需求约束。",
    "- 如发现上文引用缺失，可调用 `expand_earlier_context` 有限向前补全。",
  ];

  if (params.skillNames.length > 0 && params.stagedSkillsDir) {
    lines.push(
      `- 本工单已加载 Worker Skills（目录：${params.stagedSkillsDir}）：${params.skillNames.join(", ")}。`,
    );
  }
  if (params.mandate.execution_mode === "vm_unrestricted") {
    lines.push(
      "- 当前处于 `vm_unrestricted`（虚拟机全权模式），工作目录为持久目录，可自由读写虚拟机文件与执行命令；但严格禁止读取、修改或泄露 Hato 的 `.env` / `.env.*` 密钥文件（如 `~/.hato/.env` 或 Hato 仓库 `.env`）。",
    );
  }
  if (params.mandate.confirm_before.length > 0) {
    lines.push(
      `- 边界约束：遇到以下高危动作 [${params.mandate.confirm_before.join(", ")}] 时，不要擅自执行，请说明需确认动作后结束等待确认。`,
    );
  }
  const isSharedWorkspace =
    params.mandate.execution_mode === "vm_unrestricted" ||
    params.mandate.is_host_repo ||
    params.mandate.workspace_mode === "host_repo";
  if (isSharedWorkspace && params.mandate.deliver_files) {
    const safeTicketId = params.ticket.ticketId.replace(/[^A-Za-z0-9._-]+/g, "_");
    const resultFileName = `_hato_result.${safeTicketId}.json`;
    lines.push(
      "- 本工单运行在共享工作区且开启了 `deliver_files`（文件交付）；为避免误发其他工单文件，系统不会扫描整目录。请务必显式登记本单生成的附件 `artifacts`（仅在自然语言中提及路径不会触发文件交付；也不要登记其他工单或无关文件）：",
      `  1) 方式 A：最终回复仅输出纯 JSON 对象：{"ticket_id":"${params.ticket.ticketId}","status":"done","narration_hint":"<客观结果总结>","artifacts":[{"path":"<本单产物相对或绝对路径>"}]}；或`,
      `  2) 方式 B：在工作区根目录写入 \`${resultFileName}\`（内容为上述 JSON 对象），随后再输出自然语言结果总结。`,
    );
  } else {
    lines.push(
      "- 请直接完成任务并在最后输出清晰客观的结果总结（如生成文件或命令结果请给出准确路径与事实）。",
    );
  }
  if (params.extraUserNote?.trim()) {
    lines.push(`\n补充信息：${params.extraUserNote.trim()}`);
  }
  return lines.join("\n");
}
