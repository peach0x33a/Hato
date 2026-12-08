import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import { resolveLlmRetryConfig, validateHatoConfigObject } from "../src/config/app.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { clearRuntimeLogs, getRuntimeLogs } from "../src/utils/logger.js";
import {
  DEFAULT_LLM_RETRY_CONFIG,
  completeSimpleWithRetry,
  formatLlmRetryNotice,
  isRetryableLlmError,
  parseUnsupportedReasoningEffortFallback,
  streamSimpleWithRetry,
  type LlmRetryNotice,
} from "../src/utils/llm-retry.js";

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "google-generative-ai",
    provider: "google",
    model: "gemini-2.5-pro",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

test("isRetryableLlmError classifies 503 UNAVAILABLE and transient errors vs permanent 4xx/aborts", () => {
  const userReported503 =
    '{"error":{"message":"{\\n \\"error\\": {\\n \\"code\\": 503,\\n \\"message\\": \\"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.\\",\\n \\"status\\": \\"UNAVAILABLE\\"\\n }\\n}\\n","code":503,"status":""}}';

  assert.equal(isRetryableLlmError(userReported503), true);
  assert.equal(
    isRetryableLlmError(makeAssistantMessage({ stopReason: "error", errorMessage: userReported503 })),
    true,
  );
  assert.equal(isRetryableLlmError(new Error("429 Too Many Requests")), true);
  assert.equal(isRetryableLlmError(new Error("502 Bad Gateway")), true);
  assert.equal(isRetryableLlmError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);

  assert.equal(isRetryableLlmError(new Error("400 INVALID_ARGUMENT: bad schema")), false);
  assert.equal(isRetryableLlmError(new Error("401 UNAUTHENTICATED")), false);
  assert.equal(isRetryableLlmError(new Error("403 PERMISSION_DENIED")), false);
  assert.equal(isRetryableLlmError(makeAssistantMessage({ stopReason: "aborted", errorMessage: "Request was aborted" })), false);
  assert.equal(isRetryableLlmError(new Error("insufficient_quota")), false);
});

test("streamSimpleWithRetry retries up to 5 times by default and notifies on 3rd failed retry", async () => {
  assert.equal(DEFAULT_LLM_RETRY_CONFIG.maxRetries, 5);
  assert.equal(DEFAULT_LLM_RETRY_CONFIG.notifyAfterRetry, 3);

  let calls = 0;
  const notices: LlmRetryNotice[] = [];
  const sleeps: number[] = [];

  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const partial = makeAssistantMessage();
        s.push({ type: "start", partial });
        if (calls <= 4) {
          const errMsg = makeAssistantMessage({
            stopReason: "error",
            errorMessage: '{"error":{"code":503,"status":"UNAVAILABLE"}}',
          });
          s.push({ type: "error", reason: "error", error: errMsg });
        } else {
          const okMsg = makeAssistantMessage({
            stopReason: "stop",
            content: [{ type: "text", text: "恢复啦" }],
          });
          s.push({ type: "text_start", contentIndex: 0, partial: okMsg });
          s.push({ type: "text_delta", contentIndex: 0, delta: "恢复啦", partial: okMsg });
          s.push({ type: "text_end", contentIndex: 0, content: "恢复啦", partial: okMsg });
          s.push({ type: "done", reason: "stop", message: okMsg });
        }
        s.end();
      });
      return s;
    },
    {
      policy: { initialDelayMs: 10, backoffMultiplier: 2, maxDelayMs: 100, jitter: false },
      onRetryNotice: (notice) => {
        notices.push(notice);
      },
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    },
  );

  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  const finalMsg = await stream.result();

  assert.equal(calls, 5);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.retryNumber, 3);
  assert.equal(notices[0]?.maxRetries, 5);
  assert.ok(formatLlmRetryNotice(notices[0]!).includes("3/5"));
  assert.deepEqual(sleeps, [10, 20, 40, 80]);

  assert.equal(events.filter((e) => e.type === "start").length, 1);
  assert.equal(events.filter((e) => e.type === "error").length, 0);
  assert.equal(finalMsg.stopReason, "stop");
  assert.equal(finalMsg.content[0]?.type === "text" ? finalMsg.content[0].text : "", "恢复啦");
});

test("streamSimpleWithRetry exhausts 5 retries and surfaces final error", async () => {
  let calls = 0;
  const notices: LlmRetryNotice[] = [];

  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({ type: "start", partial: makeAssistantMessage() });
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({
            stopReason: "error",
            errorMessage: '{"error":{"code":503,"status":"UNAVAILABLE"}}',
          }),
        });
        s.end();
      });
      return s;
    },
    {
      policy: { initialDelayMs: 1, jitter: false },
      onRetryNotice: (n) => {
        notices.push(n);
      },
      sleepFn: async () => {},
    },
  );

  const finalMsg = await stream.result();
  assert.equal(calls, 6); // 1 initial + 5 retries
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.retryNumber, 3);
  assert.equal(finalMsg.stopReason, "error");
  assert.ok(finalMsg.errorMessage?.includes("503"));
});

test("streamSimpleWithRetry fails fast on non-retryable 400 error and stops on abort", async () => {
  let badReqCalls = 0;
  const badStream = streamSimpleWithRetry(
    () => {
      badReqCalls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({ stopReason: "error", errorMessage: "400 INVALID_ARGUMENT" }),
        });
        s.end();
      });
      return s;
    },
    { sleepFn: async () => {} },
  );
  const badResult = await badStream.result();
  assert.equal(badReqCalls, 1);
  assert.equal(badResult.stopReason, "error");

  const ac = new AbortController();
  let abortedCalls = 0;
  const abortedStream = streamSimpleWithRetry(
    () => {
      abortedCalls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({ stopReason: "error", errorMessage: "503 UNAVAILABLE" }),
        });
        s.end();
      });
      return s;
    },
    {
      signal: ac.signal,
      sleepFn: async () => {
        ac.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    },
  );
  const abortedResult = await abortedStream.result();
  assert.equal(abortedCalls, 1);
  assert.equal(abortedResult.stopReason, "aborted");
});

test("completeSimpleWithRetry retries transient assistant errors", async () => {
  let calls = 0;
  const res = await completeSimpleWithRetry(
    async () => {
      calls++;
      if (calls < 3) {
        return makeAssistantMessage({ stopReason: "error", errorMessage: "503 UNAVAILABLE" });
      }
      return makeAssistantMessage({ stopReason: "stop", content: [{ type: "text", text: "ok" }] });
    },
    { sleepFn: async () => {} },
  );
  assert.equal(calls, 3);
  assert.equal(res.stopReason, "stop");
});

test("resolveLlmRetryConfig returns 5 retries / notify 3 by default and respects config overrides", () => {
  const cfg = createDefaultHatoConfig();
  assert.ok(validateHatoConfigObject(cfg));
  assert.deepEqual(resolveLlmRetryConfig(cfg), DEFAULT_LLM_RETRY_CONFIG);

  const custom = {
    ...cfg,
    llm_retry: {
      max_retries: 7,
      notify_after_retry: 4,
    },
  };
  assert.ok(validateHatoConfigObject(custom));
  const resolved = resolveLlmRetryConfig(custom);
  assert.equal(resolved.maxRetries, 7);
  assert.equal(resolved.notifyAfterRetry, 4);
  assert.equal(resolved.initialDelayMs, DEFAULT_LLM_RETRY_CONFIG.initialDelayMs);
});

test("streamSimpleWithRetry retries ECONNRESET/503 after thinking_delta and text_start before visible text without leaking duplicate thinking", async () => {
  let calls = 0;

  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const partial = makeAssistantMessage();
        s.push({ type: "start", partial });
        if (calls === 1) {
          s.push({ type: "thinking_start", contentIndex: 0, partial });
          s.push({ type: "thinking_delta", contentIndex: 0, delta: "stale thinking", partial });
          s.push({ type: "thinking_end", contentIndex: 0, content: "stale thinking", partial });
          s.push({ type: "text_start", contentIndex: 1, partial });
          s.push({ type: "text_delta", contentIndex: 1, delta: "", partial });
          s.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage({
              stopReason: "error",
              errorMessage: "ECONNRESET: The socket connection was closed unexpectedly.",
            }),
          });
        } else {
          const okMsg = makeAssistantMessage({
            stopReason: "stop",
            content: [
              { type: "thinking", thinking: "fresh thinking" },
              { type: "text", text: "最终回答" },
            ],
          });
          s.push({ type: "thinking_start", contentIndex: 0, partial: okMsg });
          s.push({ type: "thinking_delta", contentIndex: 0, delta: "fresh thinking", partial: okMsg });
          s.push({ type: "thinking_end", contentIndex: 0, content: "fresh thinking", partial: okMsg });
          s.push({ type: "text_start", contentIndex: 1, partial: okMsg });
          s.push({ type: "text_delta", contentIndex: 1, delta: "最终回答", partial: okMsg });
          s.push({ type: "text_end", contentIndex: 1, content: "最终回答", partial: okMsg });
          s.push({ type: "done", reason: "stop", message: okMsg });
        }
        s.end();
      });
      return s;
    },
    {
      policy: { initialDelayMs: 1, jitter: false },
      sleepFn: async () => {},
    },
  );

  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  const finalMsg = await stream.result();

  assert.equal(calls, 2);
  assert.equal(finalMsg.stopReason, "stop");
  const thinkingDeltas = events
    .filter((e): e is Extract<AssistantMessageEvent, { type: "thinking_delta" }> => e.type === "thinking_delta")
    .map((e) => e.delta);
  assert.deepEqual(thinkingDeltas, ["fresh thinking"]);
  const textBlock = finalMsg.content.find((b) => b.type === "text");
  assert.equal(textBlock?.type === "text" ? textBlock.text : "", "最终回答");
});

test("streamSimpleWithRetry retries pre-content Incomplete JSON segment errors during thinking", async () => {
  let calls = 0;
  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const partial = makeAssistantMessage();
        s.push({ type: "start", partial });
        if (calls === 1) {
          s.push({ type: "thinking_start", contentIndex: 0, partial });
          s.push({ type: "thinking_delta", contentIndex: 0, delta: "draft", partial });
          s.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage({
              stopReason: "error",
              errorMessage: "Error: Incomplete JSON segment at the end",
            }),
          });
        } else {
          const okMsg = makeAssistantMessage({
            stopReason: "stop",
            content: [{ type: "text", text: "恢复成功" }],
          });
          s.push({ type: "text_start", contentIndex: 0, partial: okMsg });
          s.push({ type: "text_delta", contentIndex: 0, delta: "恢复成功", partial: okMsg });
          s.push({ type: "text_end", contentIndex: 0, content: "恢复成功", partial: okMsg });
          s.push({ type: "done", reason: "stop", message: okMsg });
        }
        s.end();
      });
      return s;
    },
    {
      policy: { initialDelayMs: 1, jitter: false },
      sleepFn: async () => {},
    },
  );

  for await (const _ev of stream) {
    // drain
  }
  const finalMsg = await stream.result();
  assert.equal(calls, 2);
  assert.equal(finalMsg.stopReason, "stop");
  const textBlock = finalMsg.content.find((b) => b.type === "text");
  assert.equal(textBlock?.type === "text" ? textBlock.text : "", "恢复成功");
});

test("streamSimpleWithRetry logs non-retryable errors to runtime ERR logs but does not log aborted stops", async () => {
  clearRuntimeLogs();
  const fakeModel = {
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    api: "openai-completions",
    provider: "custom-relay",
    baseUrl: "https://relay.example.com/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
  } as Parameters<typeof streamSimpleWithRetry>[1] extends { model?: infer M } ? NonNullable<M> : never;

  const failedStream = streamSimpleWithRetry(
    () => {
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({
            stopReason: "error",
            errorMessage: "422 Input tag 'developer' does not match",
          }),
        });
        s.end();
      });
      return s;
    },
    {
      model: fakeModel,
      slot: "PERSONA",
      sleepFn: async () => {},
    },
  );
  const res = await failedStream.result();
  assert.equal(res.stopReason, "error");

  const errLogs = getRuntimeLogs({ category: "ERR", scope: "LLM" });
  assert.equal(errLogs.length, 1);
  assert.ok(errLogs[0]?.message.includes("[PERSONA]"));
  assert.ok(errLogs[0]?.message.includes("custom-relay/glm-5.3-flash"));
  assert.ok(errLogs[0]?.message.includes("422 Input tag 'developer'"));

  // Aborted stops must NOT produce ERR logs
  clearRuntimeLogs();
  const ac = new AbortController();
  ac.abort();
  const abortedStream = streamSimpleWithRetry(
    () => createAssistantMessageEventStream(),
    {
      model: fakeModel,
      slot: "PERSONA",
      signal: ac.signal,
    },
  );
  const abortedRes = await abortedStream.result();
  assert.equal(abortedRes.stopReason, "aborted");
  assert.equal(getRuntimeLogs({ category: "ERR", scope: "LLM" }).length, 0);
});

test("streamSimpleWithRetry retries mid-stream server_error after text_delta without leaking partial text", async () => {
  let calls = 0;
  let firstDeltaCalls = 0;

  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const partial = makeAssistantMessage();
        s.push({ type: "start", partial });
        if (calls === 1) {
          s.push({ type: "text_start", contentIndex: 0, partial });
          s.push({ type: "text_delta", contentIndex: 0, delta: "被审核挡了一下，", partial });
          s.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage({
              stopReason: "error",
              errorMessage:
                "upstream stream error: cc stream error: map[message:Internal server error. Please retry your request. type:server_error]",
            }),
          });
        } else {
          const okMsg = makeAssistantMessage({
            stopReason: "stop",
            content: [{ type: "text", text: "重新帮你画好啦～" }],
          });
          s.push({ type: "text_start", contentIndex: 0, partial: okMsg });
          s.push({ type: "text_delta", contentIndex: 0, delta: "重新帮你画好啦～", partial: okMsg });
          s.push({ type: "text_end", contentIndex: 0, content: "重新帮你画好啦～", partial: okMsg });
          s.push({ type: "done", reason: "stop", message: okMsg });
        }
        s.end();
      });
      return s;
    },
    {
      policy: { initialDelayMs: 1, jitter: false },
      onFirstDelta: () => {
        firstDeltaCalls++;
      },
      sleepFn: async () => {},
    },
  );

  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  const finalMsg = await stream.result();

  assert.equal(calls, 2);
  assert.equal(firstDeltaCalls, 2);
  assert.equal(finalMsg.stopReason, "stop");
  const textDeltas = events
    .filter((e): e is Extract<AssistantMessageEvent, { type: "text_delta" }> => e.type === "text_delta")
    .map((e) => e.delta);
  assert.deepEqual(textDeltas, ["重新帮你画好啦～"]);
  assert.equal(events.filter((e) => e.type === "error").length, 0);
});

test("streamSimpleWithRetry logs ERR and surfaces final error when mid-stream errors exhaust maxRetries", async () => {
  clearRuntimeLogs();
  let calls = 0;

  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const partial = makeAssistantMessage();
        s.push({ type: "start", partial });
        s.push({ type: "text_start", contentIndex: 0, partial });
        s.push({ type: "text_delta", contentIndex: 0, delta: "半截内容", partial });
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({
            stopReason: "error",
            errorMessage:
              "upstream stream error: cc stream error: map[message:Internal server error. Please retry your request. type:server_error]",
          }),
        });
        s.end();
      });
      return s;
    },
    {
      policy: { maxRetries: 2, initialDelayMs: 1, jitter: false },
      slot: "PERSONA",
      sleepFn: async () => {},
    },
  );

  const finalMsg = await stream.result();
  assert.equal(calls, 3); // 1 initial + 2 retries
  assert.equal(finalMsg.stopReason, "error");
  assert.ok(finalMsg.errorMessage?.includes("Internal server error"));

  const errLogs = getRuntimeLogs({ category: "ERR", scope: "LLM" });
  assert.equal(errLogs.length, 1);
  assert.ok(errLogs[0]?.message.includes("[PERSONA]"));
});

test("streamSimpleWithRetry emits live onFirstDelta/onAttemptDelta while paused and resets on retry without leaking partial text or tool calls", async () => {
  let calls = 0;
  let firstDeltaAt = 0;
  let attemptDeltas: string[] = [];
  let resets = 0;
  let releaseDone!: () => void;
  const pausedUntilDone = new Promise<void>((resolve) => {
    releaseDone = resolve;
  });
  let firstDeltaArrived!: () => void;
  const waitFirstDelta = new Promise<void>((resolve) => {
    firstDeltaArrived = resolve;
  });

  const stream = streamSimpleWithRetry(
    () => {
      calls++;
      const s = createAssistantMessageEventStream();
      void (async () => {
        const partial = makeAssistantMessage();
        s.push({ type: "start", partial });
        if (calls === 1) {
          s.push({ type: "text_start", contentIndex: 0, partial });
          s.push({ type: "text_delta", contentIndex: 0, delta: "stale-partial-", partial });
          s.push({
            type: "toolcall_start",
            contentIndex: 1,
            partial,
          });
          s.push({
            type: "toolcall_delta",
            contentIndex: 1,
            delta: "{\"x\":1}",
            partial,
          });
          s.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage({
              stopReason: "error",
              errorMessage: "503 Service Unavailable",
            }),
          });
          s.end();
          return;
        }

        const okMsg = makeAssistantMessage({
          stopReason: "stop",
          content: [
            { type: "text", text: "clean-final" },
            { type: "toolCall", id: "tc_ok", name: "finish_task", arguments: { ok: true } },
          ],
        });
        s.push({ type: "text_start", contentIndex: 0, partial: okMsg });
        s.push({ type: "text_delta", contentIndex: 0, delta: "clean-final", partial: okMsg });
        // Pause before emitting done to verify live callbacks fire before completion
        await pausedUntilDone;
        s.push({ type: "text_end", contentIndex: 0, content: "clean-final", partial: okMsg });
        s.push({ type: "toolcall_start", contentIndex: 1, partial: okMsg });
        s.push({
          type: "toolcall_end",
          contentIndex: 1,
          toolCall: { type: "toolCall", id: "tc_ok", name: "finish_task", arguments: { ok: true } },
          partial: okMsg,
        });
        s.push({ type: "done", reason: "stop", message: okMsg });
        s.end();
      })();
      return s;
    },
    {
      policy: { initialDelayMs: 1, jitter: false },
      onFirstDelta: () => {
        firstDeltaAt++;
      },
      onAttemptDelta: ({ event }) => {
        if (event.type === "text_delta") {
          attemptDeltas.push(event.delta);
          if (event.delta === "clean-final") {
            firstDeltaArrived();
          }
        }
      },
      onAttemptReset: () => {
        resets++;
        attemptDeltas = [];
      },
      sleepFn: async () => {},
    },
  );

  await waitFirstDelta;
  // Assert WHILE PAUSED before `done` is emitted:
  assert.equal(resets, 1);
  assert.equal(firstDeltaAt, 2);
  assert.deepEqual(attemptDeltas, ["clean-final"]);

  releaseDone();
  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  const finalMsg = await stream.result();
  assert.equal(finalMsg.stopReason, "stop");
  const committedText = events
    .filter((e): e is Extract<AssistantMessageEvent, { type: "text_delta" }> => e.type === "text_delta")
    .map((e) => e.delta)
    .join("");
  assert.equal(committedText, "clean-final");
  const committedToolEnds = events.filter((e) => e.type === "toolcall_end");
  assert.equal(committedToolEnds.length, 1);
});

test("streamSimpleWithRetry aborts immediately while inner stream is open and during retry sleep without incrementing retry count", async () => {
  const openAc = new AbortController();
  let openAttempts = 0;
  const openStream = streamSimpleWithRetry(
    () => {
      openAttempts++;
      const s = createAssistantMessageEventStream();
      // Never ends on its own; relies on signal abort racing
      return s;
    },
    {
      signal: openAc.signal,
      policy: { maxRetries: 3, initialDelayMs: 5000, jitter: false },
    },
  );
  const startOpen = Date.now();
  setTimeout(() => openAc.abort(), 25);
  const openResult = await openStream.result();
  assert.equal(openResult.stopReason, "aborted");
  assert.equal(openAttempts, 1);
  assert.ok(Date.now() - startOpen < 1000);

  const sleepAc = new AbortController();
  let sleepAttempts = 0;
  let resets = 0;
  const sleepStream = streamSimpleWithRetry(
    () => {
      sleepAttempts++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({ stopReason: "error", errorMessage: "503 UNAVAILABLE" }),
        });
        s.end();
      });
      return s;
    },
    {
      signal: sleepAc.signal,
      policy: { maxRetries: 3, initialDelayMs: 5000, jitter: false },
      onAttemptReset: () => {
        resets++;
        setTimeout(() => sleepAc.abort(), 20);
      },
    },
  );
  const startSleep = Date.now();
  const sleepResult = await sleepStream.result();
  assert.equal(sleepResult.stopReason, "aborted");
  assert.equal(resets, 1);
  assert.equal(sleepAttempts, 1);
  assert.ok(Date.now() - startSleep < 1000);
});

test("parseUnsupportedReasoningEffortFallback computes safe fallback level and streamSimpleWithRetry retries once", async () => {
  const errMediumToLow =
    '400 {"error":{"message":"reasoning_effort \\"medium\\" is not supported by model \\"deepseek/deepseek-v4.1-flash\\" (supported: off, low, high, max)"}}';
  assert.deepEqual(parseUnsupportedReasoningEffortFallback(errMediumToLow), {
    unsupported: "medium",
    supported: ["off", "low", "high", "max"],
    fallback: "low",
  });

  const errHighOnly = '400 reasoning_effort "minimal" is not supported (supported: off, high, max)';
  assert.deepEqual(parseUnsupportedReasoningEffortFallback(errHighOnly), {
    unsupported: "minimal",
    supported: ["off", "high", "max"],
    fallback: "high",
  });

  const errOffOnly = '400 reasoning_effort "low" is not supported (supported: off)';
  assert.deepEqual(parseUnsupportedReasoningEffortFallback(errOffOnly), {
    unsupported: "low",
    supported: ["off"],
    fallback: "off",
  });

  assert.equal(parseUnsupportedReasoningEffortFallback("400 invalid JSON body"), null);

  // Successful single-shot fallback retry
  let currentLevel = "medium";
  let attempts = 0;
  let resets = 0;
  const okStream = streamSimpleWithRetry(
    () => {
      attempts++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (currentLevel === "medium") {
          s.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage({ stopReason: "error", errorMessage: errMediumToLow }),
          });
          s.end();
        } else {
          const msg = makeAssistantMessage({
            stopReason: "stop",
            content: [{ type: "text", text: `ok:${currentLevel}` }],
          });
          s.push({ type: "done", reason: "stop", message: msg });
          s.end();
        }
      });
      return s;
    },
    {
      policy: { maxRetries: 0 },
      onAttemptReset: () => {
        resets++;
      },
      onReasoningFallback: (fallbackLevel) => {
        currentLevel = fallbackLevel;
        return true;
      },
    },
  );
  const okRes = await okStream.result();
  assert.equal(attempts, 2);
  assert.equal(resets, 1);
  assert.equal(currentLevel, "low");
  assert.equal(okRes.stopReason, "stop");

  // Second unsupported error does NOT loop infinitely
  let loopAttempts = 0;
  const failStream = streamSimpleWithRetry(
    () => {
      loopAttempts++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({
          type: "error",
          reason: "error",
          error: makeAssistantMessage({ stopReason: "error", errorMessage: errMediumToLow }),
        });
        s.end();
      });
      return s;
    },
    {
      policy: { maxRetries: 2, initialDelayMs: 1 },
      onReasoningFallback: () => true,
      sleepFn: async () => {},
    },
  );
  const failRes = await failStream.result();
  assert.equal(loopAttempts, 2);
  assert.equal(failRes.stopReason, "error");
});
