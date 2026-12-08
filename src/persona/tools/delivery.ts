import { readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { convertBufferToModelImage } from "../../gateway/media.js";
import { authorizePersonaFilePath } from "../../utils/sensitive-path.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";

const MAX_ARTIFACT_READ_BYTES = 20 * 1024 * 1024;

const ReadArtifactParams = obj({
  path: str({ description: "Artifact file path from ticket output or inspect_tickets" }),
  max_chars: opt(num({ description: "Optional max characters for text artifacts (default 24000)" })),
});

const SendFileParams = obj({
  path: str({ description: "Local file path to send to the user" }),
  caption: opt(str({ description: "Optional short caption for the file" })),
  channel: opt(
    oneOf(["current", "tg", "qq"], {
      description:
        "Target platform: 'current' (default, reply in current chat), 'tg' (Telegram), or 'qq' (QQ).",
    }),
  ),
});

const SendMessageParams = obj({
  channel: oneOf(["tg", "qq", "web"], {
    description: "Target platform to send the message to: 'tg', 'qq', or 'web'.",
  }),
  text: opt(str({ description: "Optional text message to deliver to the target platform" })),
  file_path: opt(str({ description: "Optional local file or image path to deliver to the target platform" })),
  caption: opt(str({ description: "Optional short caption when sending file_path" })),
});

const RenderMarkdownImageParams = obj({
  markdown: str({ description: "Markdown text to render into a PNG image" }),
  theme: opt(oneOf(["light", "dark"], { description: "Color theme: light (default) or dark" })),
  caption: opt(str({ description: "Optional short caption sent alongside the image" })),
});

const BotProfileParams = obj({
  platform: oneOf(["tg", "qq"], { description: "Target bot platform: 'tg' or 'qq'" }),
  action: oneOf(["inspect", "update", "remove_avatar"], {
    description: "'inspect' to view current bot profile, 'update' to change name/description/avatar, 'remove_avatar' to clear avatar",
  }),
  name: opt(str({ description: "New bot display name (up to 64 chars)" })),
  description: opt(str({ description: "New bot description (about/intro text)" })),
  short_description: opt(str({ description: "New short description shown on profile page" })),
  avatar_path: opt(str({ description: "Local image file path (.jpg/.png/.webp) to set as bot avatar" })),
});

type AuthorizedOutboundFileResult =
  | { ok: true; resolved: string }
  | {
      ok: false;
      result: {
        content: TextContent[];
        details: Record<string, unknown>;
      };
    };

async function authorizeOutboundFile(
  params: PersonaReadOnlyToolsParams,
  opts: {
    rawPath: string;
    channel: "current" | "tg" | "qq" | "web";
    caption?: string;
    text?: string;
    includeChannelInDeniedDetails?: boolean;
  },
): Promise<AuthorizedOutboundFileResult> {
  const auth = authorizePersonaFilePath({
    rawPath: opts.rawPath,
    hatoConfig: params.getHatoConfig(),
    repo: params.repo,
    canonicalUserId: params.canonicalUserId,
    action: "send",
    allowEnvConfirm: true,
  });
  if (auth.ok) {
    return { ok: true, resolved: auth.resolved };
  }

  if (auth.reason === "sensitive_env_confirm") {
    if (!params.onRequestSensitiveFileConfirm) {
      return {
        ok: false,
        result: {
          content: [{ type: "text", text: auth.message }],
          details: {
            ok: false,
            requiresConfirm: true,
            ...(opts.includeChannelInDeniedDetails ? { channel: opts.channel } : {}),
            path: auth.resolved,
          },
        },
      };
    }
    const confirmRes = await params.onRequestSensitiveFileConfirm({
      channel: opts.channel,
      path: auth.resolved,
      caption: opts.caption,
      ...(opts.text !== undefined ? { text: opts.text } : {}),
    });
    return {
      ok: false,
      result: {
        content: [{ type: "text", text: confirmRes.message }],
        details: {
          ok: confirmRes.ok,
          requiresConfirm: true,
          ticketId: confirmRes.ticketId,
          path: auth.resolved,
          channel: opts.channel,
        },
      },
    };
  }

  return {
    ok: false,
    result: {
      content: [{ type: "text", text: auth.message }],
      details: {
        ok: false,
        ...(opts.includeChannelInDeniedDetails ? { channel: opts.channel } : {}),
        path: auth.resolved,
      },
    },
  };
}

/**
 * Builds artifact inspection and user-facing delivery/rendering/profile tools.
 */
export function buildDeliveryTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const readArtifactTool: AgentTool<typeof ReadArtifactParams> = {
    name: "read_artifact",
    label: "Read Worker Artifact",
    description:
      "Read a worker-delivered text/code/report artifact or inspect a generated/inbound/notebook image or file by path.",
    parameters: ReadArtifactParams,
    async execute(_toolCallId, input) {
      const auth = authorizePersonaFilePath({
        rawPath: input.path,
        hatoConfig: params.getHatoConfig(),
        repo: params.repo,
        canonicalUserId: params.canonicalUserId,
        action: "read",
      });
      if (!auth.ok) {
        return {
          content: [{ type: "text", text: auth.message }],
          details: { ok: false, path: auth.resolved },
        };
      }
      const { resolved, realTarget } = auth;
      const stat = statSync(realTarget);
      if (stat.size > MAX_ARTIFACT_READ_BYTES) {
        return {
          content: [
            {
              type: "text",
              text: `产物文件过大 (${stat.size} bytes)，超出安全读取上限 (${MAX_ARTIFACT_READ_BYTES} bytes): ${resolved}`,
            },
          ],
          details: { ok: false, path: resolved, bytes: stat.size },
        };
      }
      const buffer = readFileSync(realTarget);
      const ext = extname(resolved).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
        const image = await convertBufferToModelImage({ buffer, filePath: resolved });
        if (image) {
          const content: (TextContent | ImageContent)[] = [
            { type: "text", text: `已读取图片产物: ${basename(resolved)} (${resolved}, ${buffer.length} bytes)` },
            image,
          ];
          return {
            content,
            details: { ok: true, path: resolved, kind: "image", bytes: buffer.length },
          };
        }
      }
      if (buffer.subarray(0, 4096).includes(0)) {
        return {
          content: [
            {
              type: "text",
              text: `二进制产物文件: ${basename(resolved)} (${resolved}, ${buffer.length} bytes)，无法以纯文本展开。`,
            },
          ],
          details: { ok: true, path: resolved, kind: "binary", bytes: buffer.length },
        };
      }
      const maxChars = Math.min(Math.max(Number(input.max_chars) || 24_000, 500), 60_000);
      const rawText = buffer.toString("utf8");
      const text =
        rawText.length > maxChars
          ? `${rawText.slice(0, maxChars)}\n\n... [已截断，共 ${rawText.length} 字符]`
          : rawText;
      return {
        content: [{ type: "text", text: `[产物: ${basename(resolved)} (${resolved})]\n${text}` }],
        details: { ok: true, path: resolved, kind: "text", chars: rawText.length },
      };
    },
  };

  const tools: AgentTool<any>[] = [readArtifactTool];

  if (params.onSendFile) {
    const sendFileFn = params.onSendFile;
    tools.push({
      name: "send_file",
      label: "Send File",
      description:
        "Send a local file to the current chat or a target channel (tg / qq). Call when the user requests a file or when delivering a generated artifact. If you provide a caption, do not repeat the same wording in your follow-up chat bubbles.",
      parameters: SendFileParams,
      async execute(_toolCallId, input) {
        try {
          const checked = await authorizeOutboundFile(params, {
            rawPath: input.path,
            channel: input.channel ?? "current",
            caption: input.caption,
          });
          if (!checked.ok) {
            return checked.result;
          }
          const res = await sendFileFn({
            path: checked.resolved,
            caption: input.caption,
            channel: input.channel,
          });
          return {
            content: [{ type: "text", text: res.message }],
            details: { ok: res.ok, path: checked.resolved, channel: input.channel ?? "current" },
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `发送文件失败: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            details: { ok: false, path: resolve(input.path.trim() || ".") },
          };
        }
      },
    } satisfies AgentTool<typeof SendFileParams>);
  }

  if (params.onSendMessage) {
    const sendMessageFn = params.onSendMessage;
    tools.push({
      name: "send_message",
      label: "Send Cross-Channel Message",
      description:
        "Send a text message and/or local file (image, attachment) to a target channel (tg, qq, or web), useful for cross-platform delivery.",
      parameters: SendMessageParams,
      async execute(_toolCallId, input) {
        const text = input.text?.trim() || undefined;
        const rawFile = input.file_path?.trim();
        let resolvedFile: string | undefined;
        if (rawFile) {
          const checked = await authorizeOutboundFile(params, {
            rawPath: rawFile,
            channel: input.channel,
            caption: input.caption?.trim() || undefined,
            text,
            includeChannelInDeniedDetails: true,
          });
          if (!checked.ok) {
            return checked.result;
          }
          resolvedFile = checked.resolved;
        }
        if (!text && !resolvedFile) {
          return {
            content: [{ type: "text", text: "请至少提供 text 或 file_path 中的一项。" }],
            details: { ok: false, channel: input.channel },
          };
        }
        try {
          const res = await sendMessageFn({
            channel: input.channel,
            text,
            filePath: resolvedFile,
            caption: input.caption?.trim() || undefined,
          });
          return {
            content: [{ type: "text", text: res.message }],
            details: { ok: res.ok, channel: input.channel, path: resolvedFile },
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `跨平台发送失败: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            details: { ok: false, channel: input.channel, path: resolvedFile },
          };
        }
      },
    } satisfies AgentTool<typeof SendMessageParams>);
  }

  if (params.onBotProfile) {
    const botProfileFn = params.onBotProfile;
    tools.push({
      name: "bot_profile",
      label: "Bot Profile",
      description:
        "Inspect or update the Telegram / QQ bot profile (name, description, short description, avatar). Confirm intent before modifying.",
      parameters: BotProfileParams,
      async execute(_toolCallId, input) {
        const res = await botProfileFn({
          platform: input.platform,
          action: input.action,
          name: input.name,
          description: input.description,
          shortDescription: input.short_description,
          avatarPath: input.avatar_path,
        });
        return {
          content: [{ type: "text", text: res.message }],
          details: { ok: res.ok, ...(res.details ?? {}) },
        };
      },
    } satisfies AgentTool<typeof BotProfileParams>);
  }

  if (params.onRenderMarkdownImage) {
    const renderFn = params.onRenderMarkdownImage;
    tools.push({
      name: "render_markdown_image",
      label: "Render Markdown Image",
      description:
        "Render Markdown (headings, lists, tables, code blocks, quotes) into a PNG image and send it to the user. Use only when the user asks for an image or when a complex table/code card is clearer visually; do not resend the full Markdown text after sending the image.",
      parameters: RenderMarkdownImageParams,
      async execute(_toolCallId, input) {
        const res = await renderFn({
          markdown: input.markdown,
          theme: input.theme,
          caption: input.caption,
        });
        return {
          content: [{ type: "text", text: res.message }],
          details: { ok: res.ok, ...(res.bytes !== undefined ? { bytes: res.bytes } : {}) },
        };
      },
    } satisfies AgentTool<typeof RenderMarkdownImageParams>);
  }

  return tools;
}
