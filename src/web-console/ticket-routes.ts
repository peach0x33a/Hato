import type { IncomingMessage, ServerResponse } from "node:http";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketAbortOutcome, TicketCoordinator } from "../dispatch/coordinator.js";
import { parseWorkerMandate } from "../dispatch/schema.js";
import {
  buildTicketSummaryView,
  inferConfirmActionOutcome,
  type ConfirmActionDetailedResult,
} from "../gateway/confirmation.js";
import { readJsonBody, sendJson } from "./http-utils.js";

export interface TicketRoutesDeps {
  getConfig: () => HatoConfig;
  getRepo: () => HatoRepository;
  getTicketCoordinator?: () => TicketCoordinator;
  stopTicket?: (
    canonicalUserId: string,
    ticketId: string,
  ) => Promise<{
    outcome?: TicketAbortOutcome;
    stopped?: Array<{ id: string; briefTitle: string }>;
    nonCancellable?: Array<{ id: string; briefTitle: string; message: string }>;
    message: string;
  }>;
  onConfirmAction?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<string>;
  onConfirmActionDetailed?: (
    ticketId: string,
    approved: boolean,
    confirmToken?: string,
    options?: { requireConfirmToken?: boolean },
  ) => Promise<ConfirmActionDetailedResult>;
}

function inferServerTicketAbortOutcome(res: {
  outcome?: TicketAbortOutcome;
  stopped?: Array<{ id: string; briefTitle: string }>;
  nonCancellable?: Array<{ id: string; briefTitle: string; message: string }>;
  message: string;
}): TicketAbortOutcome {
  if (res.outcome) return res.outcome;
  if (res.nonCancellable && res.nonCancellable.length > 0) return "non_cancellable";
  const msg = res.message;
  if (msg.includes("进程退出尚未确认")) return "process_exit_unconfirmed";
  if (msg.includes("未找到工单")) return "not_found";
  if (msg.includes("已结束")) return "already_finished";
  if (msg.includes("不可取消") || msg.includes("无法中止")) return "non_cancellable";
  return "stopped";
}

export function handleListTickets(
  deps: Pick<TicketRoutesDeps, "getConfig" | "getRepo">,
  res: ServerResponse,
  parsedUrl?: URL,
): void {
  const repo = deps.getRepo();
  const uid = deps.getConfig().owner.canonical_user_id;
  const ticketId = parsedUrl?.searchParams.get("ticketId")?.trim() ?? "";
  const scope = parsedUrl?.searchParams.get("scope")?.trim() ?? "";
  const rows = ticketId
    ? (() => {
        const single = repo.getTicket(ticketId);
        return single && single.canonicalUserId === uid ? [single] : [];
      })()
    : scope === "active"
      ? repo.listAllActiveTickets(uid)
      : (() => {
          const activeRows = repo.listAllActiveTickets(uid);
          const recentRows = repo.listTickets(uid, 20);
          const byId = new Map<string, (typeof recentRows)[number]>();
          for (const r of activeRows) {
            byId.set(r.id, r);
          }
          for (const r of recentRows) {
            if (!byId.has(r.id)) {
              byId.set(r.id, r);
            }
          }
          return [...byId.values()].sort(
            (a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id),
          );
        })();
  const tickets = rows.map((t) => {
    const mandate = parseWorkerMandate(t.mandateJson);
    return buildTicketSummaryView(t, mandate?.workspace_dir);
  });
  sendJson(res, 200, { ok: true, tickets });
}

export async function handleTicketConfirm(
  deps: TicketRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const coordinator = deps.getTicketCoordinator?.();
  if (!coordinator) {
    sendJson(res, 503, { ok: false, error: "当前实例未启用后台工单协调器" });
    return;
  }
  const body = (await readJsonBody(req)) as {
    ticketId?: unknown;
    approved?: unknown;
    confirmToken?: unknown;
  };
  const ticketId = typeof body.ticketId === "string" ? body.ticketId.trim() : "";
  if (!ticketId) {
    sendJson(res, 400, { ok: false, error: "ticketId 不能为空" });
    return;
  }
  const row = deps.getRepo().getTicket(ticketId);
  const uid = deps.getConfig().owner.canonical_user_id;
  if (!row || row.canonicalUserId !== uid) {
    sendJson(res, 404, { ok: false, error: `未找到工单 ${ticketId}` });
    return;
  }
  const approved = Boolean(body.approved);
  const confirmToken = typeof body.confirmToken === "string" ? body.confirmToken : undefined;
  const result: ConfirmActionDetailedResult = deps.onConfirmActionDetailed
    ? await deps.onConfirmActionDetailed(ticketId, approved, confirmToken, {
        requireConfirmToken: true,
      })
    : deps.onConfirmAction
      ? await deps
          .onConfirmAction(ticketId, approved, confirmToken, {
            requireConfirmToken: true,
          })
          .then((message) => ({
            outcome: inferConfirmActionOutcome(message, approved),
            message,
          }))
      : await coordinator.handleConfirmActionDetailed(ticketId, approved, {
          confirmToken,
          requireConfirmToken: true,
        });
  sendJson(res, 200, { ok: true, outcome: result.outcome, message: result.message });
}

export async function handleTicketAbort(
  deps: TicketRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const coordinator = deps.getTicketCoordinator?.();
  if (!coordinator) {
    sendJson(res, 503, { ok: false, error: "当前实例未启用后台工单协调器" });
    return;
  }
  const body = (await readJsonBody(req)) as { ticketId?: unknown };
  const ticketId = typeof body.ticketId === "string" ? body.ticketId.trim() : "";
  if (!ticketId) {
    sendJson(res, 400, { ok: false, error: "ticketId 不能为空" });
    return;
  }
  const row = deps.getRepo().getTicket(ticketId);
  const uid = deps.getConfig().owner.canonical_user_id;
  if (!row || row.canonicalUserId !== uid) {
    sendJson(res, 404, { ok: false, error: `未找到工单 ${ticketId}` });
    return;
  }
  const raw = deps.stopTicket
    ? await deps.stopTicket(uid, ticketId)
    : await coordinator.abortTicketDetailed(ticketId);
  const outcome = inferServerTicketAbortOutcome(raw);
  sendJson(res, 200, { ok: true, outcome, message: raw.message });
}
