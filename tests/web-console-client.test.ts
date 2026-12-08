import { expect, spyOn, test } from "bun:test";
import { api } from "../web/src/api.js";
import { mergeStoredWithLocalImages, type ChatItemLike } from "../web/src/components/console/chat-merge.js";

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

test("mergeStoredWithLocalImages never leaks server-backed images across adjacent text messages", () => {
  const baseTs = 1_700_000_000_000;
  const serverSnapshot: ChatItemLike[] = [
    {
      id: "msg_1",
      role: "user",
      bubbles: ["看看这张图"],
      images: ["/api/chat/media?msgId=msg_1&index=0&token=abc"],
      createdAt: baseTs,
    },
    {
      id: "msg_2",
      role: "user",
      bubbles: ["😊"],
      createdAt: baseTs + 10_000,
    },
    {
      id: "msg_3",
      role: "user",
      bubbles: ["再发一句话"],
      createdAt: baseTs + 20_000,
    },
  ];

  // Repeated ticket polls must not copy msg_1's server media URL onto msg_2 or msg_3
  const afterPoll1 = mergeStoredWithLocalImages(
    serverSnapshot.map((m) => ({ ...m, images: m.images ? [...m.images] : undefined })),
    serverSnapshot,
  );
  const afterPoll2 = mergeStoredWithLocalImages(
    serverSnapshot.map((m) => ({ ...m, images: m.images ? [...m.images] : undefined })),
    afterPoll1,
  );

  expect(afterPoll1[0]?.images).toEqual(["/api/chat/media?msgId=msg_1&index=0&token=abc"]);
  expect(afterPoll1[1]?.images).toBeUndefined();
  expect(afterPoll1[2]?.images).toBeUndefined();
  expect(afterPoll2[1]?.images).toBeUndefined();
  expect(afterPoll2[2]?.images).toBeUndefined();
});

test("mergeStoredWithLocalImages consumes optimistic local-user images once server media arrives", () => {
  const baseTs = 1_700_000_000_000;
  const prev: ChatItemLike[] = [
    {
      id: "local-user-1",
      role: "user",
      bubbles: ["[图片消息]"],
      images: ["data:image/png;base64,AAAA"],
      createdAt: baseTs,
    },
    {
      id: "msg_prev",
      role: "user",
      bubbles: ["刚才那张"],
      createdAt: baseTs + 1_000,
    },
  ];
  const next: ChatItemLike[] = [
    {
      id: "msg_prev",
      role: "user",
      bubbles: ["刚才那张"],
      createdAt: baseTs + 1_000,
    },
    {
      id: "msg_uploaded",
      role: "user",
      bubbles: ["[image]"],
      images: ["/api/chat/media?msgId=msg_uploaded&index=0&token=xyz"],
      createdAt: baseTs + 500,
    },
    {
      id: "msg_emoji",
      role: "user",
      bubbles: ["😊"],
      createdAt: baseTs + 2_000,
    },
  ];

  const merged = mergeStoredWithLocalImages(next, prev);
  expect(merged[0]?.images).toBeUndefined();
  expect(merged[1]?.images).toEqual(["/api/chat/media?msgId=msg_uploaded&index=0&token=xyz"]);
  expect(merged[2]?.images).toBeUndefined();
});

test("mergeStoredWithLocalImages keeps ephemeral assistant data: image bound strictly to its matched message", () => {
  const baseTs = 1_700_000_000_000;
  const prev: ChatItemLike[] = [
    {
      id: "local-assistant-1",
      role: "assistant",
      bubbles: ["给你看图"],
      images: ["data:image/png;base64,EPHEMERAL"],
      createdAt: baseTs,
    },
    {
      id: "msg_other_a",
      role: "assistant",
      bubbles: ["之前的回复"],
      createdAt: baseTs - 5_000,
    },
  ];
  const nextFirst: ChatItemLike[] = [
    {
      id: "msg_other_a",
      role: "assistant",
      bubbles: ["之前的回复"],
      createdAt: baseTs - 5_000,
    },
    {
      id: "msg_a_1",
      role: "assistant",
      bubbles: ["给你看图"],
      createdAt: baseTs + 400,
    },
    {
      id: "msg_a_2",
      role: "assistant",
      bubbles: ["后续文字"],
      createdAt: baseTs + 2_000,
    },
  ];

  const merged1 = mergeStoredWithLocalImages(nextFirst, prev);
  expect(merged1[0]?.images).toBeUndefined();
  expect(merged1[1]?.images).toEqual(["data:image/png;base64,EPHEMERAL"]);
  expect(merged1[2]?.images).toBeUndefined();

  // Subsequent history poll should preserve the data: image ONLY on msg_a_1 and never leak to msg_a_2
  const nextSecond = nextFirst.map((m) => ({ ...m }));
  const merged2 = mergeStoredWithLocalImages(nextSecond, merged1);
  expect(merged2[0]?.images).toBeUndefined();
  expect(merged2[1]?.images).toEqual(["data:image/png;base64,EPHEMERAL"]);
  expect(merged2[2]?.images).toBeUndefined();
});
