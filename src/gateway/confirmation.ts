import { randomBytes } from "node:crypto";
import type { EventBus } from "../bus/actor-bus.js";
import type { HatoRepository } from "../db/repo.js";
import { summarizeError } from "../utils/logger.js";
import type { ChannelName } from "./types.js";

export type ConfirmationHandler<TPayload = unknown> = (
  canonicalUserId: string,
  payload: TPayload,
  context?: { signal: AbortSignal; ticketId?: string },
) => Promise<{ ok: boolean; message: string }>;

export interface RegisterHandlerOptions {
  /** Whether the handler supports cooperative cancellation via `AbortSignal`. Default `false`. */
  cancellable?: boolean;
}

export interface GenericConfirmAbortResult {
  handled: boolean;
  cancelled: boolean;
  reason?: "non_cancellable" | "already_finished";
  message: string;
}

export interface ConfirmActionOptions {
  confirmToken?: string;
  requireConfirmToken?: boolean;
}

export type ConfirmActionOutcome =
  | "approved"
  | "cancelled"
  | "expired"
  | "already_finished"
  | "not_found"
  | "failed";

export interface ConfirmActionDetailedResult {
  outcome: ConfirmActionOutcome;
  message: string;
}

export interface PendingConfirmView {
  confirmToken?: string;
  confirmPrompt?: string;
}

export interface TicketSummaryRowLike {
  id: string;
  status: string;
  backend: string;
  briefTitle: string;
  originChannel: string;
  progressNote: string | null;
  resultJson?: string | null;
  createdAt: number;
  updatedAt: number;
  revision?: number;
}

export interface TicketSummaryView {
  id: string;
  status: string;
  backend: string;
  briefTitle: string;
  originChannel: string;
  progressNote: string | null;
  workspaceDir?: string;
  confirmToken?: string;
  confirmPrompt?: string;
  createdAt: number;
  updatedAt: number;
  revision?: number;
}

export interface ConfirmationServiceDeps {
  repo: HatoRepository;
  bus: EventBus;
  /** Fallback handler for worker-originated `awaiting_confirm` tickets (e.g. `TicketCoordinator.handleConfirmAction`). */
  onFallbackConfirm?: (
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ) => Promise<string>;
  /** Detailed fallback handler returning structured outcome for worker-originated `awaiting_confirm` tickets. */
  onFallbackConfirmDetailed?: (
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ) => Promise<ConfirmActionDetailedResult>;
}

interface RegisteredHandler {
  handler: ConfirmationHandler<unknown>;
  cancellable: boolean;
}

interface ActiveExecution {
  controller: AbortController;
  cancellable: boolean;
  state: "running" | "completed" | "aborted";
  promise: Promise<void>;
}

export const EXPIRED_CONFIRM_MESSAGE = "该确认按钮已过期，请使用最新确认消息中的按钮。";

export function resolveConfirmActionOptions(
  tokenOrOptions?: string | ConfirmActionOptions,
): ConfirmActionOptions {
  if (typeof tokenOrOptions === "string") {
    return { confirmToken: tokenOrOptions };
  }
  return tokenOrOptions ?? {};
}

export function validateConfirmToken(
  resultJson: string | null | undefined,
  options: ConfirmActionOptions,
): boolean {
  const expectedToken = parseConfirmTokenFromResultJson(resultJson);
  if (options.confirmToken !== undefined) {
    return expectedToken === options.confirmToken;
  }
  if (options.requireConfirmToken && expectedToken !== undefined) {
    return false;
  }
  return true;
}

export function resolveFailedConfirmTransition(
  repo: HatoRepository,
  ticketId: string,
): ConfirmActionDetailedResult {
  const latest = repo.getTicket(ticketId);
  if (!latest) {
    return {
      outcome: "not_found",
      message: `未找到工单 ${ticketId}`,
    };
  }
  if (latest.status === "awaiting_confirm") {
    return {
      outcome: "expired",
      message: EXPIRED_CONFIRM_MESSAGE,
    };
  }
  return {
    outcome: "already_finished",
    message: `工单 ${ticketId} 当前状态为 ${latest.status}，无需确认。`,
  };
}

export function formatFailedConfirmTransition(repo: HatoRepository, ticketId: string): string {
  return resolveFailedConfirmTransition(repo, ticketId).message;
}

/**
 * Infer structured confirm outcome from legacy string-only confirmation callbacks.
 */
export function inferConfirmActionOutcome(
  message: string,
  approved: boolean,
): ConfirmActionOutcome {
  if (message === EXPIRED_CONFIRM_MESSAGE || message.includes("已过期")) {
    return "expired";
  }
  if (message.includes("未找到工单")) {
    return "not_found";
  }
  if (message.includes("无需确认") || message.includes("当前状态为")) {
    return "already_finished";
  }
  if (message.includes("缺少确认") || message.includes("执行失败")) {
    return "failed";
  }
  return approved ? "approved" : "cancelled";
}

/**
 * Generic interactive confirmation service (inline buttons / text `确认 <id>`) shared across
 * `persona` (self_config, sensitive file send) and `worker` (elevated action approval)
 * without coupling Persona operations to `TicketCoordinator`.
 */
export class ConfirmationService {
  private readonly handlers = new Map<string, RegisteredHandler>();
  private readonly activeExecutions = new Map<string, ActiveExecution>();

  constructor(private readonly deps: ConfirmationServiceDeps) {}

  registerHandler<TPayload>(
    kind: string,
    handler: ConfirmationHandler<TPayload>,
    options?: RegisterHandlerOptions,
  ): void {
    this.handlers.set(kind, {
      handler: handler as ConfirmationHandler<unknown>,
      cancellable: options?.cancellable === true,
    });
  }

  async requestConfirm<TPayload>(params: {
    canonicalUserId: string;
    channel: ChannelName;
    kind: string;
    briefTitle: string;
    progressNote: string;
    promptText: string;
    payload: TPayload;
    returnMessage?: string;
    ttlMs?: number;
    requireExplicitTokenOnText?: boolean;
  }): Promise<{ ok: boolean; ticketId: string; confirmToken: string; expiresAt?: number; message: string }> {
    const ticketId = `t_${randomBytes(4).toString("hex")}`;
    const confirmToken = randomBytes(4).toString("hex");
    const briefTitle = params.briefTitle.slice(0, 48);
    const expiresAt =
      typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) && params.ttlMs > 0
        ? Date.now() + params.ttlMs
        : undefined;

    this.deps.repo.createTicket({
      id: ticketId,
      canonicalUserId: params.canonicalUserId,
      status: "awaiting_confirm",
      backend: "builtin-pi",
      briefTitle,
      originChannel: params.channel,
      progressNote: params.progressNote,
    });

    this.deps.repo.updateTicket(ticketId, {
      resultJson: JSON.stringify({
        ticket_id: ticketId,
        status: "awaiting_confirm",
        narration_hint: params.promptText,
        verbatim_blocks: [],
        artifacts: [],
        required_secrets: [],
        caveats: [],
        confirm_action: params.promptText,
        confirm_kind: params.kind,
        confirm_payload: params.payload,
        confirm_token: confirmToken,
        ...(expiresAt !== undefined ? { confirm_expires_at: expiresAt } : {}),
        ...(params.requireExplicitTokenOnText ? { require_text_token: true } : {}),
      }),
    });

    await this.deps.bus.emit({
      type: "ticket_confirm_required",
      canonicalUserId: params.canonicalUserId,
      originChannel: params.channel,
      ticketId,
      briefTitle,
      promptText: params.promptText,
    });

    return {
      ok: true,
      ticketId,
      confirmToken,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      message:
        params.returnMessage ??
        `已发送确认请求 (${ticketId})：${briefTitle}，需主人显式确认后才会执行。`,
    };
  }

  /**
   * Parse explicit text confirmation replies (primarily for QQ where inline keyboards are unavailable):
   * e.g. `确认 t_abcd1234`, `确认 t_abcd1234 deadbeef`, `确认 deadbeef`, `取消 t_abcd1234`,
   * or bare `确认`/`取消` when exactly one ticket awaits confirm.
   */
  async tryHandleConfirmText(
    canonicalUserId: string,
    text: string,
  ): Promise<{ handled: boolean; reply?: string }> {
    const trimmed = text.trim();
    if (!trimmed) return { handled: false };
    const parts = trimmed.split(/\s+/);
    const verb = parts[0] ?? "";
    if (!/^(确认|同意|批准|取消|拒绝)$/.test(verb) || parts.length > 3) {
      return { handled: false };
    }
    const approved = ["确认", "同意", "批准"].includes(verb);
    let explicitId: string | undefined;
    let providedToken: string | undefined;

    if (parts.length === 2) {
      if (/^t_[a-zA-Z0-9_-]+$/i.test(parts[1]!)) {
        explicitId = parts[1];
      } else if (/^[a-f0-9]{6,16}$/i.test(parts[1]!)) {
        providedToken = parts[1]!.toLowerCase();
      } else {
        return { handled: false };
      }
    } else if (parts.length === 3) {
      if (/^t_[a-zA-Z0-9_-]+$/i.test(parts[1]!) && /^[a-f0-9]{6,16}$/i.test(parts[2]!)) {
        explicitId = parts[1];
        providedToken = parts[2]!.toLowerCase();
      } else {
        return { handled: false };
      }
    }

    const resolveTargetTicket = () => {
      if (explicitId) {
        const ticket = this.deps.repo.getTicket(explicitId);
        if (!ticket || ticket.canonicalUserId !== canonicalUserId) {
          return { kind: "reply" as const, reply: `未找到待确认的工单 ${explicitId}。` };
        }
        if (ticket.status !== "awaiting_confirm") {
          return {
            kind: "reply" as const,
            reply: `工单 ${explicitId} 当前状态为 ${ticket.status}，无需确认。`,
          };
        }
        return { kind: "ticket" as const, ticket };
      }
      const pending = this.deps.repo.listTicketsByStatus(
        canonicalUserId,
        "awaiting_confirm",
        2,
      );
      if (pending.length === 0) {
        return { kind: "none" as const };
      }
      if (pending.length > 1) {
        return {
          kind: "reply" as const,
          reply: `当前有多个待确认工单（${pending.map((t) => `${t.id}：${t.briefTitle}`).join("；")}），请携带工单号回复，例如：确认 ${pending[0]!.id}`,
        };
      }
      return { kind: "ticket" as const, ticket: pending[0]! };
    };

    const resolved = resolveTargetTicket();
    if (resolved.kind === "none") return { handled: false };
    if (resolved.kind === "reply") return { handled: true, reply: resolved.reply };

    const ticket = resolved.ticket;
    const meta = parseConfirmMetaFromResultJson(ticket.resultJson);
    if (approved && meta.requireTextToken && !providedToken) {
      return {
        handled: true,
        reply: `该操作属于高敏变更，需要一次性确认码；请回复：确认 ${ticket.id} <确认码>`,
      };
    }

    const confirmOpts: ConfirmActionOptions | undefined = providedToken
      ? { confirmToken: providedToken, requireConfirmToken: true }
      : undefined;
    const reply = await this.handleConfirmAction(ticket.id, approved, confirmOpts);
    return { handled: true, reply };
  }

  async abortTicket(ticketId: string): Promise<GenericConfirmAbortResult> {
    const active = this.activeExecutions.get(ticketId);
    if (active) {
      if (!active.cancellable) {
        return {
          handled: true,
          cancelled: false,
          reason: "non_cancellable",
          message: `工单 ${ticketId} 已进入不可取消的确认执行阶段，请等待其完成。`,
        };
      }
      active.controller.abort();
      await active.promise;
      if ((active.state as string) === "aborted") {
        return {
          handled: true,
          cancelled: true,
          message: `已中止工单 ${ticketId}`,
        };
      }
      const latest = this.deps.repo.getTicket(ticketId);
      return {
        handled: true,
        cancelled: false,
        reason: "already_finished",
        message: latest ? `工单 ${ticketId} 已结束（${latest.status}）。` : `未找到工单 ${ticketId}`,
      };
    }

    const row = this.deps.repo.getTicket(ticketId);
    if (row && row.status === "awaiting_confirm" && parseGenericConfirmPayload(row.resultJson)) {
      const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        expectedResultJson: row.resultJson ?? null,
        patch: { progressNote: "已手动中止任务" },
      });
      if (cancelled) {
        return {
          handled: true,
          cancelled: true,
          message: `已中止工单 ${ticketId}`,
        };
      }
    }

    return { handled: false, cancelled: false, message: "" };
  }

  async handleConfirmActionDetailed(
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ): Promise<ConfirmActionDetailedResult> {
    const options = resolveConfirmActionOptions(tokenOrOptions);
    const ticket = this.deps.repo.getTicket(ticketId);
    if (!ticket) {
      return {
        outcome: "not_found",
        message: `未找到工单 ${ticketId}`,
      };
    }
    if (ticket.status !== "awaiting_confirm") {
      return {
        outcome: "already_finished",
        message: `工单 ${ticketId} 当前状态为 ${ticket.status}，无需确认。`,
      };
    }

    const parsed = parseGenericConfirmPayload(ticket.resultJson);
    if (!parsed) {
      if (this.deps.onFallbackConfirmDetailed) {
        return this.deps.onFallbackConfirmDetailed(ticketId, approved, options);
      }
      if (this.deps.onFallbackConfirm) {
        const message = await this.deps.onFallbackConfirm(ticketId, approved, options);
        return {
          outcome: inferConfirmActionOutcome(message, approved),
          message,
        };
      }
      const confirmMeta = parseConfirmMetaFromResultJson(ticket.resultJson);
    if (confirmMeta.expiresAt !== undefined && Date.now() > confirmMeta.expiresAt) {
      this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        expectedResultJson: ticket.resultJson ?? null,
        patch: { progressNote: "确认令牌已过期" },
      });
      return {
        outcome: "expired",
        message: "该确认请求已超过有效期，已自动失效，请重新发起。",
      };
    }

    if (!validateConfirmToken(ticket.resultJson, options)) {
        return {
          outcome: "expired",
          message: EXPIRED_CONFIRM_MESSAGE,
        };
      }
      if (!approved) {
        const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
          fromStatuses: ["awaiting_confirm"],
          toStatus: "cancelled",
          expectedResultJson: ticket.resultJson ?? null,
          patch: { progressNote: "用户已取消执行" },
        });
        if (!cancelled) {
          return resolveFailedConfirmTransition(this.deps.repo, ticketId);
        }
        return {
          outcome: "cancelled",
          message: `已取消工单 ${ticketId}`,
        };
      }
      return {
        outcome: "failed",
        message: `工单 ${ticketId} 缺少确认处理器。`,
      };
    }

    const confirmMeta = parseConfirmMetaFromResultJson(ticket.resultJson);
    if (confirmMeta.expiresAt !== undefined && Date.now() > confirmMeta.expiresAt) {
      this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        expectedResultJson: ticket.resultJson ?? null,
        patch: { progressNote: "确认令牌已过期" },
      });
      return {
        outcome: "expired",
        message: "该确认请求已超过有效期，已自动失效，请重新发起。",
      };
    }

    if (!validateConfirmToken(ticket.resultJson, options)) {
      return {
        outcome: "expired",
        message: EXPIRED_CONFIRM_MESSAGE,
      };
    }

    if (!approved) {
      const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        expectedResultJson: ticket.resultJson ?? null,
        patch: { progressNote: "用户已取消执行" },
      });
      if (!cancelled) {
        return resolveFailedConfirmTransition(this.deps.repo, ticketId);
      }
      return {
        outcome: "cancelled",
        message: `已取消工单 ${ticketId}`,
      };
    }

    const registered = this.handlers.get(parsed.kind);
    if (!registered) {
      const failed = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "failed",
        expectedResultJson: ticket.resultJson ?? null,
        patch: { progressNote: `缺少确认执行器 (${parsed.kind})` },
      });
      if (!failed) {
        return resolveFailedConfirmTransition(this.deps.repo, ticketId);
      }
      return {
        outcome: "failed",
        message: `工单 ${ticketId} 执行失败：未接入 ${parsed.kind} 执行器。`,
      };
    }

    const claimed = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["awaiting_confirm"],
      toStatus: "running",
      expectedResultJson: ticket.resultJson ?? null,
      patch: { progressNote: "主人已确认，正在执行" },
    });
    if (!claimed) {
      return resolveFailedConfirmTransition(this.deps.repo, ticketId);
    }

    const controller = new AbortController();
    let resolveExecution!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveExecution = resolve;
    });
    const execution: ActiveExecution = {
      controller,
      cancellable: registered.cancellable,
      state: "running",
      promise,
    };
    this.activeExecutions.set(ticketId, execution);

    try {
      const res = await registered.handler(claimed.canonicalUserId, parsed.payload, {
        signal: controller.signal,
        ticketId,
      });
      if (registered.cancellable && controller.signal.aborted && !res.ok) {
        execution.state = "aborted";
        this.deps.repo.transitionTicketStatus(ticketId, {
          fromStatuses: ["running"],
          toStatus: "cancelled",
          patch: { progressNote: "用户已中止执行" },
        });
        return {
          outcome: "cancelled",
          message: `已取消工单 ${ticketId}`,
        };
      }
      execution.state = "completed";
      this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["running"],
        toStatus: res.ok ? "done" : "failed",
        patch: { progressNote: res.message.slice(0, 120) },
      });
      return res.ok
        ? {
            outcome: "approved",
            message: `已确认并执行：${res.message}`,
          }
        : {
            outcome: "failed",
            message: `执行失败：${res.message}`,
          };
    } catch (err) {
      if (registered.cancellable && controller.signal.aborted) {
        execution.state = "aborted";
        this.deps.repo.transitionTicketStatus(ticketId, {
          fromStatuses: ["running"],
          toStatus: "cancelled",
          patch: { progressNote: "用户已中止执行" },
        });
        return {
          outcome: "cancelled",
          message: `已取消工单 ${ticketId}`,
        };
      }
      execution.state = "completed";
      const msg = summarizeError(err);
      this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["running"],
        toStatus: "failed",
        patch: { progressNote: msg.slice(0, 120) },
      });
      return {
        outcome: "failed",
        message: `执行失败：${msg}`,
      };
    } finally {
      this.activeExecutions.delete(ticketId);
      resolveExecution();
    }
  }

  async handleConfirmAction(
    ticketId: string,
    approved: boolean,
    tokenOrOptions?: string | ConfirmActionOptions,
  ): Promise<string> {
    return (await this.handleConfirmActionDetailed(ticketId, approved, tokenOrOptions)).message;
  }
}

export function parsePendingConfirmView(
  status: string,
  resultJson: string | null | undefined,
): PendingConfirmView {
  if (status !== "awaiting_confirm" || !resultJson) {
    return {};
  }
  try {
    const parsed = JSON.parse(resultJson) as Record<string, unknown>;
    const confirmToken =
      typeof parsed.confirm_token === "string" && parsed.confirm_token.length > 0
        ? parsed.confirm_token
        : undefined;
    const rawPrompt =
      typeof parsed.confirm_action === "string" && parsed.confirm_action.trim()
        ? parsed.confirm_action.trim()
        : typeof parsed.narration_hint === "string" && parsed.narration_hint.trim()
          ? parsed.narration_hint.trim()
          : undefined;
    return {
      ...(confirmToken ? { confirmToken } : {}),
      ...(rawPrompt ? { confirmPrompt: rawPrompt } : {}),
    };
  } catch {
    return {};
  }
}

export function buildTicketSummaryView(
  row: TicketSummaryRowLike,
  workspaceDir?: string,
): TicketSummaryView {
  const pending = parsePendingConfirmView(row.status, row.resultJson);
  return {
    id: row.id,
    status: row.status,
    backend: row.backend,
    briefTitle: row.briefTitle,
    originChannel: row.originChannel,
    progressNote: row.progressNote,
    ...(workspaceDir ? { workspaceDir } : {}),
    ...pending,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(typeof row.revision === "number" ? { revision: row.revision } : {}),
  };
}

export interface ParsedConfirmMeta {
  confirmToken?: string;
  expiresAt?: number;
  requireTextToken: boolean;
}

export function parseConfirmMetaFromResultJson(
  resultJson: string | null | undefined,
): ParsedConfirmMeta {
  if (!resultJson) return { requireTextToken: false };
  try {
    const parsed = JSON.parse(resultJson) as Record<string, unknown>;
    return {
      confirmToken:
        typeof parsed.confirm_token === "string" && parsed.confirm_token.length > 0
          ? parsed.confirm_token
          : undefined,
      expiresAt:
        typeof parsed.confirm_expires_at === "number" && Number.isFinite(parsed.confirm_expires_at)
          ? parsed.confirm_expires_at
          : undefined,
      requireTextToken: parsed.require_text_token === true,
    };
  } catch {
    return { requireTextToken: false };
  }
}

export function parseConfirmTokenFromResultJson(
  resultJson: string | null | undefined,
): string | undefined {
  return parseConfirmMetaFromResultJson(resultJson).confirmToken;
}

function parseGenericConfirmPayload(
  resultJson: string | null | undefined,
): { kind: string; payload: unknown } | null {
  if (!resultJson) return null;
  try {
    const parsed = JSON.parse(resultJson) as Record<string, unknown>;
    if (typeof parsed.confirm_kind === "string" && parsed.confirm_kind.trim()) {
      return {
        kind: parsed.confirm_kind,
        payload: parsed.confirm_payload,
      };
    }
    if (parsed.sensitive_file_confirm && typeof parsed.sensitive_file_confirm === "object") {
      return { kind: "send_env_file", payload: parsed.sensitive_file_confirm };
    }
    if (parsed.self_config_confirm && typeof parsed.self_config_confirm === "object") {
      return { kind: "self_config", payload: parsed.self_config_confirm };
    }
  } catch {
    return null;
  }
  return null;
}
