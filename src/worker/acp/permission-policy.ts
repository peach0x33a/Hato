import { createHash } from "node:crypto";
import type {
  PermissionOption,
  PermissionOptionKind,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type { ExternalCliPermissionPreset } from "../../config/app.js";
import type { WorkerExecutionMode } from "./types.js";

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);
const MUTATING_TOOL_KINDS = new Set(["edit", "delete", "move", "execute"]);

function pickOption(
  options: readonly PermissionOption[],
  preferredKinds: readonly PermissionOptionKind[],
): PermissionOption | undefined {
  for (const kind of preferredKinds) {
    const hit = options.find((opt) => opt.kind === kind);
    if (hit) return hit;
  }
  return undefined;
}

function buildAllowResponse(options: readonly PermissionOption[]): RequestPermissionResponse {
  const chosen = pickOption(options, ["allow_once", "allow_always"]);
  if (chosen) {
    return {
      outcome: {
        outcome: "selected",
        optionId: chosen.optionId,
      },
    };
  }
  return { outcome: { outcome: "cancelled" } };
}

function buildAllowOnceResponse(options: readonly PermissionOption[]): {
  response: RequestPermissionResponse;
  hasOnceOption: boolean;
} {
  const chosen = pickOption(options, ["allow_once"]);
  if (chosen) {
    return {
      response: {
        outcome: {
          outcome: "selected",
          optionId: chosen.optionId,
        },
      },
      hasOnceOption: true,
    };
  }
  return {
    response: { outcome: { outcome: "cancelled" } },
    hasOnceOption: false,
  };
}

function buildPendingConfirmResponse(options: readonly PermissionOption[]): RequestPermissionResponse {
  const chosen = pickOption(options, ["reject_once"]);
  if (chosen) {
    return {
      outcome: {
        outcome: "selected",
        optionId: chosen.optionId,
      },
    };
  }
  return { outcome: { outcome: "cancelled" } };
}

function buildDenyResponse(options: readonly PermissionOption[]): RequestPermissionResponse {
  const chosen = pickOption(options, ["reject_once", "reject_always"]);
  if (chosen) {
    return {
      outcome: {
        outcome: "selected",
        optionId: chosen.optionId,
      },
    };
  }
  return { outcome: { outcome: "cancelled" } };
}

type ExtendedToolCall = RequestPermissionRequest["toolCall"] & {
  name?: string;
  locations?: unknown[];
  content?: unknown[];
};

function summarizeLocations(locations: unknown): string {
  if (!Array.isArray(locations) || locations.length === 0) return "";
  const items: string[] = [];
  for (const loc of locations.slice(0, 6)) {
    if (typeof loc === "string" && loc.trim()) {
      items.push(loc.trim());
    } else if (loc && typeof loc === "object") {
      const rec = loc as { path?: unknown; uri?: unknown; line?: unknown };
      const target =
        (typeof rec.path === "string" && rec.path.trim()) ||
        (typeof rec.uri === "string" && rec.uri.trim()) ||
        "";
      if (target) {
        const linePart = typeof rec.line === "number" ? `:${rec.line}` : "";
        items.push(`${target}${linePart}`);
      }
    }
  }
  return items.length > 0 ? `targets=${items.join(",")}` : "";
}

function summarizeContent(content: unknown): string {
  if (!Array.isArray(content) || content.length === 0) return "";
  const items: string[] = [];
  for (const entry of content.slice(0, 4)) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { type?: unknown; path?: unknown; text?: unknown; content?: { text?: unknown } };
    if (typeof rec.path === "string" && rec.path.trim()) {
      items.push(`path:${rec.path.trim()}`);
    } else if (typeof rec.text === "string" && rec.text.trim()) {
      items.push(rec.text.trim().slice(0, 80));
    } else if (rec.content && typeof rec.content.text === "string" && rec.content.text.trim()) {
      items.push(rec.content.text.trim().slice(0, 80));
    }
  }
  return items.length > 0 ? items.join(" | ").slice(0, 140) : "";
}

function describeToolCall(request: RequestPermissionRequest): string {
  const tc = request.toolCall as ExtendedToolCall;
  const parts: string[] = [];
  if (tc.title) parts.push(tc.title);
  if (tc.name && tc.name !== tc.title) parts.push(tc.name);
  if (tc.kind) parts.push(`[${tc.kind}]`);
  const locSummary = summarizeLocations(tc.locations);
  if (locSummary) parts.push(locSummary);
  if (tc.rawInput !== undefined && tc.rawInput !== null) {
    try {
      const raw = typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput);
      if (raw && raw !== "{}") {
        parts.push(raw.slice(0, 180));
      }
    } catch {
      // ignore unserializable rawInput
    }
  }
  const contentSummary = summarizeContent(tc.content);
  if (contentSummary) parts.push(contentSummary);
  return parts.join(" ") || "受限工具操作";
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectStrings(val, out, depth + 1);
    }
  }
}

function buildToolCallPolicyMatchText(request: RequestPermissionRequest): string {
  const tc = request.toolCall as ExtendedToolCall;
  const parts: string[] = [];
  if (tc.title) parts.push(tc.title);
  if (tc.name && tc.name !== tc.title) parts.push(tc.name);
  if (tc.kind) parts.push(`[${tc.kind}]`);
  if (Array.isArray(tc.locations) && tc.locations.length > 0) {
    for (const loc of tc.locations as unknown[]) {
      if (typeof loc === "string" && loc.trim()) {
        parts.push(loc.trim());
      } else if (loc && typeof loc === "object") {
        const rec = loc as { path?: unknown; uri?: unknown; line?: unknown };
        const target =
          (typeof rec.path === "string" && rec.path.trim()) ||
          (typeof rec.uri === "string" && rec.uri.trim()) ||
          "";
        if (target) {
          const linePart = typeof rec.line === "number" ? `:${rec.line}` : "";
          parts.push(`${target}${linePart}`);
        }
      }
    }
    collectStrings(tc.locations, parts);
    try {
      parts.push(JSON.stringify(tc.locations));
    } catch {
      // ignore unserializable locations
    }
  }
  if (tc.rawInput !== undefined && tc.rawInput !== null) {
    collectStrings(tc.rawInput, parts);
    try {
      const raw = typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput);
      if (raw && raw !== "{}") {
        parts.push(raw);
      }
    } catch {
      // ignore unserializable rawInput
    }
  }
  if (Array.isArray(tc.content) && tc.content.length > 0) {
    collectStrings(tc.content, parts);
    try {
      parts.push(JSON.stringify(tc.content));
    } catch {
      // ignore unserializable content
    }
  }
  return parts.join(" ");
}

function hasToolCallDetails(tc: ExtendedToolCall): boolean {
  if (typeof tc.name === "string" && tc.name.trim().length > 0) return true;
  if (typeof tc.title === "string" && tc.title.trim().length > 0) return true;
  if (Array.isArray(tc.locations) && tc.locations.length > 0) return true;
  if (Array.isArray(tc.content) && tc.content.length > 0) return true;
  if (tc.rawInput !== undefined && tc.rawInput !== null) {
    if (typeof tc.rawInput === "string") {
      if (tc.rawInput.trim().length > 0) return true;
    } else if (Array.isArray(tc.rawInput)) {
      if (tc.rawInput.length > 0) return true;
    } else if (typeof tc.rawInput === "object") {
      if (Object.keys(tc.rawInput as Record<string, unknown>).length > 0) return true;
    } else {
      return true;
    }
  }
  return false;
}

export interface WorkerMcpPolicy {
  name: string;
  allowedTools: string[];
  deniedTools: string[];
  confirmTools: string[];
}

function matchMcpToolCall(
  request: RequestPermissionRequest,
  policies: readonly WorkerMcpPolicy[],
): { policy: WorkerMcpPolicy; toolName: string } | null {
  const candidates = [request.toolCall.name, request.toolCall.title].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  for (const raw of candidates) {
    const trimmed = raw.trim();
    // Match `mcp__<server>__<tool>` or `<server>:<tool>` or `<server>/<tool>`
    for (const policy of policies) {
      const prefixUnderscore = `mcp__${policy.name}__`;
      if (trimmed.startsWith(prefixUnderscore)) {
        return { policy, toolName: trimmed.slice(prefixUnderscore.length) };
      }
      const prefixColon = `${policy.name}:`;
      if (trimmed.startsWith(prefixColon)) {
        return { policy, toolName: trimmed.slice(prefixColon.length) };
      }
      const prefixSlash = `${policy.name}/`;
      if (trimmed.startsWith(prefixSlash)) {
        return { policy, toolName: trimmed.slice(prefixSlash.length) };
      }
    }
  }
  return null;
}

function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForHash(item));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonicalizeForHash((value as Record<string, unknown>)[key]);
  }
  return out;
}

function buildPermissionCallFingerprint(request: RequestPermissionRequest): string {
  const tc = request.toolCall as ExtendedToolCall;
  const payload = canonicalizeForHash({
    kind: tc.kind ?? "",
    name: tc.name ?? "",
    title: tc.title ?? "",
    rawInput: tc.rawInput ?? null,
    locations: tc.locations ?? null,
    content: tc.content ?? null,
  });
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/**
 * Evaluate an ACP `session/request_permission` request against Hato's mandate
 * (`confirm_before`, `execution_mode`), Worker MCP tool policies, and configured `permission_preset`.
 */
export function evaluateAcpPermissionRequest(params: {
  request: RequestPermissionRequest;
  permissionPreset: ExternalCliPermissionPreset;
  executionMode: WorkerExecutionMode;
  confirmBefore: readonly string[];
  approvedConfirmKeys?: ReadonlySet<string>;
  workerMcpPolicies?: readonly WorkerMcpPolicy[];
}): {
  response: RequestPermissionResponse;
  deniedReason?: string;
  confirmRequired?: { key: string; reason: string };
  consumedConfirmKey?: string;
  consumedConfirmKeys?: string[];
} {
  const {
    request,
    permissionPreset,
    executionMode,
    confirmBefore,
    approvedConfirmKeys,
    workerMcpPolicies,
  } = params;
  const description = describeToolCall(request);
  const lowerPolicyText = buildToolCallPolicyMatchText(request).toLowerCase();
  const callFingerprint = buildPermissionCallFingerprint(request);
  const matchedChecks: Array<{ key: string; reason: string }> = [];

  if (workerMcpPolicies && workerMcpPolicies.length > 0) {
    const matchedMcp = matchMcpToolCall(request, workerMcpPolicies);
    if (matchedMcp) {
      const { policy, toolName } = matchedMcp;
      if (policy.deniedTools.includes(toolName)) {
        return {
          response: buildDenyResponse(request.options),
          deniedReason: `MCP 工具 ${policy.name}:${toolName} 已被 denied_tools 策略禁止`,
        };
      }
      if (policy.allowedTools.length > 0 && !policy.allowedTools.includes(toolName)) {
        return {
          response: buildDenyResponse(request.options),
          deniedReason: `MCP 工具 ${policy.name}:${toolName} 不在 allowed_tools 白名单内`,
        };
      }
      if (policy.confirmTools.includes(toolName)) {
        matchedChecks.push({
          key: `mcp:${policy.name}:${toolName}:${callFingerprint}`,
          reason: `调用高危 MCP 工具 ${policy.name}:${toolName} (${description})`,
        });
      }
    }
  }

  for (const rule of confirmBefore) {
    const trimmed = rule.trim().toLowerCase();
    if (trimmed && lowerPolicyText.includes(trimmed)) {
      matchedChecks.push({
        key: `rule:${trimmed}:${callFingerprint}`,
        reason: `命中高危确认规则 (${rule}): ${description}`,
      });
    }
  }

  const tc = request.toolCall as ExtendedToolCall;
  const hasPolicyConstraints =
    confirmBefore.some((r) => r.trim().length > 0) ||
    Boolean(
      workerMcpPolicies?.some(
        (p) =>
          p.deniedTools.length > 0 ||
          p.allowedTools.length > 0 ||
          p.confirmTools.length > 0,
      ),
    );
  const requiresIdentification =
    hasPolicyConstraints ||
    (executionMode !== "vm_unrestricted" &&
      permissionPreset !== "yolo" &&
      permissionPreset !== "read_only");
  if (!hasToolCallDetails(tc) && requiresIdentification) {
    const sessionId = typeof request.sessionId === "string" ? request.sessionId.trim() : "";
    const toolCallId = typeof tc.toolCallId === "string" ? tc.toolCallId.trim() : "";
    if (!sessionId || !toolCallId) {
      return {
        response: { outcome: { outcome: "cancelled" } },
        deniedReason: "权限请求缺少工具详情及有效会话/调用标识，已拒绝执行",
      };
    }
    const incompleteBindingHash = createHash("sha256")
      .update(JSON.stringify({ sessionId, toolCallId, callFingerprint }))
      .digest("hex")
      .slice(0, 16);
    matchedChecks.push({
      key: `incomplete:${sessionId}:${toolCallId}:${incompleteBindingHash}`,
      reason: `权限请求缺少工具名称、目标或参数信息 (${sessionId}/${toolCallId})，需要人工确认后才可执行`,
    });
  }

  let consumedConfirmKeys: string[] = [];
  if (matchedChecks.length > 0) {
    const hasAllowOnce = Boolean(pickOption(request.options, ["allow_once"]));
    if (!hasAllowOnce) {
      return {
        response: { outcome: { outcome: "cancelled" } },
        deniedReason:
          "该 CLI 未提供一次性授权选项 (allow_once)，无法执行需要单次确认的操作（已取消以避免授予永久权限）",
      };
    }
    if (matchedChecks.length === 1) {
      const check = matchedChecks[0]!;
      if (!approvedConfirmKeys?.has(check.key)) {
        return {
          response: buildPendingConfirmResponse(request.options),
          confirmRequired: check,
        };
      }
      consumedConfirmKeys = [check.key];
    } else {
      const combinedHash = createHash("sha256")
        .update(matchedChecks.map((c) => c.key).sort().join("|"))
        .digest("hex")
        .slice(0, 16);
      const combinedKey = `multi:${combinedHash}:${callFingerprint}`;
      const combinedReason = [...new Set(matchedChecks.map((c) => c.reason))].join("；");
      const allIndividuallyApproved = matchedChecks.every((c) => approvedConfirmKeys?.has(c.key));
      const isCombinedApproved = Boolean(approvedConfirmKeys?.has(combinedKey));
      if (!isCombinedApproved && !allIndividuallyApproved) {
        return {
          response: buildPendingConfirmResponse(request.options),
          confirmRequired: {
            key: combinedKey,
            reason: combinedReason,
          },
        };
      }
      consumedConfirmKeys = [combinedKey, ...matchedChecks.map((c) => c.key)].filter((k) =>
        approvedConfirmKeys?.has(k),
      );
    }
  }

  const buildApprovedAllowResult = () => {
    if (consumedConfirmKeys.length > 0) {
      const onceRes = buildAllowOnceResponse(request.options);
      if (!onceRes.hasOnceOption) {
        return {
          response: onceRes.response,
          deniedReason: "CLI 未提供一次性授权选项 (allow_once)，已取消本次操作以避免授予永久权限",
        };
      }
      return {
        response: onceRes.response,
        consumedConfirmKey: consumedConfirmKeys[0],
        consumedConfirmKeys,
      };
    }
    return {
      response: buildAllowResponse(request.options),
    };
  };

  if (executionMode === "vm_unrestricted" || permissionPreset === "yolo") {
    return buildApprovedAllowResult();
  }

  const kind = request.toolCall.kind ?? "other";
  if (permissionPreset === "read_only") {
    if (READ_ONLY_TOOL_KINDS.has(kind)) {
      return buildApprovedAllowResult();
    }
    if (MUTATING_TOOL_KINDS.has(kind) || kind === "other") {
      return {
        response: buildDenyResponse(request.options),
        deniedReason: `read_only 权限模式拒绝执行变更操作: ${description}`,
      };
    }
  }

  // auto_safe / follow_host / custom: allow normal workspace operations when confirm_before did not trigger
  return buildApprovedAllowResult();
}
