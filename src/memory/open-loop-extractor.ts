import type { HatoRepository } from "../db/repo.js";
import { parseLocalDateTimeToEpochMs } from "../time/clock.js";

export interface CuratorOpenLoopItem {
  content: string;
  dueAt?: string;
}

const ACTIVE_TICKET_STATUSES = new Set(["pending", "running", "needs_input", "needs_confirm"]);
const TICKET_REF_RE = /\bt_[a-f0-9]{6,}\b/i;
const WORKER_PROGRESS_OPEN_LOOP_RE =
  /(后台工单|工单进展|工单状态|worker\s*任务|子代理任务|压缩包处理|附件处理进度|needs_input|needs_confirm)/i;
const TASK_PROGRESS_VERB_RE =
  /(处理|完成|结果|进度|文件|压缩包|修复|修改|排查|编译|测试|调研|分析|转换|执行)/i;
const GENERIC_LOOP_TOKENS = new Set([
  "the",
  "for",
  "with",
  "from",
  "into",
  "and",
  "file",
  "task",
  "check",
  "跟进",
  "检查",
  "查看",
  "提醒",
  "确认",
  "用户",
  "情况",
  "一下",
  "问题",
]);

function extractTicketTitleTokens(title: string): string[] {
  const lower = title.toLowerCase();
  const tokens = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{2,}/g)) {
    const tok = m[0];
    if (!GENERIC_LOOP_TOKENS.has(tok)) {
      tokens.add(tok);
    }
  }
  for (const m of title.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const span = m[0];
    for (let i = 0; i <= span.length - 2; i++) {
      const bigram = span.slice(i, i + 2);
      if (!GENERIC_LOOP_TOKENS.has(bigram)) {
        tokens.add(bigram);
      }
    }
  }
  return [...tokens];
}

/**
 * Filter out background worker tickets / ongoing task follow-ups accidentally extracted
 * as personal proactive-care `open_loops`.
 */
export function isBackgroundTicketOpenLoop(
  content: string,
  recentTickets: ReadonlyArray<{
    id?: string;
    ticketId?: string;
    briefTitle: string;
    status: string;
    createdAt: number;
    updatedAt?: number;
  }>,
  nowMs = Date.now(),
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (TICKET_REF_RE.test(trimmed)) return true;

  const recentCutoffMs = nowMs - 6 * 3600 * 1000;
  const candidateTickets = recentTickets.filter(
    (t) =>
      ACTIVE_TICKET_STATUSES.has(t.status) ||
      (t.updatedAt ?? t.createdAt) >= recentCutoffMs,
  );
  if (candidateTickets.length === 0) return false;
  if (WORKER_PROGRESS_OPEN_LOOP_RE.test(trimmed)) return true;

  const lowerContent = trimmed.toLowerCase();
  for (const ticket of candidateTickets) {
    const tokens = extractTicketTitleTokens(ticket.briefTitle);
    const matched = tokens.filter((tok) => lowerContent.includes(tok));
    const hasSpecificIdentifierMatch = matched.some(
      (tok) => /[._-]/.test(tok) || (/^[a-z0-9]+$/.test(tok) && tok.length >= 6),
    );
    if (hasSpecificIdentifierMatch && (matched.length >= 2 || TASK_PROGRESS_VERB_RE.test(trimmed))) {
      return true;
    }
    if (matched.length >= 2 && TASK_PROGRESS_VERB_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize and deduplicate raw `open_loops` array parsed from Curator JSON output.
 */
export function normalizeOpenLoopList(raw: unknown): CuratorOpenLoopItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CuratorOpenLoopItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { content?: unknown; due_at?: unknown };
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    const dueAt = typeof rec.due_at === "string" ? rec.due_at.trim() : "";
    if (!content || !dueAt) continue;
    const key = content.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ content, dueAt });
  }
  return out;
}

/**
 * Filter, parse timestamps, deduplicate against pending open loops, and persist
 * personal proactive-care `open_loops` discovered by Curator.
 */
export function persistExtractedOpenLoops(params: {
  repo: HatoRepository;
  canonicalUserId: string;
  timezone: string;
  openLoops: readonly CuratorOpenLoopItem[] | undefined;
  sourceMsgId: string;
  nowMs?: number;
}): number {
  const { repo, canonicalUserId, timezone, openLoops, sourceMsgId } = params;
  if (!openLoops || openLoops.length === 0) return 0;

  const nowMs = params.nowMs ?? Date.now();
  const recentTickets = repo.listTickets(canonicalUserId, 20);
  const existingPending = new Set(
    repo
      .listOpenLoops(canonicalUserId, 50)
      .filter((l) => l.status === "pending")
      .map((l) => l.content.trim().toLowerCase()),
  );
  const staleCutoff = nowMs - 12 * 3600 * 1000;
  let persisted = 0;

  for (const loop of openLoops) {
    if (!loop.dueAt) continue;
    if (isBackgroundTicketOpenLoop(loop.content, recentTickets, nowMs)) continue;
    const dueMs = parseLocalDateTimeToEpochMs(loop.dueAt, timezone, 9, 30);
    if (dueMs === null || dueMs < staleCutoff) continue;
    const key = loop.content.trim().toLowerCase();
    if (!key || existingPending.has(key)) continue;
    existingPending.add(key);
    repo.createOpenLoop({
      canonicalUserId,
      content: loop.content,
      dueAt: dueMs,
      notifyChannel: "default",
      sourceMsgId,
    });
    persisted++;
  }
  return persisted;
}
