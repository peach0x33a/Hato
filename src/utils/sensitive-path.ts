import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import type { HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import { parseWorkerMandate } from "../dispatch/schema.js";
import { resolveAuthorizedWorkspacePath } from "./workspace-path.js";

function collectPathCandidates(filePath: string): string[] {
  const normalized = resolve(filePath);
  const candidates = [normalized];
  try {
    if (existsSync(normalized)) {
      const real = realpathSync(normalized);
      if (real !== normalized) {
        candidates.push(real);
      }
    }
  } catch {
    // ignore realpath errors
  }
  return candidates;
}

function isSensitiveEnvBasename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.");
}

function isSensitiveCandidatePath(candidate: string): boolean {
  const lower = basename(candidate).toLowerCase();
  if (isSensitiveEnvBasename(lower)) {
    return true;
  }

  const segments = candidate.split(/[/\\]+/).map((s) => s.toLowerCase());
  if (segments.includes(".ssh")) {
    return true;
  }

  if (
    lower.endsWith(".bak") ||
    lower.endsWith(".db") ||
    lower.endsWith(".db-wal") ||
    lower.endsWith(".db-shm") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".sqlite3") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx")
  ) {
    return true;
  }

  if (
    lower === "hato.toml" ||
    lower.startsWith("hato.toml.") ||
    lower === "models.toml" ||
    lower.startsWith("models.toml.") ||
    lower === "mcp.toml" ||
    lower.startsWith("mcp.toml.") ||
    lower === "antigravity-oauth-token" ||
    lower.startsWith("antigravity-oauth-token.")
  ) {
    return true;
  }

  if (
    lower === "id_rsa" ||
    lower.startsWith("id_rsa.") ||
    lower === "id_ed25519" ||
    lower.startsWith("id_ed25519.") ||
    lower === "id_ecdsa" ||
    lower.startsWith("id_ecdsa.") ||
    lower === "id_dsa" ||
    lower.startsWith("id_dsa.")
  ) {
    return true;
  }

  return false;
}

/**
 * Returns true if the target path (or its resolved symlink target) refers to a `.env` / `.env.*` file.
 */
export function isSensitiveEnvFilePath(filePath: string): boolean {
  return collectPathCandidates(filePath).some((candidate) =>
    isSensitiveEnvBasename(basename(candidate)),
  );
}

/**
 * Returns true if the target path (or its resolved symlink target) refers to a sensitive config,
 * credential, SSH key, private key/certificate, backup (`.bak`), or SQLite database file.
 */
export function isSensitiveFilePath(filePath: string): boolean {
  return collectPathCandidates(filePath).some((candidate) => isSensitiveCandidatePath(candidate));
}

export type PersonaFilePathAuthResult =
  | { ok: true; resolved: string; realTarget: string }
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_file"
        | "sensitive_denied"
        | "sensitive_env_confirm"
        | "outside_allowed_dirs";
      resolved: string;
      realTarget?: string;
      message: string;
    };

function isInsideRoot(targetPath: string, rootPath: string): boolean {
  const realRoot = existsSync(rootPath)
    ? (() => {
        try {
          return realpathSync(rootPath);
        } catch {
          return rootPath;
        }
      })()
    : rootPath;
  return targetPath === realRoot || targetPath.startsWith(`${realRoot}${sep}`);
}

/**
 * Enforce Persona file access PoLP across `read_artifact`, `send_file`, and `send_message`:
 * blocks sensitive files/symlinks and restricts access to `workspaces_dir`, `media/inbound`,
 * `notebook`, and known worker ticket artifacts.
 */
export function authorizePersonaFilePath(params: {
  rawPath: string;
  hatoConfig: HatoConfig;
  repo?: Pick<HatoRepository, "listTickets"> | null;
  canonicalUserId: string;
  action?: "read" | "send";
  allowEnvConfirm?: boolean;
}): PersonaFilePathAuthResult {
  const trimmed = params.rawPath.trim();
  const resolved = resolve(trimmed || ".");
  const actionVerb = params.action === "read" ? "reading" : "sending";

  if (!trimmed) {
    return {
      ok: false,
      reason: "not_found",
      resolved,
      message: "文件路径不能为空",
    };
  }

  const envFileByResolved = isSensitiveEnvFilePath(resolved);
  if (isSensitiveFilePath(resolved) && !(params.allowEnvConfirm && envFileByResolved)) {
    return {
      ok: false,
      reason: "sensitive_denied",
      resolved,
      message: `Access denied: ${actionVerb} sensitive config/credential file is prohibited (${resolved})`,
    };
  }

  if (!existsSync(resolved)) {
    return {
      ok: false,
      reason: "not_found",
      resolved,
      message: params.action === "read" ? `产物文件不存在: ${resolved}` : `文件不存在: ${resolved}`,
    };
  }

  let realTarget = resolved;
  try {
    realTarget = realpathSync(resolved);
  } catch {
    realTarget = resolved;
  }

  const isEnvFile = isSensitiveEnvFilePath(resolved) || isSensitiveEnvFilePath(realTarget);
  const isSensitive = isSensitiveFilePath(resolved) || isSensitiveFilePath(realTarget);
  if (isSensitive && !(params.allowEnvConfirm && isEnvFile)) {
    return {
      ok: false,
      reason: "sensitive_denied",
      resolved,
      realTarget,
      message: `Access denied: ${actionVerb} sensitive config/credential file is prohibited (${resolved})`,
    };
  }

  const workspacesRoot = resolve(params.hatoConfig.paths.workspaces_dir);
  const dataDir = dirname(resolve(params.hatoConfig.paths.sqlite));
  const inboundRoot = resolve(dataDir, "media", "inbound");
  const notebookRoot = resolve(dataDir, "notebook");

  const inAllowedDir =
    isInsideRoot(realTarget, workspacesRoot) ||
    isInsideRoot(realTarget, inboundRoot) ||
    isInsideRoot(realTarget, notebookRoot);

  const knownArtifact =
    !inAllowedDir && typeof params.repo?.listTickets === "function"
      ? params.repo.listTickets(params.canonicalUserId, 50).some((t) => {
          if (!t.resultJson) return false;
          const ticketWorkspaceDir = parseWorkerMandate(t.mandateJson)?.workspace_dir;
          try {
            const parsed = JSON.parse(t.resultJson) as {
              artifacts?: Array<{ path?: string }>;
            };
            return (parsed.artifacts ?? []).some((a) => {
              if (!a.path) return false;
              if (ticketWorkspaceDir) {
                return resolveAuthorizedWorkspacePath(a.path, ticketWorkspaceDir) === realTarget;
              }
              const artAbs = resolve(a.path);
              if (artAbs === resolved || artAbs === realTarget) return true;
              try {
                return existsSync(artAbs) && realpathSync(artAbs) === realTarget;
              } catch {
                return false;
              }
            });
          } catch {
            return false;
          }
        })
      : false;

  if (!inAllowedDir && !knownArtifact) {
    return {
      ok: false,
      reason: "outside_allowed_dirs",
      resolved,
      realTarget,
      message: `Access denied: path is outside allowed ticket artifacts, workspaces, media, or notebook directories (${resolved})`,
    };
  }

  try {
    if (!statSync(realTarget).isFile()) {
      return {
        ok: false,
        reason: "not_file",
        resolved,
        realTarget,
        message: params.action === "read" ? `产物文件不存在: ${resolved}` : `目标路径不是常规文件: ${resolved}`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: "not_found",
      resolved,
      realTarget,
      message: params.action === "read" ? `产物文件不存在: ${resolved}` : `文件不存在: ${resolved}`,
    };
  }

  if (params.allowEnvConfirm && isEnvFile) {
    return {
      ok: false,
      reason: "sensitive_env_confirm",
      resolved,
      realTarget,
      message: `目标文件 "${basename(resolved)}" 为敏感 .env 凭据文件，当前未接入主人二次确认通道，已拒绝直接发送。`,
    };
  }

  return { ok: true, resolved, realTarget };
}
