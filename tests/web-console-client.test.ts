import { expect, spyOn, test } from "bun:test";
import { api } from "../web/src/api.js";

function mockFrames(frames: string[] | null) {
  const body = frames && frames.map((frame) => `data: ${frame}\n\n`).join("");
  return spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
}

test("sendChatStream propagates the slash handler error for a valid server error frame", async () => {
  const request = mockFrames([JSON.stringify({ type: "error", message: "reset failed" })]);
  try {
    await expect(api.sendChatStream({ text: "/new" }, (event) => {
      if (event.type === "error") throw new Error(event.message);
    })).rejects.toThrow("reset failed");
  } finally {
    request.mockRestore();
  }
});

test("sendChatStream distinguishes incomplete EOF from done, error and cancellation", async () => {
  const reply = JSON.stringify({ type: "assistant_bubbles", bubbles: ["hello"] });
  for (const frames of [null, [reply]]) {
    const request = mockFrames(frames);
    try {
      await expect(api.sendChatStream({ text: "hello" }, () => {})).rejects.toThrow("连接提前关闭");
    } finally {
      request.mockRestore();
    }
  }

  for (const terminal of ["done", "error", "aborted"]) {
    const request = mockFrames(["invalid JSON", reply, JSON.stringify({ type: terminal })]);
    try {
      const events: string[] = [];
      await api.sendChatStream({ text: "hello" }, (event) => events.push(event.type));
      expect(events).toEqual(["assistant_bubbles", terminal]);
    } finally {
      request.mockRestore();
    }
  }
});
