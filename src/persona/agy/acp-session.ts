import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type ClientConnection,
  type McpServer,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { resolveSystemHomeDir } from "../../config/paths.js";
import { logWarn, summarizeError } from "../../utils/logger.js";

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

function mergeNoProxy(existing: string | undefined): string {
  const entries = (existing ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const seen = new Set(entries.map((e) => e.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      entries.push(host);
      seen.add(host);
    }
  }
  return entries.join(",");
}

export function buildCleanAgyEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  proxyEnv?: Readonly<Record<string, string>>,
  customEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  if (proxyEnv) {
    for (const [key, val] of Object.entries(proxyEnv)) {
      if (typeof val === "string" && val.length > 0) {
        env[key] = val;
      }
    }
  }
  if (customEnv) {
    for (const [key, val] of Object.entries(customEnv)) {
      if (typeof val === "string" && val.length > 0) {
        env[key] = val;
      } else if (val === "") {
        delete env[key];
      }
    }
  }
  if (!env.HOME?.trim()) {
    const fallbackHome = resolveSystemHomeDir();
    if (fallbackHome) {
      env.HOME = fallbackHome;
    }
  }
  if (PROXY_ENV_KEYS.some((key) => typeof env[key] === "string" && env[key].length > 0)) {
    env.NO_PROXY = mergeNoProxy(env.NO_PROXY ?? env.no_proxy);
    env.no_proxy = mergeNoProxy(env.no_proxy ?? env.NO_PROXY);
  }
  return env;
}

/**
 * Checks whether an ACP permission request targets Hato's `hato_tools` MCP server.
 * Note: `agy` formats MCP tool titles as `Run mcp_hato_tools_<toolName>`, so we match
 * the `mcp_hato_tools_` prefix directly without `\b` word-boundary traps.
 */
export function isHatoToolsPermissionRequest(toolCall: Record<string, unknown>): boolean {
  const title = typeof toolCall.title === "string" ? toolCall.title.toLowerCase() : "";
  const name = typeof toolCall.name === "string" ? toolCall.name.toLowerCase() : "";
  const toolName = typeof toolCall.toolName === "string" ? toolCall.toolName.toLowerCase() : "";
  return (
    title.includes("mcp_hato_tools_") ||
    title.startsWith("hato_tools") ||
    name.startsWith("mcp_hato_tools_") ||
    toolName.startsWith("mcp_hato_tools_")
  );
}

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface AcpUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  costTotal: number;
}

export interface AcpPromptOutcome {
  seq: number;
  stopReason?: string;
  rawText: string;
  usage: AcpUsageSnapshot;
  supersededBySteer: boolean;
  timedOut: boolean;
  error?: string;
}

export interface PersonaAcpSessionOptions {
  command: string;
  appDataDir: string;
  acpArgs: string[];
  workspaceDir: string;
  model: string;
  effort?: string;
  allowBuiltinTools: boolean;
  initialSessionId?: string | null;
  onSessionId?: (sessionId: string) => void;
  spawnProcess?: typeof spawn;
  extraArgs?: string[];
  getProxyEnv?: () => Record<string, string>;
  customEnv?: Record<string, string>;
}

function emptyUsage(): AcpUsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    costTotal: 0,
  };
}

function parseAcpUsage(res: unknown): AcpUsageSnapshot {
  if (!res || typeof res !== "object") return emptyUsage();
  const usage = (res as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return emptyUsage();
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const costObj = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : undefined;
  return {
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    cachedReadTokens: num(u.cachedReadTokens),
    cachedWriteTokens: num(u.cachedWriteTokens),
    thoughtTokens: num(u.thoughtTokens),
    totalTokens: num(u.totalTokens),
    costTotal: num(costObj?.total),
  };
}

/**
 * Manages a resident `agy acp` subprocess for Persona turns, supporting:
 * - isolated `--app-data-dir` and `--include-default-customizations=false`
 * - `session/load` / `session/new` persistence
 * - native steer (`activePromptSeq` tracking) and turn-scoped `session/cancel`
 * - permission policy allowing `hato_tools` while denying built-in tools by default
 */
export class PersonaAcpSession {
  private child: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private initialized = false;
  private activeSessionId: string | null = null;
  private persistedSessionId: string | null;
  private activePromptSeq = 0;
  private inFlightCount = 0;
  private lastActivityAt = 0;
  private textDeltasBySeq = new Map<number, string[]>();
  private model: string;
  private effort?: string;
  private allowBuiltinTools: boolean;
  private customEnv: Record<string, string>;

  constructor(private readonly options: PersonaAcpSessionOptions) {
    this.persistedSessionId = options.initialSessionId ?? null;
    this.model = options.model;
    this.effort = options.effort;
    this.allowBuiltinTools = options.allowBuiltinTools;
    this.customEnv = { ...(options.customEnv ?? {}) };
  }

  updateRuntimeOptions(next: {
    model?: string;
    effort?: string;
    allowBuiltinTools?: boolean;
    customEnv?: Record<string, string>;
  }): void {
    if (next.model !== undefined) this.model = next.model;
    if ("effort" in next) this.effort = next.effort;
    if (next.allowBuiltinTools !== undefined) this.allowBuiltinTools = next.allowBuiltinTools;
    if (next.customEnv !== undefined) this.customEnv = { ...next.customEnv };
  }

  get isAlive(): boolean {
    return (
      this.child !== null &&
      this.connection !== null &&
      this.child.exitCode === null &&
      !this.child.killed
    );
  }

  get sessionId(): string | null {
    return this.activeSessionId;
  }

  get hasInFlightPrompt(): boolean {
    return this.inFlightCount > 0;
  }

  get currentPromptSeq(): number {
    return this.activePromptSeq;
  }

  private spawnAndConnect(): void {
    const args = this.options.extraArgs
      ? [...this.options.extraArgs]
      : [
          "acp",
          "--app-data-dir",
          this.options.appDataDir,
          "--include-default-customizations=false",
          ...this.options.acpArgs,
        ];
    const spawner = this.options.spawnProcess ?? spawn;
    const child = spawner(this.options.command, args, {
      cwd: this.options.workspaceDir,
      env: buildCleanAgyEnv(process.env, this.options.getProxyEnv?.(), this.customEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.connection = null;
        this.initialized = false;
        this.activeSessionId = null;
      }
    });

    child.stderr?.on("data", () => {
      // drain stderr to prevent pipe backpressure
    });

    const writable = Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
    const stream = ndJsonStream(writable, readable);

    const app = client({ name: "hato-persona" })
      .onNotification(CLIENT_METHODS.session_update, (ctx) => {
        this.lastActivityAt = Date.now();
        const update = ctx.params.update as unknown as Record<string, unknown>;
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          update.content &&
          typeof update.content === "object"
        ) {
          const content = update.content as { type?: string; text?: string };
          if (content.type === "text" && typeof content.text === "string") {
            const buf = this.textDeltasBySeq.get(this.activePromptSeq);
            if (buf) buf.push(content.text);
          }
        }
      })
      .onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
        this.lastActivityAt = Date.now();
        const tc = ctx.params.toolCall as unknown as Record<string, unknown>;
        const allowed = this.allowBuiltinTools || isHatoToolsPermissionRequest(tc);
        if (allowed) {
          const allowOpt =
            ctx.params.options.find((o) => o.kind === "allow_once") ??
            ctx.params.options.find((o) => o.kind === "allow_always");
          if (allowOpt) {
            return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
          }
        }
        const rejectOpt = ctx.params.options.find((o) => o.kind === "reject_once");
        if (rejectOpt) {
          return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
      });

    const conn = app.connect(stream);
    conn.closed.catch(() => undefined);

    this.child = child;
    this.connection = conn;
    this.initialized = false;
    this.activeSessionId = null;
  }

  private async applySessionPreferences(
    sessionId: string,
    configOptions: SessionConfigOption[] | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.connection) return;
    const opts = configOptions ?? [];
    if (this.model) {
      const modelOpt = opts.find(
        (o) => o.category === "model" || o.id.toLowerCase().includes("model"),
      );
      if (modelOpt && modelOpt.type === "select") {
        try {
          await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId,
            configId: modelOpt.id,
            value: this.model,
          }, { cancellationSignal: signal, stopWaitingOnCancel: true });
        } catch (err) {
          signal?.throwIfAborted();
          logWarn("PERSONA", `ACP set model failed: ${summarizeError(err)}`);
        }
      }
    }
    if (this.effort) {
      const effortOpt = opts.find(
        (o) =>
          o.category === "thought_level" ||
          o.id.toLowerCase().includes("effort") ||
          o.id.toLowerCase().includes("thought"),
      );
      if (effortOpt && effortOpt.type === "select") {
        try {
          await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId,
            configId: effortOpt.id,
            value: this.effort,
          }, { cancellationSignal: signal, stopWaitingOnCancel: true });
        } catch (err) {
          signal?.throwIfAborted();
          logWarn("PERSONA", `ACP set effort failed: ${summarizeError(err)}`);
        }
      }
    }
  }

  async ensureSession(mcpServers: McpServer[], signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const cancel = { cancellationSignal: signal, stopWaitingOnCancel: true };
    if (!this.isAlive) {
      this.spawnAndConnect();
    }
    const conn = this.connection!;

    if (!this.initialized) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      timer.unref();
      try {
        await conn.agent.request(
          AGENT_METHODS.initialize,
          {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "hato-persona", version: "0.1.10" },
            clientCapabilities: {},
          },
          {
            cancellationSignal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
            stopWaitingOnCancel: true,
          },
        );
        this.initialized = true;
      } finally {
        clearTimeout(timer);
      }
    }

    if (this.activeSessionId) {
      return this.activeSessionId;
    }

    if (this.persistedSessionId) {
      try {
        const loaded = await conn.agent.request(AGENT_METHODS.session_load, {
          sessionId: this.persistedSessionId,
          cwd: this.options.workspaceDir,
          mcpServers,
        }, cancel);
        const sessionId = this.persistedSessionId;
        await this.applySessionPreferences(
          sessionId,
          loaded.configOptions ?? undefined,
          signal,
        );
        signal?.throwIfAborted();
        this.activeSessionId = sessionId;
        this.options.onSessionId?.(this.activeSessionId);
        return this.activeSessionId;
      } catch (err) {
        signal?.throwIfAborted();
        logWarn(
          "PERSONA",
          `ACP session/load failed for ${this.persistedSessionId}, creating new session: ${summarizeError(err)}`,
        );
        this.persistedSessionId = null;
      }
    }

    const created = await conn.agent.request(AGENT_METHODS.session_new, {
      cwd: this.options.workspaceDir,
      mcpServers,
    }, cancel);
    this.persistedSessionId = created.sessionId;
    await this.applySessionPreferences(
      created.sessionId,
      created.configOptions ?? undefined,
      signal,
    );
    signal?.throwIfAborted();
    this.activeSessionId = created.sessionId;
    this.options.onSessionId?.(this.activeSessionId);
    return this.activeSessionId;
  }

  async sendPrompt(
    blocks: AcpPromptBlock[],
    opts: { silentTimeoutMs: number },
  ): Promise<AcpPromptOutcome> {
    if (!this.connection || !this.activeSessionId) {
      throw new Error("ACP session not initialized before sendPrompt");
    }

    const seq = ++this.activePromptSeq;
    this.inFlightCount += 1;
    this.lastActivityAt = Date.now();
    this.textDeltasBySeq.set(seq, []);

    const controller = new AbortController();
    let timedOut = false;
    const pollInterval = setInterval(() => {
      if (Date.now() - this.lastActivityAt >= opts.silentTimeoutMs) {
        timedOut = true;
        void this.cancelActiveTurn(seq);
        controller.abort();
      }
    }, Math.min(5_000, Math.max(500, Math.floor(opts.silentTimeoutMs / 4))));
    pollInterval.unref();

    try {
      const res = (await this.connection.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: this.activeSessionId,
          prompt: blocks as unknown as Parameters<ClientConnection["agent"]["request"]>[1] extends never
            ? never
            : any,
        },
        { cancellationSignal: controller.signal, stopWaitingOnCancel: true },
      )) as { stopReason?: string; usage?: unknown };
      const rawText = (this.textDeltasBySeq.get(seq) ?? []).join("");
      return {
        seq,
        stopReason: res.stopReason,
        rawText,
        usage: parseAcpUsage(res),
        supersededBySteer: seq !== this.activePromptSeq,
        timedOut,
      };
    } catch (err) {
      const rawText = (this.textDeltasBySeq.get(seq) ?? []).join("");
      return {
        seq,
        rawText,
        usage: emptyUsage(),
        supersededBySteer: seq !== this.activePromptSeq,
        timedOut,
        error: timedOut ? "ACP silent timeout" : summarizeError(err),
      };
    } finally {
      clearInterval(pollInterval);
      this.textDeltasBySeq.delete(seq);
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  /**
   * Cancels only an in-flight turn without killing the resident `agy acp` process.
   * Guards against late cancels poisoning a subsequent turn.
   */
  async cancelActiveTurn(expectedSeq?: number): Promise<boolean> {
    if (this.inFlightCount <= 0 || !this.connection || !this.activeSessionId) {
      return false;
    }
    if (expectedSeq !== undefined && expectedSeq !== this.activePromptSeq) {
      return false;
    }
    try {
      await this.connection.agent.notify(AGENT_METHODS.session_cancel, {
        sessionId: this.activeSessionId,
      });
      return true;
    } catch {
      return false;
    }
  }

  resetSession(): void {
    this.activeSessionId = null;
    this.persistedSessionId = null;
  }

  async close(): Promise<void> {
    const child = this.child;
    const conn = this.connection;
    this.child = null;
    this.connection = null;
    this.initialized = false;
    this.activeSessionId = null;

    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 2000);
        t.unref();
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}
