import type { ImageContent, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { SendPhotoToUserFn } from "../browser/runtime.js";
import type { HatoConfig } from "../config/app.js";
import type { ModelSlot } from "../config/models.js";
import type { RawMessageRecord } from "../db/repo.js";
import type { InboundBatch, InboundMessage } from "../gateway/types.js";
import type { MemoryStore } from "../memory/store.js";
import type { LiveTraceTracker } from "../stats/live-trace.js";
import type { LlmRetryNotice } from "../utils/llm-retry.js";
import type { ActiveTurnInterruptOutcome, PersonaTurnOutput } from "./agent.js";
import type { SelfConfigDiffEntry, SelfConfigInput, SelfConfigTier } from "./self-config.js";

export type DelegateHandlerFn = (input: {
  canonicalUserId: string;
  originChannel: InboundBatch["originChannel"];
  hint: string;
  urgency?: "normal" | "high";
  deliverFiles?: boolean;
}) => { ticketId: string; status: string };

export type ImageGenHandlerFn = (input: {
  canonicalUserId: string;
  originChannel: InboundBatch["originChannel"];
  prompt: string;
  model?: string;
  size?: string;
  quality?: string;
  n?: number;
  filename?: string;
  referenceImagePaths?: string[];
  deliverFiles?: boolean;
}) => { ticketId: string; status: string };

export type StopTicketsHandlerFn = (
  canonicalUserId: string,
  ticketId?: string,
) => Promise<{ stopped: Array<{ id: string; briefTitle: string }>; message: string }>;

export type SensitiveFileConfirmHandlerFn = (input: {
  canonicalUserId: string;
  channel: InboundBatch["originChannel"];
  strictChannel?: boolean;
  path: string;
  caption?: string;
  text?: string;
}) => Promise<{ ok: boolean; ticketId?: string; message: string }>;

export type SelfConfigConfirmHandlerFn = (input: {
  canonicalUserId: string;
  channel: InboundBatch["originChannel"];
  action: SelfConfigInput;
  summaryTitle: string;
  promptText: string;
  tier?: SelfConfigTier;
  diff?: SelfConfigDiffEntry[];
}) => Promise<{ ok: boolean; ticketId: string; message: string }>;

export interface StickerHandlers {
  onSearch: (input: {
    canonicalUserId: string;
    query: string;
    emotion?: string;
    limit?: number;
  }) => Promise<string>;
  onSend: (input: {
    canonicalUserId: string;
    stickerId: string;
    channel: InboundBatch["originChannel"];
    strictChannel: boolean;
  }) => Promise<{ ok: boolean; message: string }>;
  onSave: (input: {
    canonicalUserId: string;
    path?: string;
    packUrl?: string;
    note?: string;
    source?: "user_send" | "auto_save";
  }) => Promise<{ ok: boolean; message: string }>;
  onCollect: (input: {
    canonicalUserId: string;
    action: "start" | "stop" | "status";
  }) => Promise<{ ok: boolean; message: string }>;
}

export interface NotebookHandlers {
  onSave: (input: {
    canonicalUserId: string;
    summary: string;
    reason: string;
    title?: string;
    content?: string;
    imagePath?: string;
    tags?: string[];
  }) => Promise<{ ok: boolean; message: string; entryId?: string }>;
  onSearch: (input: {
    canonicalUserId: string;
    query?: string;
    kind?: "all" | "text" | "image" | "mixed";
    limit?: number;
  }) => Promise<string>;
  onRead: (input: {
    canonicalUserId: string;
    entryId: string;
  }) => Promise<{ ok: boolean; text: string; imagePath?: string | null }>;
  onManage: (input: {
    canonicalUserId: string;
    action: "update" | "delete";
    entryId: string;
    title?: string;
    summary?: string;
    reason?: string;
    content?: string;
    tags?: string[];
    imagePath?: string;
    removeImage?: boolean;
  }) => Promise<{ ok: boolean; message: string }>;
}

export type SendFileHandlerFn = (input: {
  channel: InboundBatch["originChannel"];
  strictChannel?: boolean;
  path: string;
  caption?: string;
}) => Promise<{ ok: boolean; message: string }>;

export type SendMessageHandlerFn = (input: {
  canonicalUserId: string;
  channel: InboundBatch["originChannel"];
  text?: string;
  filePath?: string;
  caption?: string;
}) => Promise<{ ok: boolean; message: string }>;

export type BotProfileHandlerFn = (input: {
  platform: "tg" | "qq";
  action: "inspect" | "update" | "remove_avatar";
  name?: string;
  description?: string;
  shortDescription?: string;
  avatarPath?: string;
}) => Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }>;

export type ReloadHandlerFn = () => Promise<void>;

export type SetModelSlotThinkingHandlerFn = (
  slot: string,
  level: string | null,
) => Promise<{
  slot: ModelSlot;
  requested: ModelThinkingLevel | null;
  effective: ModelThinkingLevel;
  reasoningSupported: boolean;
}>;

export type RenderMarkdownImageHandlerFn = (
  markdown: string,
  options?: { theme?: "light" | "dark" },
) => Promise<Buffer>;

/**
 * Host capabilities exposed by Hato's gateway/service layer to any Persona runtime.
 */
export interface PersonaToolHost {
  delegate: DelegateHandlerFn | null;
  imageGen: ImageGenHandlerFn | null;
  stopTickets: StopTicketsHandlerFn | null;
  sensitiveFileConfirm: SensitiveFileConfirmHandlerFn | null;
  selfConfigConfirm: SelfConfigConfirmHandlerFn | null;
  stickers: StickerHandlers | null;
  notebook: NotebookHandlers | null;
  sendFile: SendFileHandlerFn | null;
  sendMessage: SendMessageHandlerFn | null;
  botProfile: BotProfileHandlerFn | null;
  reload: ReloadHandlerFn | null;
  setModelSlotThinking?: SetModelSlotThinkingHandlerFn | null;
  renderMarkdownImage: RenderMarkdownImageHandlerFn | null;
}

export function createEmptyPersonaToolHost(
  overrides: Partial<PersonaToolHost> = {},
): PersonaToolHost {
  return {
    delegate: null,
    imageGen: null,
    stopTickets: null,
    sensitiveFileConfirm: null,
    selfConfigConfirm: null,
    stickers: null,
    notebook: null,
    sendFile: null,
    sendMessage: null,
    botProfile: null,
    reload: null,
    setModelSlotThinking: null,
    renderMarkdownImage: null,
    ...overrides,
  };
}

export interface PersonaHandleUserBatchOptions {
  sendPhotoToUser?: SendPhotoToUserFn;
  sendBubblesToUser?: (bubbles: string[]) => Promise<void>;
  onRetryNotice?: (message: string, notice: LlmRetryNotice) => Promise<void>;
  shouldSuppressSend?: () => boolean;
  signal?: AbortSignal;
}

export interface PersonaNarrateBackgroundEventParams {
  canonicalUserId: string;
  channel: InboundBatch["originChannel"];
  eventSummary: string;
  promptInstruction: string;
  images?: ImageContent[];
  fallbackToSummary?: boolean;
  fallbackMessage?: string;
  persistEvent?: boolean;
  sendPhotoToUser?: SendPhotoToUserFn;
  onAssistantMessagePersisted?: (messageId: string) => void;
}

export interface PersonaCompactionBlockParams {
  canonicalUserId: string;
  previousSummary: string;
  messagesToSummarize: RawMessageRecord[];
}

/**
 * Contract implemented by Persona runtimes (builtin pi-agent-core, and future external loops).
 */
export interface IPersonaRuntime {
  onConfigReloaded(): void;
  setLiveTraceTracker(tracker: LiveTraceTracker | null): void;
  getBasePersonaPrompt(): string;
  getActiveTurnOriginChannel(): InboundBatch["originChannel"];
  sendPhotoInActiveTurn(photo: Buffer, caption?: string): Promise<boolean>;
  refreshTranscriptFromDb(options?: { force?: boolean }): void;
  resetSession(): void;
  handleIncomingDuringActiveTurn(msg: InboundMessage): ActiveTurnInterruptOutcome;
  abortActiveTurn(canonicalUserId?: string): boolean;
  handleUserBatch(
    batch: InboundBatch,
    loadedImages?: ImageContent[],
    options?: PersonaHandleUserBatchOptions,
  ): Promise<PersonaTurnOutput>;
  narrateBackgroundEvent(params: PersonaNarrateBackgroundEventParams): Promise<string[]>;
  summarizeCompactionBlock(params: PersonaCompactionBlockParams): Promise<string>;
  dispose?(): Promise<void>;
}
