import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { isNoReplyOutput } from "../src/persona/agent.js";
import { splitIntoBubbles } from "../src/persona/bubbles.js";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelRegistry } from "../src/config/models.js";
import { HatoRepository } from "../src/db/repo.js";
import { openDatabase } from "../src/db/client.js";
import { PersonaRuntime } from "../src/persona/agent.js";

test("isNoReplyOutput matches [NO_REPLY] variants with whitespace or backticks", () => {
  assert.equal(isNoReplyOutput("[NO_REPLY]"), true);
  assert.equal(isNoReplyOutput("  `[NO_REPLY]`  "), true);
  assert.equal(isNoReplyOutput("NO_REPLY"), true);
  assert.equal(isNoReplyOutput("正常回复 [NO_REPLY]"), false);
  assert.equal(isNoReplyOutput(""), false);
});

test("Persona limits ticket queries per turn and blocks polling a newly delegated ticket", async () => {
  const root = mkdtempSync(join(tmpdir(), "hato-inspect-"));
  const db = openDatabase(":memory:");
  try {
    const config = createDefaultHatoConfig();
    const faux = fauxProvider({ provider: "test", models: [{ id: "mock" }] });
    const modelPath = join(root, "models.toml");
    writeFileSync(modelPath, '[slots]\npersona="test/mock"\nrouter="test/mock"\nworker="test/mock"\ncurator="test/mock"\n[providers]\n');
    const repo = new HatoRepository(db.db);
    const registry = new ModelRegistry(modelPath, { extraProviders: [faux.provider] });
    const createTicket = (id: string, title: string) => repo.createTicket({
      id, canonicalUserId: "owner", status: "routing", backend: "builtin-pi", briefTitle: title, originChannel: "tg",
    });
    createTicket("t_old", "existing ticket marker");
    const runtime = new PersonaRuntime(
      config,
      registry,
      new ScopedProxyRouter([]),
      repo,
      undefined,
      null,
      "config/hato.toml",
      null,
      {
        delegate: () => {
          createTicket("t_new", "new ticket marker");
          return { ticketId: "t_new", status: "routing" };
        },
      },
    );
    const turn = (id: string) => runtime.handleUserBatch({
      canonicalUserId: "owner", originChannel: "tg", originPlatformUserId: "123",
      platformMsgIds: [id], latestPlatformMsgId: id, combinedText: id, attachments: [],
      firstTimestampMs: Date.now(), lastTimestampMs: Date.now(),
    });
    const inspect = (id: string) => fauxAssistantMessage([fauxToolCall("inspect_tickets", { ticket_id: id })], { stopReason: "toolUse" });
    const results: string[] = [];
    const capture = (ctx: TranscriptContext) => {
      const message = ctx.messages.at(-1);
      assert.equal(message?.role, "toolResult");
      results.push(message.content.map((b) => b.type === "text" ? b.text : "").join(""));
    };
    faux.setResponses([
      () => inspect("t_old"),
      ...Array.from({ length: 3 }, () => (ctx: TranscriptContext) => { capture(ctx); return inspect("t_old"); }),
      (ctx) => { capture(ctx); return fauxAssistantMessage("done"); },
    ]);
    await turn("look up an existing ticket");
    assert.deepEqual(results.map((r) => r.includes("existing ticket marker")), [true, true, true, false]);
    assert.match(results[3]!, /limit/i);
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("delegate", { hint: "test" })], { stopReason: "toolUse" }),
      () => inspect("t_new"),
      (ctx) => { capture(ctx); return inspect("t_old"); },
      (ctx) => { capture(ctx); return fauxAssistantMessage("done"); },
    ]);
    await turn("delegate then check");
    assert.match(results[4]!, /dispatched/i);
    assert.ok(!results[4]!.includes("new ticket marker"));
    assert.ok(results[5]!.includes("existing ticket marker"));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("splitIntoBubbles supports maxPerTurn=0 (unlimited), 1 (single), and N (merge tail)", () => {
  const sample = "第一段\n[SPLIT]\n第二段\n[SPLIT]\n第三段\n[SPLIT]\n第四段\n[SPLIT]\n第五段";
  assert.deepEqual(
    splitIntoBubbles(sample, { enabled: true, maxPerTurn: 0, delimiter: "[SPLIT]" }),
    ["第一段", "第二段", "第三段", "第四段", "第五段"],
  );
  assert.deepEqual(
    splitIntoBubbles(sample, { enabled: true, maxPerTurn: 1, delimiter: "[SPLIT]" }),
    ["第一段\n\n第二段\n\n第三段\n\n第四段\n\n第五段"],
  );
  assert.deepEqual(
    splitIntoBubbles(sample, { enabled: true, maxPerTurn: 3, delimiter: "[SPLIT]" }),
    ["第一段", "第二段", "第三段\n\n第四段\n\n第五段"],
  );
});
