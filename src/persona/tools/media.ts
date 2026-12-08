import { existsSync, readFileSync } from "node:fs";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { convertBufferToModelImage } from "../../gateway/media.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";

const StickerSearchParams = obj({
  query: str({ description: "Keywords describing desired mood, scene, text, or visual content" }),
  emotion: opt(str({ description: "Optional emotion filter (e.g. 开心, 委屈, 吐槽, 贴贴)" })),
  limit: opt(num({ description: "Max results to return (1-10, default 5)" })),
});

const SendStickerParams = obj({
  sticker_id: str({ description: "Sticker ID returned by sticker_search (e.g. stk_...)" }),
  channel: opt(
    oneOf(["current", "tg", "qq"], {
      description: "Target platform: 'current' (default), 'tg' (native sendSticker), or 'qq'",
    }),
  ),
});

const StickerSaveParams = obj({
  path: opt(str({ description: "Local image/sticker file path from context to save and tag" })),
  pack_url: opt(
    str({
      description:
        "Telegram Sticker Pack URL (https://t.me/addstickers/...) or set_name to batch import",
    }),
  ),
  note: opt(str({ description: "Optional context note / user description to aid vision tagging" })),
  source: opt(oneOf(["user_send", "auto_save"])),
});

const StickerCollectParams = obj({
  action: oneOf(["start", "stop", "status"], {
    description: "Start, stop, or inspect batch sticker collection mode for incoming images/stickers",
  }),
});

const NotebookSaveParams = obj({
  summary: str({ description: "Concise summary of what this notebook entry contains" }),
  reason: str({ description: "Why this entry is being saved and when it will be reused" }),
  title: opt(str({ description: "Optional short title for quick scanning" })),
  content: opt(str({ description: "Optional verbatim plain text content to preserve" })),
  image_path: opt(
    str({
      description:
        "Optional local image path (e.g. `(path: ...)` from conversation attachments or generated image) to copy into the notebook",
    }),
  ),
  tags: opt(arr(str({ description: "Optional tags for categorizing or filtering" }))),
});

const NotebookSearchParams = obj({
  query: opt(
    str({
      description:
        "Semantic or keyword query to search the notebook index; omit to list the most recently updated entries",
    }),
  ),
  kind: opt(
    oneOf(["all", "text", "image", "mixed"], {
      description: "Optional filter by entry type: all (default), text, image, or mixed",
    }),
  ),
  limit: opt(num({ description: "Maximum number of entries to return (1-30, default 10)" })),
});

const NotebookReadParams = obj({
  entry_id: str({ description: "Notebook entry ID returned by notebook_search or notebook_save (e.g. nb_...)" }),
});

const NotebookManageParams = obj({
  action: oneOf(["update", "delete"], {
    description: "Whether to update or delete the notebook entry",
  }),
  entry_id: str({ description: "Target notebook entry ID (nb_...)" }),
  title: opt(str({ description: "Updated title" })),
  summary: opt(str({ description: "Updated summary" })),
  reason: opt(str({ description: "Updated reason for keeping this entry" })),
  content: opt(str({ description: "Updated plain text content" })),
  tags: opt(arr(str({ description: "Replacement tag list" }))),
  image_path: opt(str({ description: "New local image path to attach or replace existing image" })),
  remove_image: opt(bool({ description: "Set true when updating to remove the attached image" })),
});

/**
 * Builds sticker library and multimodal notebook tools.
 */
export function buildMediaTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const tools: AgentTool<any>[] = [];

  if (params.onStickerSearch) {
    const searchFn = params.onStickerSearch;
    tools.push({
      name: "sticker_search",
      label: "Search Stickers",
      description:
        "Search the saved sticker library by emotion, context, or visual description, returning matching sticker_ids.",
      parameters: StickerSearchParams,
      async execute(_toolCallId, input) {
        const text = await searchFn({
          query: input.query,
          emotion: input.emotion,
          limit: input.limit,
        });
        return { content: [{ type: "text", text }], details: { ok: true } };
      },
    } satisfies AgentTool<typeof StickerSearchParams>);
  }

  if (params.onSendSticker) {
    const sendStickerFn = params.onSendSticker;
    tools.push({
      name: "send_sticker",
      label: "Send Sticker",
      description:
        "Send a sticker by sticker_id (native sendSticker on TG, image on QQ). Call sticker_search first to get a sticker_id.",
      parameters: SendStickerParams,
      async execute(_toolCallId, input) {
        const res = await sendStickerFn({
          stickerId: input.sticker_id.trim(),
          channel: input.channel,
        });
        return {
          content: [{ type: "text", text: res.message }],
          details: { ok: res.ok, stickerId: input.sticker_id },
        };
      },
    } satisfies AgentTool<typeof SendStickerParams>);
  }

  if (params.onStickerSave) {
    const saveFn = params.onStickerSave;
    tools.push({
      name: "sticker_save",
      label: "Save Sticker",
      description:
        "Save a local image/sticker path or batch-import a Telegram sticker pack (pack_url or set_name) with automatic vision tagging.",
      parameters: StickerSaveParams,
      async execute(_toolCallId, input) {
        const res = await saveFn({
          path: input.path?.trim() || undefined,
          packUrl: input.pack_url?.trim() || undefined,
          note: input.note?.trim() || undefined,
          source: input.source,
        });
        return { content: [{ type: "text", text: res.message }], details: { ok: res.ok } };
      },
    } satisfies AgentTool<typeof StickerSaveParams>);
  }

  if (params.onStickerCollect) {
    const collectFn = params.onStickerCollect;
    tools.push({
      name: "sticker_collect",
      label: "Sticker Batch Collect",
      description:
        "Start, stop, or inspect batch sticker collection mode when the user wants to send multiple stickers/images to save.",
      parameters: StickerCollectParams,
      async execute(_toolCallId, input) {
        const res = await collectFn({ action: input.action });
        return { content: [{ type: "text", text: res.message }], details: { ok: res.ok } };
      },
    } satisfies AgentTool<typeof StickerCollectParams>);
  }

  if (params.onNotebookSave) {
    const saveNbFn = params.onNotebookSave;
    tools.push({
      name: "notebook_save",
      label: "Save to Notebook",
      description:
        "Save reusable plain text and/or an image into Hato's notebook (小本本) with a summary and reason for keeping it, and index it in the notebook memory bank.",
      parameters: NotebookSaveParams,
      async execute(_toolCallId, input) {
        const res = await saveNbFn({
          summary: input.summary,
          reason: input.reason,
          title: input.title,
          content: input.content,
          imagePath: input.image_path,
          tags: input.tags,
        });
        return {
          content: [{ type: "text", text: res.message }],
          details: { ok: res.ok, ...(res.entryId ? { entryId: res.entryId } : {}) },
        };
      },
    } satisfies AgentTool<typeof NotebookSaveParams>);
  }

  if (params.onNotebookSearch) {
    const searchNbFn = params.onNotebookSearch;
    tools.push({
      name: "notebook_search",
      label: "Search Notebook",
      description:
        "Search Hato's notebook (小本本) via its semantic memory index and local fallback, or list recent entries when query is omitted.",
      parameters: NotebookSearchParams,
      async execute(_toolCallId, input) {
        const text = await searchNbFn({
          query: input.query,
          kind: input.kind,
          limit: input.limit,
        });
        return { content: [{ type: "text", text }], details: { ok: true } };
      },
    } satisfies AgentTool<typeof NotebookSearchParams>);
  }

  if (params.onNotebookRead) {
    const readNbFn = params.onNotebookRead;
    tools.push({
      name: "notebook_read",
      label: "Read Notebook Entry",
      description:
        "Read the full verbatim text and/or inspect the stored image of a notebook entry by entry_id. Also returns the local image_path for image_gen or send_file.",
      parameters: NotebookReadParams,
      async execute(_toolCallId, input) {
        const res = await readNbFn({ entryId: input.entry_id.trim() });
        if (!res.ok) {
          return { content: [{ type: "text", text: res.text }], details: { ok: false } };
        }
        const content: (TextContent | ImageContent)[] = [{ type: "text", text: res.text }];
        if (res.imagePath && existsSync(res.imagePath)) {
          try {
            const buffer = readFileSync(res.imagePath);
            const image = await convertBufferToModelImage({ buffer, filePath: res.imagePath });
            if (image) {
              content.push(image);
            }
          } catch {
            // keep text output even if image decode fails
          }
        }
        return {
          content,
          details: { ok: true, entryId: input.entry_id.trim(), hasImage: Boolean(res.imagePath) },
        };
      },
    } satisfies AgentTool<typeof NotebookReadParams>);
  }

  if (params.onNotebookManage) {
    const manageNbFn = params.onNotebookManage;
    tools.push({
      name: "notebook_manage",
      label: "Manage Notebook Entry",
      description:
        "Update or delete an existing notebook entry (小本本) by entry_id and keep its semantic memory index in sync.",
      parameters: NotebookManageParams,
      async execute(_toolCallId, input) {
        const res = await manageNbFn({
          action: input.action,
          entryId: input.entry_id.trim(),
          title: input.title,
          summary: input.summary,
          reason: input.reason,
          content: input.content,
          tags: input.tags,
          imagePath: input.image_path,
          removeImage: input.remove_image,
        });
        return {
          content: [{ type: "text", text: res.message }],
          details: { ok: res.ok, entryId: input.entry_id.trim(), action: input.action },
        };
      },
    } satisfies AgentTool<typeof NotebookManageParams>);
  }

  return tools;
}
