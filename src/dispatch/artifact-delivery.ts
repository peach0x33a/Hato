import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { convertBufferToModelImage } from "../gateway/media.js";
import type { ConfirmationService } from "../gateway/confirmation.js";
import type { ChannelAdapter } from "../gateway/types.js";
import { logWarn, summarizeError } from "../utils/logger.js";
import { isSensitiveEnvFilePath } from "../utils/sensitive-path.js";
import type { ResultArtifact } from "./schema.js";

const IMAGE_ARTIFACT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export function isImageArtifact(artifact: Pick<ResultArtifact, "path" | "filename" | "send_as">): boolean {
  if (artifact.send_as === "photo") return true;
  const ext = extname(artifact.filename || artifact.path).toLowerCase();
  return IMAGE_ARTIFACT_EXTENSIONS.has(ext);
}

/**
 * Loads up to `maxImages` image artifacts as multimodal `ImageContent` blocks
 * so Persona can inspect generated images during background event narration.
 */
export async function loadArtifactImagesForModel(
  artifacts: readonly ResultArtifact[],
  maxImages = 4,
): Promise<ImageContent[]> {
  const images: ImageContent[] = [];
  for (const artifact of artifacts) {
    if (images.length >= maxImages) break;
    if (artifact.sensitive === true) continue;
    if (!isImageArtifact(artifact)) continue;
    const resolvedPath = resolve(artifact.path);
    if (!existsSync(resolvedPath)) continue;
    try {
      const buffer = readFileSync(resolvedPath);
      const image = await convertBufferToModelImage({ buffer, filePath: resolvedPath });
      if (image) {
        images.push(image);
      }
    } catch {
      // ignore unreadable or unsupported image artifact
    }
  }
  return images;
}

export interface ArtifactDeliveryPartition {
  autoDelivered: ResultArtifact[];
  onDemand: ResultArtifact[];
}

/**
 * Splits ticket artifacts according to the per-task delivery mode (`deliver_files`):
 * - `deliverFiles === true` (and outbound supports `sendFile`): system auto-delivers
 *   all non-sensitive artifacts after narration, and Persona is instructed not to duplicate them.
 * - `deliverFiles === false` (default): Persona decides whether, when, and in what
 *   message order to send any non-sensitive artifact (including photos) via `send_file` / `send_message`.
 * - Entries marked `sensitive: true` are always excluded from both buckets as defense-in-depth.
 */
export function partitionTicketArtifacts(params: {
  artifacts: readonly ResultArtifact[];
  canAutoSend: boolean;
  deliverFiles: boolean;
}): ArtifactDeliveryPartition {
  const nonSensitive = params.artifacts.filter((artifact) => artifact.sensitive !== true);
  if (params.canAutoSend && params.deliverFiles) {
    return {
      autoDelivered: nonSensitive,
      onDemand: [],
    };
  }
  return {
    autoDelivered: [],
    onDemand: nonSensitive,
  };
}

/**
 * Builds the artifact hint appended to the background narration prompt so
 * Persona knows whether the system will auto-deliver the files or whether
 * Persona should control sending them via `send_file` / `send_message`.
 */
export function formatTicketArtifactPromptHint(
  partition: ArtifactDeliveryPartition,
  opts?: { hasAttachedImages?: boolean },
): string {
  const parts: string[] = [];

  if (partition.autoDelivered.length > 0) {
    const list = partition.autoDelivered.map((a) => `${a.filename} (${a.path})`).join(", ");
    parts.push(
      `\n生成文件（系统将在本轮回复后自动发送给用户，请勿调用 send_file 或 send_message 重复发送）：${list}`,
    );
  }

  if (partition.onDemand.length > 0) {
    const list = partition.onDemand.map((a) => `${a.filename} (${a.path})`).join(", ");
    if (opts?.hasAttachedImages) {
      parts.push(
        `\n生成文件（本轮附带的图片仅供你内部审图，用户尚未收到；确认需要发给用户时，必须自行调用 send_file 或 send_message 发送，控制发送时机与顺序）：${list}`,
      );
    } else {
      parts.push(
        `\n生成文件（如需发给用户，请自行调用 send_file 或 send_message 控制发送时机与顺序）：${list}`,
      );
    }
  }

  return parts.join("");
}

/**
 * Filters out auto-delivered artifacts that Persona already sent via
 * `send_file` / `send_message` during `narrateBackgroundEvent`.
 */
export function filterPendingAutoArtifacts(params: {
  autoDelivered: readonly ResultArtifact[];
  sentPaths: ReadonlySet<string>;
}): ResultArtifact[] {
  if (params.sentPaths.size === 0) {
    return [...params.autoDelivered];
  }
  return params.autoDelivered.filter((artifact) => !params.sentPaths.has(resolve(artifact.path)));
}

export async function deliverTicketFiles(params: {
  ticketId: string;
  canonicalUserId: string;
  outbound: { channel: "tg" | "qq"; targetId: string; adapter: Pick<ChannelAdapter, "sendFile"> };
  artifacts: readonly ResultArtifact[];
  confirmationService: Pick<ConfirmationService, "requestConfirm">;
}): Promise<void> {
  const { ticketId, canonicalUserId, outbound, artifacts, confirmationService } = params;
  const channelLabel = outbound.channel.toUpperCase();
  for (const artifact of artifacts) {
    try {
      if (artifact.sensitive || isSensitiveEnvFilePath(artifact.path) || isSensitiveEnvFilePath(artifact.filename)) {
        await confirmationService.requestConfirm({
          canonicalUserId,
          channel: outbound.channel,
          kind: "send_env_file",
          briefTitle: `确认发送敏感文件: ${artifact.filename}`,
          progressNote: "等待主人确认外发敏感文件",
          promptText: `工单 ${ticketId} 产出敏感文件 ${artifact.filename}（${artifact.path}，目标通道：${channelLabel}）。请确认是否允许发送该敏感文件。`,
          payload: {
            kind: "send_env_file",
            channel: outbound.channel,
            strictChannel: true,
            targetId: outbound.targetId,
            path: artifact.path,
          },
        });
      } else {
        await outbound.adapter.sendFile?.(outbound.targetId, artifact.path, artifact.filename);
      }
    } catch (err) {
      logWarn(channelLabel, `failed to deliver artifact ${artifact.filename}: ${summarizeError(err)}`);
    }
  }
}
