import { randomBytes } from "node:crypto";
import type { EventBus } from "../bus/actor-bus.js";
import type { HatoRepository } from "../db/repo.js";
import { summarizeError } from "../utils/logger.js";
import type { ChannelName } from "./types.js";

export type ConfirmationHandler<TPayload = unknown> = (
  canonicalUserId: string,
  payload: TPayload,
  context?: { signal: AbortSignal },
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

export interface ConfirmationServiceDeps {
  repo: HatoRepository;
  bus: EventBus;
  /** Fallback handler for worker-originated `awaiting_confirm` tickets (e.g. `TicketCoordinator.handleConfirmAction`). */
  onFallbackConfirm?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
  ) => Promise<string>;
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

const EXPIRED_CONFIRM_MESSAGE = "该确认按钮已过期，请使用最新确认消息中的按钮。";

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
  }): Promise<{ ok: boolean; ticketId: string; confirmToken: string; message: string }> {
    const ticketId = `t_${randomBytes(4).toString("hex")}`;
    const confirmToken = randomBytes(4).toString("hex");
    const briefTitle = params.briefTitle.slice(0, 48);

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
      message:
        params.returnMessage ??
        `已发送确认请求 (${ticketId})：${briefTitle}，需主人显式确认后才会执行。`,
    };
  }

  /**
   * Parse explicit text confirmation replies (primarily for QQ where inline keyboards are unavailable):
   * e.g. `确认 t_abcd1234`, `取消 t_abcd1234`, or bare `确认`/`取消` when exactly one ticket awaits confirm.
   */
  async tryHandleConfirmText(
    canonicalUserId: string,
    text: string,
  ): Promise<{ handled: boolean; reply?: string }> {
    const trimmed = text.trim();
    const match = /^(确认|同意|批准|取消|拒绝)(?:\s+(t_[a-zA-Z0-9_-]+))?$/i.exec(trimmed);
    if (!match) {
      return { handled: false };
    }
    const approved = ["确认", "同意", "批准"].includes(match[1]!);
    const explicitId = match[2]?.trim();

    if (explicitId) {
      const ticket = this.deps.repo.getTicket(explicitId);
      if (!ticket || ticket.canonicalUserId !== canonicalUserId) {
        return { handled: true, reply: `未找到待确认的工单 ${explicitId}。` };
      }
      if (ticket.status !== "awaiting_confirm") {
        return {
          handled: true,
          reply: `工单 ${explicitId} 当前状态为 ${ticket.status}，无需确认。`,
        };
      }
      const reply = await this.handleConfirmAction(explicitId, approved);
      return { handled: true, reply };
    }

    const pending = this.deps.repo.listTicketsByStatus(
      canonicalUserId,
      "awaiting_confirm",
      2,
    );
    if (pending.length === 0) {
      return { handled: false };
    }
    if (pending.length > 1) {
      return {
        handled: true,
        reply: `当前有多个待确认工单（${pending.map((t) => `${t.id}：${t.briefTitle}`).join("；")}），请携带工单号回复，例如：确认 ${pending[0]!.id}`,
      };
    }

    const reply = await this.handleConfirmAction(pending[0]!.id, approved);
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

  async handleConfirmAction(
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
  ): Promise<string> {
    const ticket = this.deps.repo.getTicket(ticketId);
    if (!ticket) {
      return `未找到工单 ${ticketId}`;
    }
    if (ticket.status !== "awaiting_confirm") {
      return `工单 ${ticketId} 当前状态为 ${ticket.status}，无需确认。`;
    }

    const parsed = parseGenericConfirmPayload(ticket.resultJson);
    if (!parsed) {
      if (this.deps.onFallbackConfirm) {
        return this.deps.onFallbackConfirm(ticketId, approved, confirmToken);
      }
      if (confirmToken !== undefined && parseConfirmTokenFromResultJson(ticket.resultJson) !== confirmToken) {
        return EXPIRED_CONFIRM_MESSAGE;
      }
      if (!approved) {
        const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
          fromStatuses: ["awaiting_confirm"],
          toStatus: "cancelled",
          patch: { progressNote: "用户已取消执行" },
        });
        if (!cancelled) {
          const latest = this.deps.repo.getTicket(ticketId);
          return latest
            ? `工单 ${ticketId} 当前状态为 ${latest.status}，无需确认。`
            : `未找到工单 ${ticketId}`;
        }
        return `已取消工单 ${ticketId}`;
      }
      return `工单 ${ticketId} 缺少确认处理器。`;
    }

    if (confirmToken !== undefined && parseConfirmTokenFromResultJson(ticket.resultJson) !== confirmToken) {
      return EXPIRED_CONFIRM_MESSAGE;
    }

    if (!approved) {
      const cancelled = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "cancelled",
        patch: { progressNote: "用户已取消执行" },
      });
      if (!cancelled) {
        const latest = this.deps.repo.getTicket(ticketId);
        return latest
          ? `工单 ${ticketId} 当前状态为 ${latest.status}，无需确认。`
          : `未找到工单 ${ticketId}`;
      }
      return `已取消工单 ${ticketId}`;
    }

    const registered = this.handlers.get(parsed.kind);
    if (!registered) {
      const failed = this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["awaiting_confirm"],
        toStatus: "failed",
        patch: { progressNote: `缺少确认执行器 (${parsed.kind})` },
      });
      if (!failed) {
        const latest = this.deps.repo.getTicket(ticketId);
        return latest
          ? `工单 ${ticketId} 当前状态为 ${latest.status}，无需确认。`
          : `未找到工单 ${ticketId}`;
      }
      return `工单 ${ticketId} 执行失败：未接入 ${parsed.kind} 执行器。`;
    }

    const claimed = this.deps.repo.transitionTicketStatus(ticketId, {
      fromStatuses: ["awaiting_confirm"],
      toStatus: "running",
      patch: { progressNote: "主人已确认，正在执行" },
    });
    if (!claimed) {
      const latest = this.deps.repo.getTicket(ticketId);
      return latest
        ? `工单 ${ticketId} 当前状态为 ${latest.status}，无需确认。`
        : `未找到工单 ${ticketId}`;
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
      });
      if (registered.cancellable && controller.signal.aborted && !res.ok) {
        execution.state = "aborted";
        this.deps.repo.transitionTicketStatus(ticketId, {
          fromStatuses: ["running"],
          toStatus: "cancelled",
          patch: { progressNote: "用户已中止执行" },
        });
        return `已取消工单 ${ticketId}`;
      }
      execution.state = "completed";
      this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["running"],
        toStatus: res.ok ? "done" : "failed",
        patch: { progressNote: res.message.slice(0, 120) },
      });
      return res.ok ? `已确认并执行：${res.message}` : `执行失败：${res.message}`;
    } catch (err) {
      if (registered.cancellable && controller.signal.aborted) {
        execution.state = "aborted";
        this.deps.repo.transitionTicketStatus(ticketId, {
          fromStatuses: ["running"],
          toStatus: "cancelled",
          patch: { progressNote: "用户已中止执行" },
        });
        return `已取消工单 ${ticketId}`;
      }
      execution.state = "completed";
      const msg = summarizeError(err);
      this.deps.repo.transitionTicketStatus(ticketId, {
        fromStatuses: ["running"],
        toStatus: "failed",
        patch: { progressNote: msg.slice(0, 120) },
      });
      return `执行失败：${msg}`;
    } finally {
      this.activeExecutions.delete(ticketId);
      resolveExecution();
    }
  }
}

export function parseConfirmTokenFromResultJson(
  resultJson: string | null | undefined,
): string | undefined {
  if (!resultJson) return undefined;
  try {
    const parsed = JSON.parse(resultJson) as Record<string, unknown>;
    return typeof parsed.confirm_token === "string" && parsed.confirm_token.length > 0
      ? parsed.confirm_token
      : undefined;
  } catch {
    return undefined;
  }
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
