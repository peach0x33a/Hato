import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";

test("HatoRepository persists messages, compaction drafts, and turn traces", () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    repo.ensureOwner({
      canonicalUserId: "owner",
      tgUserId: "12345",
      timezone: "Asia/Shanghai",
      proactiveChannel: "tg",
    });

    const m1 = repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      platformMsgId: "p1",
      role: "user",
      content: "第一句话",
      createdAt: 1000,
    });
    const m2 = repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      platformMsgId: "p2",
      role: "assistant",
      content: "你好呀",
      createdAt: 2000,
    });
    const m3 = repo.appendRawMessage({
      canonicalUserId: "owner",
      channel: "tg",
      platformMsgId: "p3",
      role: "user",
      content: "第三句话",
      createdAt: 3000,
    });

    assert.equal(repo.findMessageByPlatformId("tg", "p1")?.id, m1.id);
    assert.equal(repo.getHotMessages("owner", 0).length, 3);

    repo.saveDraftCompaction({
      canonicalUserId: "owner",
      draftSummary: "前两轮问候",
      draftUntilMsgId: m2.id,
      draftUntilTs: m2.createdAt,
    });

    const beforeCommit = repo.getWorkingMemory("owner");
    assert.equal(beforeCommit.draftSummary, "前两轮问候");
    assert.equal(beforeCommit.compactedUntilTs, 0);

    repo.commitCompaction({
      canonicalUserId: "owner",
      summaryText: "前两轮问候",
      compactedUntilMsgId: m2.id,
      compactedUntilTs: m2.createdAt,
    });

    const afterCommit = repo.getWorkingMemory("owner");
    assert.equal(afterCommit.summaryText, "前两轮问候");
    assert.equal(afterCommit.draftSummary, null);

    const hotAfter = repo.getHotMessages("owner", afterCommit.compactedUntilTs);
    assert.equal(hotAfter.length, 1);
    assert.equal(hotAfter[0]!.id, m3.id);

    repo.insertTurnTrace({
      canonicalUserId: "owner",
      slot: "persona",
      provider: "google-gateway",
      modelId: "gemini-4-hydrogen",
      api: "google-generative-ai",
      inputTokens: 1200,
      outputTokens: 85,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      recalledIds: [],
      timeCardText: "<time>\n现在: 2026-11-16\n</time>",
      toolCalls: [],
      latencyMs: 420,
    });

    const trace = repo.getLatestTurnTrace("owner");
    assert.ok(trace);
    assert.equal(trace.cacheReadTokens, 1000);
    assert.equal(trace.modelId, "gemini-4-hydrogen");
  } finally {
    handle.close();
  }
});

test("searchPastSessions finds old archives, scopes the owner, and preserves literal Unicode substring search", () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    let firstId = "";
    for (let n = 1; n <= 55; n++) {
      repo.appendRawMessage({ canonicalUserId: "owner", role: "user", channel: "tg",
        content: n === 1 ? "CAFÉ 100%_ ŒUVRE 旧照片" : `第 ${n} 次归档 archive`, createdAt: n * 10 });
      const archive = repo.resetWorkingContext("owner", n * 10 + 1);
      if (n === 1) firstId = archive.archivedSessionId!;
    }
    repo.appendRawMessage({ canonicalUserId: "other", role: "user", channel: "web",
      content: "CAFÉ 100%_ ŒUVRE 旧照片", createdAt: 10 });
    repo.resetWorkingContext("other", 12);
    for (const query of ["café 100%_", "œuvre", "旧照片"]) {
      const result = repo.searchPastSessions("owner", { query, limit: 1 });
      assert.equal(result.matches.length, 1);
      assert.equal(result.matches[0]!.sessionId, firstId);
      assert.equal(result.matches[0]!.channel, "tg");
      assert.equal(result.sessions[0]!.canonicalUserId, "owner");
      assert.equal(result.sessions[0]!.id, firstId);
    }
    for (const query of ["归档", ""]) {
      const limited = repo.searchPastSessions("owner", { query, limit: 1.5 });
      assert.equal(limited.sessions.length, 1);
    }
    assert.equal(repo.searchPastSessions("owner", { query: "archive", limit: 1.5 }).matches.length, 1);
    assert.equal(repo.searchPastSessions("owner", { limit: Number.NaN }).sessions.length, 10);
    assert.equal(repo.searchPastSessions("other", { sessionId: firstId }).matches.length, 0);
    assert.equal(repo.searchPastSessions("owner", { query: "归档", limit: 2 }).matches[0]!.createdAt, 550);
  } finally {
    handle.close();
  }
});
