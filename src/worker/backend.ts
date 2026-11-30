import type {
  ExecutionProgressCallback,
  ExecutionRunner,
  TicketExecutionHandle,
  WorkerAbortOutcome,
  WorkerBackend,
  WorkerExecutionDispatcher,
  WorkerMandate,
  WorkerResult,
} from "../contracts/worker.js";

export type {
  ExecutionProgressCallback,
  ExecutionRunner,
  TicketExecutionHandle,
  WorkerAbortOutcome,
};

export function mergeWorkerAbortOutcomes(
  outcomes: ReadonlyArray<WorkerAbortOutcome | void | undefined>,
): WorkerAbortOutcome {
  let processExitUnconfirmed = false;
  const unconfirmedPids = new Set<number>();
  const unconfirmedPgids = new Set<number>();

  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.processExitUnconfirmed) {
      processExitUnconfirmed = true;
    }
    for (const pid of outcome.unconfirmedPids ?? []) {
      unconfirmedPids.add(pid);
      processExitUnconfirmed = true;
    }
    for (const pgid of outcome.unconfirmedPgids ?? []) {
      unconfirmedPgids.add(pgid);
      processExitUnconfirmed = true;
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

/**
 * Routes ticket execution and resume requests to `builtin-pi` or `external-cli` runners.
 */
export class WorkerDispatcher implements WorkerExecutionDispatcher {
  constructor(
    private readonly builtinRunner: ExecutionRunner,
    private readonly externalRunner: ExecutionRunner,
  ) {}

  private pickRunner(backend: WorkerBackend): ExecutionRunner {
    return backend === "builtin-pi" ? this.builtinRunner : this.externalRunner;
  }

  execute(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    callbacks?: ExecutionProgressCallback,
  ): Promise<WorkerResult> {
    return this.pickRunner(ticket.backend).execute(ticket, mandate, callbacks);
  }

  resume(
    ticket: TicketExecutionHandle,
    mandate: WorkerMandate,
    userReply: string,
    callbacks?: ExecutionProgressCallback,
  ): Promise<WorkerResult> {
    return this.pickRunner(ticket.backend).resume(ticket, mandate, userReply, callbacks);
  }

  async abort(ticketId: string): Promise<WorkerAbortOutcome> {
    const outcomes = await Promise.all([
      this.builtinRunner.abort(ticketId),
      this.externalRunner.abort(ticketId),
    ]);
    return mergeWorkerAbortOutcomes(outcomes);
  }

  async abortAll(): Promise<WorkerAbortOutcome> {
    const outcomes = await Promise.all([
      this.builtinRunner.abortAll?.(),
      this.externalRunner.abortAll?.(),
    ]);
    return mergeWorkerAbortOutcomes(outcomes);
  }
}
