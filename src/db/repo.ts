import type { ChannelName, HomeChannelPlatform, InboundAttachment } from "../gateway/types.js";
import type { TraceStepRecord } from "../stats/metrics.js";
import type { HatoDb } from "./client.js";
import { MemoryRepo } from "./repos/memory-repo.js";
import { MessageRepo } from "./repos/message-repo.js";
import { OpenLoopRepo } from "./repos/open-loop-repo.js";
import { SettingsRepo } from "./repos/settings-repo.js";
import { TicketRepo } from "./repos/ticket-repo.js";
import { TraceRepo } from "./repos/trace-repo.js";
import type {
  ActiveTicketsCursor,
  ChatSessionRecord,
  ConfigAuditLogRecord,
  MemoryRemoteRef,
  MemorySyncBank,
  MemorySyncRecordView,
  MemorySyncStats,
  MemorySyncStatus,
  RawMessageRecord,
  TurnTraceInsertedEvent,
  WorkingMemoryState,
} from "./repos/types.js";

export {
  ACTIVE_TICKET_STATUSES,
  type ActiveTicketsCursor,
  type ChatSessionRecord,
  type ConfigAuditLogRecord,
  type MemoryRemoteRef,
  type MemorySyncBank,
  type MemorySyncRecordView,
  type MemorySyncStats,
  type MemorySyncStatus,
  type RawMessageRecord,
  type TurnTraceInsertedEvent,
  type WorkingMemoryState,
} from "./repos/types.js";

export { MemoryRepo } from "./repos/memory-repo.js";
export { MessageRepo } from "./repos/message-repo.js";
export { OpenLoopRepo } from "./repos/open-loop-repo.js";
export { SettingsRepo } from "./repos/settings-repo.js";
export { TicketRepo } from "./repos/ticket-repo.js";
export { TraceRepo } from "./repos/trace-repo.js";

/**
 * Facade repository aggregating domain repositories (`messages`, `tickets`,
 * `openLoops`, `memory`, `traces`, `settings`) while preserving backwards-compatible methods.
 */
export class HatoRepository {
  readonly settings: SettingsRepo;
  readonly tickets: TicketRepo;
  readonly openLoops: OpenLoopRepo;
  readonly messages: MessageRepo;
  readonly traces: TraceRepo;
  readonly memory: MemoryRepo;

  constructor(private readonly db: HatoDb) {
    this.settings = new SettingsRepo(this.db);
    this.tickets = new TicketRepo(this.db);
    this.openLoops = new OpenLoopRepo(this.db);
    this.messages = new MessageRepo(this.db, this.settings, (uid) =>
      this.traces.getLatestTurnTrace(uid),
    );
    this.traces = new TraceRepo(this.db, this.messages, this.tickets);
    this.memory = new MemoryRepo(this.db, this.settings, this.messages);
  }

  subscribeTurnTrace(listener: (info: TurnTraceInsertedEvent) => void): () => void {
    return this.traces.subscribeTurnTrace(listener);
  }

  ensureOwner(params: {
    canonicalUserId: string;
    tgUserId?: string | null;
    qqOpenId?: string | null;
    timezone: string;
    proactiveChannel: string;
  }): void {
    this.settings.ensureOwner(params);
  }

  appendRawMessage(params: {
    id?: string;
    canonicalUserId: string;
    channel: ChannelName;
    platformMsgId?: string | null;
    replyToId?: string | null;
    role: "user" | "assistant" | "executed_event";
    content: string;
    attachments?: InboundAttachment[];
    createdAt?: number;
  }): RawMessageRecord {
    return this.messages.appendRawMessage(params);
  }

  updateRawMessage(id: string, patch: { content: string; createdAt?: number }): void {
    this.messages.updateRawMessage(id, patch);
  }

  findMessageByPlatformId(channel: ChannelName, platformMsgId: string): RawMessageRecord | null {
    return this.messages.findMessageByPlatformId(channel, platformMsgId);
  }

  updateLatestAssistantPlatformMsgId(
    canonicalUserId: string,
    channel: ChannelName,
    platformMsgIds: readonly string[],
  ): void {
    this.messages.updateLatestAssistantPlatformMsgId(canonicalUserId, channel, platformMsgIds);
  }

  updateMessageDeliveryMapping(
    messageId: string,
    channel: ChannelName,
    platformMsgIds: readonly string[],
  ): void {
    this.messages.updateMessageDeliveryMapping(messageId, channel, platformMsgIds);
  }

  getWorkingMemory(canonicalUserId: string): WorkingMemoryState {
    return this.messages.getWorkingMemory(canonicalUserId);
  }

  listWorkingMemoryUserIds(): string[] {
    return this.messages.listWorkingMemoryUserIds();
  }

  getHotMessages(
    canonicalUserId: string,
    compactedUntilTs: number,
    compactedUntilMsgId?: string | null,
  ): RawMessageRecord[] {
    return this.messages.getHotMessages(canonicalUserId, compactedUntilTs, compactedUntilMsgId);
  }

  getRawMessageById(canonicalUserId: string, msgId: string): RawMessageRecord | null {
    return this.messages.getRawMessageById(canonicalUserId, msgId);
  }

  getLastUserMessage(canonicalUserId: string): RawMessageRecord | null {
    return this.messages.getLastUserMessage(canonicalUserId);
  }

  getLastAnyMessage(canonicalUserId: string): RawMessageRecord | null {
    return this.messages.getLastAnyMessage(canonicalUserId);
  }

  getMessageById(id: string): RawMessageRecord | null {
    return this.messages.getMessageById(id);
  }

  listRecentMessages(canonicalUserId: string, limit = 15): RawMessageRecord[] {
    return this.messages.listRecentMessages(canonicalUserId, limit);
  }

  getMessagesInIdRange(
    canonicalUserId: string,
    fromMsgId: string,
    toMsgId: string,
    maxCount = 80,
  ): RawMessageRecord[] {
    return this.messages.getMessagesInIdRange(canonicalUserId, fromMsgId, toMsgId, maxCount);
  }

  getMessagesBeforeId(
    canonicalUserId: string,
    beforeMsgId: string,
    limit: number,
    minCreatedAt?: number,
  ): RawMessageRecord[] {
    return this.messages.getMessagesBeforeId(canonicalUserId, beforeMsgId, limit, minCreatedAt);
  }

  saveDraftCompaction(params: {
    canonicalUserId: string;
    draftSummary: string;
    draftUntilMsgId: string;
    draftUntilTs: number;
  }): void {
    this.messages.saveDraftCompaction(params);
  }

  invalidateDraftCompaction(canonicalUserId: string): void {
    this.messages.invalidateDraftCompaction(canonicalUserId);
  }

  commitCompaction(params: {
    canonicalUserId: string;
    summaryText: string;
    compactedUntilMsgId: string;
    compactedUntilTs: number;
  }): void {
    this.messages.commitCompaction(params);
  }

  getSessionResetAt(canonicalUserId: string): number | null {
    return this.messages.getSessionResetAt(canonicalUserId);
  }

  resetWorkingContext(
    canonicalUserId: string,
    resetAtMs = Date.now(),
  ): { clearedHotMessages: number; hadSummary: boolean; archivedSessionId: string | null } {
    return this.messages.resetWorkingContext(canonicalUserId, resetAtMs);
  }

  listChatSessions(canonicalUserId: string, limit = 40): ChatSessionRecord[] {
    return this.messages.listChatSessions(canonicalUserId, limit);
  }

  getChatSession(sessionId: string): ChatSessionRecord | null {
    return this.messages.getChatSession(sessionId);
  }

  getSessionMessages(
    canonicalUserId: string,
    sessionId: string,
  ): { session: ChatSessionRecord; messages: RawMessageRecord[] } | null {
    return this.messages.getSessionMessages(canonicalUserId, sessionId);
  }

  searchPastSessions(
    canonicalUserId: string,
    opts?: { query?: string; sessionId?: string; limit?: number },
  ) {
    return this.messages.searchPastSessions(canonicalUserId, opts);
  }

  getActiveScheduleOverride(canonicalUserId: string, nowMs = Date.now()) {
    return this.openLoops.getActiveScheduleOverride(canonicalUserId, nowMs);
  }

  createScheduleOverride(params: {
    id?: string;
    canonicalUserId: string;
    tempTimezone?: string | null;
    statusNote?: string | null;
    expiresAt: number;
    createdAt?: number;
  }) {
    return this.openLoops.createScheduleOverride(params);
  }

  clearScheduleOverrides(canonicalUserId: string): number {
    return this.openLoops.clearScheduleOverrides(canonicalUserId);
  }

  listRelationshipFacts(): Array<{ key: string; value: string }> {
    return this.openLoops.listRelationshipFacts();
  }

  upsertRelationshipFact(key: string, value: string, sourceMsgId?: string | null): void {
    this.openLoops.upsertRelationshipFact(key, value, sourceMsgId);
  }

  deleteRelationshipFact(key: string): boolean {
    return this.openLoops.deleteRelationshipFact(key);
  }

  listOpenLoops(canonicalUserId: string, limit = 20) {
    return this.openLoops.listOpenLoops(canonicalUserId, limit);
  }

  listDueOpenLoops(nowMs: number, limit = 20) {
    return this.openLoops.listDueOpenLoops(nowMs, limit);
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
    return this.openLoops.createOpenLoop(params);
  }

  getOpenLoop(loopId: string) {
    return this.openLoops.getOpenLoop(loopId);
  }

  getLastUserMessageTimestamp(canonicalUserId: string): number | null {
    return this.messages.getLastUserMessageTimestamp(canonicalUserId);
  }

  listTickets(canonicalUserId: string, limit = 15) {
    return this.tickets.listTickets(canonicalUserId, limit);
  }

  listAllActiveTickets(canonicalUserId: string) {
    return this.tickets.listAllActiveTickets(canonicalUserId);
  }

  listActiveTickets(canonicalUserId: string, limit = 15, cursor?: ActiveTicketsCursor) {
    return this.tickets.listActiveTickets(canonicalUserId, limit, cursor);
  }

  listTicketsByStatus(canonicalUserId: string, status: string, limit = 15) {
    return this.tickets.listTicketsByStatus(canonicalUserId, status, limit);
  }

  listExpiredWorkspaceTickets(nowMs = Date.now(), limit = 50) {
    return this.tickets.listExpiredWorkspaceTickets(nowMs, limit);
  }

  clearTicketWorkspaceExpiry(ticketId: string): void {
    this.tickets.clearTicketWorkspaceExpiry(ticketId);
  }

  createTicket(params: Parameters<TicketRepo["createTicket"]>[0]) {
    return this.tickets.createTicket(params);
  }

  getTicket(ticketId: string) {
    return this.tickets.getTicket(ticketId);
  }

  getTicketByContextId(contextId: string) {
    return this.tickets.getTicketByContextId(contextId);
  }

  updateTicket(ticketId: string, patch: Parameters<TicketRepo["updateTicket"]>[1]) {
    return this.tickets.updateTicket(ticketId, patch);
  }

  updateTicketIfStatus(
    ticketId: string,
    expectedStatuses: readonly string[],
    patch: Parameters<TicketRepo["updateTicketIfStatus"]>[2],
  ) {
    return this.tickets.updateTicketIfStatus(ticketId, expectedStatuses, patch);
  }

  transitionTicketStatus(
    ticketId: string,
    params: Parameters<TicketRepo["transitionTicketStatus"]>[1],
  ) {
    return this.tickets.transitionTicketStatus(ticketId, params);
  }

  claimNeedsInputTicket(params: Parameters<TicketRepo["claimNeedsInputTicket"]>[0]) {
    return this.tickets.claimNeedsInputTicket(params);
  }

  updateScriptSchedule(
    scriptId: string,
    patch: Partial<{ cronExpr: string; enabled: boolean }>,
  ): boolean {
    return this.openLoops.updateScriptSchedule(scriptId, patch);
  }

  deleteScript(scriptId: string): boolean {
    return this.openLoops.deleteScript(scriptId);
  }

  updateOpenLoopStatus(loopId: string, status: string): boolean {
    return this.openLoops.updateOpenLoopStatus(loopId, status);
  }

  updateOpenLoop(
    loopId: string,
    patch: { status?: string; dueAt?: number; unansweredStreak?: number },
  ): boolean {
    return this.openLoops.updateOpenLoop(loopId, patch);
  }

  resolveFiredOpenLoopsOnUserReply(canonicalUserId: string): number {
    return this.openLoops.resolveFiredOpenLoopsOnUserReply(canonicalUserId);
  }

  listScripts(limit = 20) {
    return this.openLoops.listScripts(limit);
  }

  getScript(id: string) {
    return this.openLoops.getScript(id);
  }

  listEnabledScripts(limit?: number) {
    return this.openLoops.listEnabledScripts(limit);
  }

  registerScript(params: Parameters<OpenLoopRepo["registerScript"]>[0]) {
    return this.openLoops.registerScript(params);
  }

  recordScriptRun(params: Parameters<OpenLoopRepo["recordScriptRun"]>[0]) {
    return this.openLoops.recordScriptRun(params);
  }

  listJobRuns(scriptId: string, limit = 20) {
    return this.openLoops.listJobRuns(scriptId, limit);
  }

  getRuntimeSetting<T>(key: string): T | null {
    return this.settings.getRuntimeSetting<T>(key);
  }

  setRuntimeSetting(key: string, value: unknown): void {
    this.settings.setRuntimeSetting(key, value);
  }

  deleteRuntimeSetting(key: string): void {
    this.settings.deleteRuntimeSetting(key);
  }

  clearHomePairingState(channel: HomeChannelPlatform): void {
    this.settings.clearHomePairingState(channel);
  }

  getHomePairingCodeInfo(
    channel: HomeChannelPlatform,
    ttlMs = 15 * 60_000,
    nowMs = Date.now(),
  ): { code: string; createdAt: number; expiresAt: number } {
    return this.settings.getHomePairingCodeInfo(channel, ttlMs, nowMs);
  }

  getOrCreateHomePairingCode(
    channel: HomeChannelPlatform,
    ttlMs = 15 * 60_000,
    nowMs = Date.now(),
  ): string {
    return this.settings.getOrCreateHomePairingCode(channel, ttlMs, nowMs);
  }

  deleteHomePairingCode(channel: HomeChannelPlatform): void {
    this.settings.deleteHomePairingCode(channel);
  }

  verifyAndConsumeHomePairingCode(
    channel: HomeChannelPlatform,
    candidate: string,
    nowMs = Date.now(),
  ): boolean {
    return this.settings.verifyAndConsumeHomePairingCode(channel, candidate, nowMs);
  }

  getLastActiveImChannel(canonicalUserId: string): HomeChannelPlatform | null {
    return this.messages.getLastActiveImChannel(canonicalUserId);
  }

  failStaleInFlightTickets(reason = "服务重启，中断未完成的后台任务"): number {
    return this.tickets.failStaleInFlightTickets(reason);
  }

  insertTurnTrace(trace: {
    canonicalUserId: string;
    slot: string;
    provider: string;
    modelId: string;
    api: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheHitRate?: number;
    ttftMs?: number | null;
    tps?: number | null;
    userPreview?: string | null;
    recalledIds: string[];
    timeCardText: string;
    toolCalls: string[];
    steps?: TraceStepRecord[];
    latencyMs: number;
  }): string {
    return this.traces.insertTurnTrace(trace);
  }

  getLatestTurnTrace(canonicalUserId: string) {
    return this.traces.getLatestTurnTrace(canonicalUserId);
  }

  listTurnTraces(filter?: Parameters<TraceRepo["listTurnTraces"]>[0]) {
    return this.traces.listTurnTraces(filter);
  }

  listMessagesPendingRetain(canonicalUserId: string, limit = 100): RawMessageRecord[] {
    return this.memory.listMessagesPendingRetain(canonicalUserId, limit);
  }

  markRetainedUntil(canonicalUserId: string, msgId: string): void {
    this.memory.markRetainedUntil(canonicalUserId, msgId);
  }

  insertMemorySyncRecord(params: Parameters<MemoryRepo["insertMemorySyncRecord"]>[0]): MemorySyncRecordView {
    return this.memory.insertMemorySyncRecord(params);
  }

  updateMemorySyncRecord(
    id: string,
    patch: Parameters<MemoryRepo["updateMemorySyncRecord"]>[1],
  ): void {
    this.memory.updateMemorySyncRecord(id, patch);
  }

  listMemorySyncRecords(
    canonicalUserId: string,
    opts?: { bank?: MemorySyncBank; status?: MemorySyncStatus; includeErased?: boolean; limit?: number },
  ): MemorySyncRecordView[] {
    return this.memory.listMemorySyncRecords(canonicalUserId, opts);
  }

  setMemoryRecordEndpoint(recordId: string, endpointKey: string | null | undefined): void {
    this.memory.setMemoryRecordEndpoint(recordId, endpointKey);
  }

  getMemoryRecordEndpoint(recordId: string): string | null {
    return this.memory.getMemoryRecordEndpoint(recordId);
  }

  getMemoryRecordRemoteRefs(recordId: string): MemoryRemoteRef[] {
    return this.memory.getMemoryRecordRemoteRefs(recordId);
  }

  replaceMemoryRecordRemoteRefs(
    recordId: string,
    remainingRefs: readonly MemoryRemoteRef[],
  ): void {
    this.memory.replaceMemoryRecordRemoteRefs(recordId, remainingRefs);
  }

  deleteMemoryRecordEndpoints(recordIds: string[]): void {
    this.memory.deleteMemoryRecordEndpoints(recordIds);
  }

  getMemoryRetryCursor(canonicalUserId: string): { createdAt: number; id: string } | null {
    return this.memory.getMemoryRetryCursor(canonicalUserId);
  }

  setMemoryRetryCursor(
    canonicalUserId: string,
    cursor: { createdAt: number; id: string } | null,
  ): void {
    this.memory.setMemoryRetryCursor(canonicalUserId, cursor);
  }

  listRetryableMemorySyncRecords(
    canonicalUserId: string,
    opts?: {
      includeDenied?: boolean;
      limit?: number;
      cursor?: { createdAt: number; id: string };
    },
  ): MemorySyncRecordView[] {
    return this.memory.listRetryableMemorySyncRecords(canonicalUserId, opts);
  }

  getMemorySyncRecordsByIds(canonicalUserId: string, ids: string[]): MemorySyncRecordView[] {
    return this.memory.getMemorySyncRecordsByIds(canonicalUserId, ids);
  }

  searchMemorySyncRecords(
    canonicalUserId: string,
    query: string,
    limit = 30,
  ): MemorySyncRecordView[] {
    return this.memory.searchMemorySyncRecords(canonicalUserId, query, limit);
  }

  markMemoryRecordsErased(ids: string[]): void {
    this.memory.markMemoryRecordsErased(ids);
  }

  getMemorySyncStats(canonicalUserId: string): MemorySyncStats {
    return this.memory.getMemorySyncStats(canonicalUserId);
  }

  getOverviewStats(canonicalUserId: string) {
    return this.traces.getOverviewStats(canonicalUserId);
  }

  insertConfigAuditLog(params: Parameters<TraceRepo["insertConfigAuditLog"]>[0]): ConfigAuditLogRecord {
    return this.traces.insertConfigAuditLog(params);
  }

  listConfigAuditLogs(canonicalUserId: string, limit = 50): ConfigAuditLogRecord[] {
    return this.traces.listConfigAuditLogs(canonicalUserId, limit);
  }
}
