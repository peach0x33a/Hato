import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { resolveWebConsoleConfig, type HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import { parseWorkerMandate } from "../dispatch/schema.js";
import { buildTicketSummaryView } from "../gateway/confirmation.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import { getRuntimeLogs, subscribeRuntimeLogs } from "../utils/logger.js";
import { workerActivityHub } from "../worker/activity-stream.js";
import { consoleAuthPolicy, hasConsoleAuthorization, sendJson } from "./http-utils.js";

export interface SseStreamDeps {
  getConfig: () => HatoConfig;
  getRepo: () => HatoRepository;
  getLiveTraceTracker?: () => LiveTraceTracker;
}

function writeSseEvent(res: ServerResponse, payload: Record<string, unknown>): void {
  if (!res.writableEnded) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

function openSseStream(
  req: IncomingMessage,
  res: ServerResponse,
  onClose?: () => void,
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  res.write(": connected\n\n");

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": ping\n\n");
    }
  }, 15_000);
  keepAlive.unref();

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(keepAlive);
    onClose?.();
    if (!res.writableEnded) res.end();
  };
  req.once("close", cleanup);
  res.once("close", cleanup);
}

/**
 * Manages authenticated Server-Sent Events (SSE) streams and broadcast channels
 * for traces, runtime logs, chat history refresh signals, and ticket activity.
 */
export class SseHub {
  private readonly protectedStreams = new Map<
    ServerResponse,
    { req: IncomingMessage; cancel?: () => void }
  >();
  private readonly chatEventClients = new Set<ServerResponse>();

  trackProtectedStream(req: IncomingMessage, res: ServerResponse, cancel?: () => void): void {
    this.protectedStreams.set(res, { req, cancel });
    res.once("close", () => this.protectedStreams.delete(res));
  }

  /**
   * Revalidate open streams when effective configuration or credentials change.
   */
  refreshStreamAuthorization(boundHost: string | null, config: HatoConfig): void {
    if (!boundHost || this.protectedStreams.size === 0) return;
    const policy = consoleAuthPolicy(resolveWebConsoleConfig(config), boundHost);
    for (const [res, { req, cancel }] of this.protectedStreams) {
      if (hasConsoleAuthorization(req, policy)) continue;
      this.protectedStreams.delete(res);
      if (!res.writableEnded) {
        if (res.headersSent) res.end();
        else sendJson(res, 401, { ok: false, error: "Unauthorized" });
      }
      cancel?.();
    }
  }

  notifyChatHistoryUpdated(reason: string, ticketId?: string): void {
    const payload = JSON.stringify({
      type: "refresh_history",
      reason,
      ...(ticketId ? { ticketId } : {}),
    });
    for (const client of this.chatEventClients) {
      if (client.writableEnded) {
        this.chatEventClients.delete(client);
        continue;
      }
      client.write(`data: ${payload}\n\n`);
    }
  }

  handleTracesStream(deps: SseStreamDeps, req: IncomingMessage, res: ServerResponse): void {
    const uid = deps.getConfig().owner.canonical_user_id;
    const tracker = deps.getLiveTraceTracker?.();
    const repo = deps.getRepo();

    let unsubTracker: (() => void) | undefined;
    let unsubRepo: (() => void) | undefined;

    openSseStream(req, res, () => {
      unsubTracker?.();
      unsubRepo?.();
    });

    writeSseEvent(res, {
      type: "snapshot",
      active: tracker?.listActive(uid) ?? [],
    });

    unsubTracker = tracker?.subscribe((event) => {
      if (event.type === "active_update") {
        writeSseEvent(res, {
          type: "active_update",
          active: event.active.filter((item) => item.canonicalUserId === uid),
        });
      }
    });

    unsubRepo = repo.subscribeTurnTrace((info) => {
      if (info.canonicalUserId !== uid) return;
      writeSseEvent(res, {
        type: "trace_inserted",
        traceId: info.id,
        slot: info.slot,
        createdAt: info.createdAt,
      });
    });
  }

  handleLogsStream(req: IncomingMessage, res: ServerResponse): void {
    let unsubLogs: (() => void) | undefined;
    openSseStream(req, res, () => {
      unsubLogs?.();
    });

    writeSseEvent(res, {
      type: "snapshot",
      logs: getRuntimeLogs({ limit: 300 }),
    });

    unsubLogs = subscribeRuntimeLogs((entry) => {
      writeSseEvent(res, { type: "log", entry });
    });
  }

  handleChatEventsStream(req: IncomingMessage, res: ServerResponse): void {
    openSseStream(req, res, () => {
      this.chatEventClients.delete(res);
    });
    this.chatEventClients.add(res);
  }

  handleTicketActivityStream(
    deps: Pick<SseStreamDeps, "getConfig" | "getRepo">,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const ticketId = url.searchParams.get("ticketId")?.trim() ?? "";
    if (!ticketId) {
      sendJson(res, 400, { ok: false, error: "ticketId 不能为空" });
      return;
    }

    const repo = deps.getRepo();
    const cfg = deps.getConfig();
    const uid = cfg.owner.canonical_user_id;
    const row = repo.getTicket(ticketId);
    if (!row || row.canonicalUserId !== uid) {
      sendJson(res, 404, { ok: false, error: `未找到工单 ${ticketId}` });
      return;
    }

    const mandate = parseWorkerMandate(row.mandateJson);
    const activityPersistDir = join(
      resolve(dirname(cfg.paths.workspaces_dir), "worker-cli"),
      "activity",
    );

    let unsub: (() => void) | undefined;
    openSseStream(req, res, () => {
      unsub?.();
    });

    writeSseEvent(res, {
      type: "snapshot",
      ticket: buildTicketSummaryView(row, mandate?.workspace_dir),
      items: workerActivityHub.getItems(ticketId, activityPersistDir),
    });

    unsub = workerActivityHub.subscribe((ev) => {
      if (ev.ticketId !== ticketId) return;
      if (ev.type === "item") {
        writeSseEvent(res, { type: "item", item: ev.item });
      } else if (ev.type === "ticket") {
        writeSseEvent(res, { type: "ticket", ticket: ev.ticket });
      }
    });
  }

  closeAll(): void {
    for (const client of this.chatEventClients) {
      if (!client.writableEnded) client.end();
    }
    this.chatEventClients.clear();
  }
}
