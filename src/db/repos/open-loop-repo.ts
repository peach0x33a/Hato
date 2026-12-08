import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, lte } from "drizzle-orm";
import type { HatoDb } from "../client.js";
import {
  jobRuns,
  openLoops,
  relationshipFacts,
  scheduleOverrides,
  scriptRegistry,
} from "../schema.js";

/**
 * Manages temporary schedule overrides, relationship facts, proactive open loops,
 * and scheduled script registry/run logs.
 */
export class OpenLoopRepo {
  constructor(private readonly db: HatoDb) {}

  getActiveScheduleOverride(canonicalUserId: string, nowMs = Date.now()) {
    return (
      this.db
        .select()
        .from(scheduleOverrides)
        .where(
          and(
            eq(scheduleOverrides.canonicalUserId, canonicalUserId),
            gt(scheduleOverrides.expiresAt, nowMs),
          ),
        )
        .orderBy(desc(scheduleOverrides.createdAt))
        .limit(1)
        .get() ?? null
    );
  }

  createScheduleOverride(params: {
    id?: string;
    canonicalUserId: string;
    tempTimezone?: string | null;
    statusNote?: string | null;
    expiresAt: number;
    createdAt?: number;
  }) {
    const row = {
      id: params.id ?? `so_${randomBytes(4).toString("hex")}`,
      canonicalUserId: params.canonicalUserId,
      tempTimezone: params.tempTimezone?.trim() || null,
      statusNote: params.statusNote?.trim() || null,
      expiresAt: Math.round(params.expiresAt),
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(scheduleOverrides).values(row).run();
    return row;
  }

  clearScheduleOverrides(canonicalUserId: string): number {
    const res = this.db
      .delete(scheduleOverrides)
      .where(eq(scheduleOverrides.canonicalUserId, canonicalUserId))
      .returning({ id: scheduleOverrides.id })
      .all();
    return res.length;
  }

  listRelationshipFacts(): Array<{ key: string; value: string }> {
    return this.db
      .select({ key: relationshipFacts.key, value: relationshipFacts.value })
      .from(relationshipFacts)
      .orderBy(asc(relationshipFacts.key))
      .all();
  }

  upsertRelationshipFact(key: string, value: string, sourceMsgId?: string | null): void {
    const cleanKey = key.trim();
    const cleanValue = value.trim();
    if (!cleanKey || !cleanValue) {
      throw new Error("relationship_facts key and value cannot be empty");
    }
    this.db
      .insert(relationshipFacts)
      .values({
        key: cleanKey,
        value: cleanValue,
        sourceMsgId: sourceMsgId ?? null,
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: relationshipFacts.key,
        set: {
          value: cleanValue,
          sourceMsgId: sourceMsgId ?? null,
          updatedAt: Date.now(),
        },
      })
      .run();
  }

  deleteRelationshipFact(key: string): boolean {
    const cleanKey = key.trim();
    if (!cleanKey) return false;
    const rows = this.db
      .delete(relationshipFacts)
      .where(eq(relationshipFacts.key, cleanKey))
      .returning({ key: relationshipFacts.key })
      .all();
    return rows.length > 0;
  }

  listOpenLoops(canonicalUserId: string, limit = 20) {
    return this.db
      .select()
      .from(openLoops)
      .where(eq(openLoops.canonicalUserId, canonicalUserId))
      .orderBy(asc(openLoops.dueAt))
      .limit(limit)
      .all();
  }

  listDueOpenLoops(nowMs: number, limit = 20) {
    return this.db
      .select()
      .from(openLoops)
      .where(and(eq(openLoops.status, "pending"), lte(openLoops.dueAt, nowMs)))
      .orderBy(asc(openLoops.dueAt))
      .limit(limit)
      .all();
  }

  createOpenLoop(params: {
    id?: string;
    canonicalUserId: string;
    content: string;
    dueAt: number;
    notifyChannel: string;
    status?: string;
    sourceMsgId?: string | null;
    createdAt?: number;
  }) {
    const id = params.id ?? `ol_${randomBytes(4).toString("hex")}`;
    const row = {
      id,
      canonicalUserId: params.canonicalUserId,
      content: params.content.trim(),
      dueAt: Math.round(params.dueAt),
      notifyChannel: params.notifyChannel,
      status: params.status ?? "pending",
      unansweredStreak: 0,
      sourceMsgId: params.sourceMsgId ?? null,
      createdAt: params.createdAt ?? Date.now(),
    };
    this.db.insert(openLoops).values(row).run();
    return row;
  }

  getOpenLoop(loopId: string) {
    return this.db.select().from(openLoops).where(eq(openLoops.id, loopId)).get() ?? null;
  }

  updateOpenLoopStatus(loopId: string, status: string): boolean {
    const res = this.db
      .update(openLoops)
      .set({ status })
      .where(eq(openLoops.id, loopId))
      .returning({ id: openLoops.id })
      .all();
    return res.length > 0;
  }

  updateOpenLoop(
    loopId: string,
    patch: { status?: string; dueAt?: number; unansweredStreak?: number },
  ): boolean {
    const setObj: Partial<{ status: string; dueAt: number; unansweredStreak: number }> = {};
    if (patch.status !== undefined) setObj.status = patch.status;
    if (patch.dueAt !== undefined) setObj.dueAt = Math.round(patch.dueAt);
    if (patch.unansweredStreak !== undefined) setObj.unansweredStreak = patch.unansweredStreak;
    if (Object.keys(setObj).length === 0) return false;
    const res = this.db
      .update(openLoops)
      .set(setObj)
      .where(eq(openLoops.id, loopId))
      .returning({ id: openLoops.id })
      .all();
    return res.length > 0;
  }

  resolveFiredOpenLoopsOnUserReply(canonicalUserId: string): number {
    const res = this.db
      .update(openLoops)
      .set({ status: "done" })
      .where(
        and(
          eq(openLoops.canonicalUserId, canonicalUserId),
          eq(openLoops.status, "pending"),
          gt(openLoops.unansweredStreak, 0),
        ),
      )
      .returning({ id: openLoops.id })
      .all();
    return res.length;
  }

  updateScriptSchedule(
    scriptId: string,
    patch: Partial<{ cronExpr: string; enabled: boolean }>,
  ): boolean {
    const res = this.db
      .update(scriptRegistry)
      .set({
        ...(patch.cronExpr !== undefined ? { cronExpr: patch.cronExpr } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: Date.now(),
      })
      .where(eq(scriptRegistry.id, scriptId))
      .returning({ id: scriptRegistry.id })
      .all();
    return res.length > 0;
  }

  deleteScript(scriptId: string): boolean {
    const res = this.db
      .delete(scriptRegistry)
      .where(eq(scriptRegistry.id, scriptId))
      .returning({ id: scriptRegistry.id })
      .all();
    return res.length > 0;
  }

  listScripts(limit = 20) {
    return this.db
      .select()
      .from(scriptRegistry)
      .orderBy(desc(scriptRegistry.updatedAt))
      .limit(limit)
      .all();
  }

  getScript(id: string) {
    return this.db.select().from(scriptRegistry).where(eq(scriptRegistry.id, id)).get();
  }

  listEnabledScripts(limit?: number) {
    const query = this.db
      .select()
      .from(scriptRegistry)
      .where(eq(scriptRegistry.enabled, true))
      .orderBy(desc(scriptRegistry.updatedAt));
    return typeof limit === "number" ? query.limit(limit).all() : query.all();
  }

  registerScript(params: {
    id?: string;
    ticketId: string;
    name: string;
    scriptPath: string;
    cronExpr: string;
    notifyChannel: string;
    enabled?: boolean;
    requiredSecrets?: string[];
  }) {
    const now = Date.now();
    const row = {
      id: params.id ?? `scr_${randomBytes(4).toString("hex")}`,
      ticketId: params.ticketId,
      name: params.name.trim(),
      scriptPath: params.scriptPath.trim(),
      cronExpr: params.cronExpr.trim(),
      notifyChannel: params.notifyChannel,
      enabled: params.enabled ?? true,
      requiredSecretsJson: JSON.stringify(params.requiredSecrets ?? []),
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(scriptRegistry).values(row).run();
    return row;
  }

  recordScriptRun(params: {
    scriptId: string;
    exitCode: number;
    stdoutTail: string;
    stderrTail: string;
    ranAt?: number;
  }) {
    const ranAt = params.ranAt ?? Date.now();
    const runRow = {
      id: `run_${randomBytes(4).toString("hex")}`,
      scriptId: params.scriptId,
      exitCode: params.exitCode,
      stdoutTail: params.stdoutTail.slice(-2000),
      stderrTail: params.stderrTail.slice(-2000),
      ranAt,
    };
    this.db.insert(jobRuns).values(runRow).run();

    const script = this.db
      .select()
      .from(scriptRegistry)
      .where(eq(scriptRegistry.id, params.scriptId))
      .get();
    if (script) {
      const nextFailures = params.exitCode === 0 ? 0 : script.consecutiveFailures + 1;
      const nextEnabled = nextFailures >= 5 ? false : script.enabled;
      this.db
        .update(scriptRegistry)
        .set({
          consecutiveFailures: nextFailures,
          enabled: nextEnabled,
          updatedAt: ranAt,
        })
        .where(eq(scriptRegistry.id, params.scriptId))
        .run();
    }
    return runRow;
  }

  listJobRuns(scriptId: string, limit = 20) {
    return this.db
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.scriptId, scriptId))
      .orderBy(desc(jobRuns.ranAt))
      .limit(limit)
      .all();
  }
}
