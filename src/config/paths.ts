import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

// The CLI imports this module before changing to the package directory.
const startupDotEnvPath = resolve(".env");

export function isStartupDotEnv(path: string): boolean {
  try {
    return realpathSync(path) === realpathSync(startupDotEnvPath);
  } catch {
    return false;
  }
}

export interface HatoConfigPaths {
  homeDir: string;
  hatoConfigPath: string;
  modelsConfigPath: string;
  mcpConfigPath: string;
  envPath: string;
}

/**
 * Resolve the OS user's home directory even when `$HOME` is unset or empty (e.g., under systemd/launchd).
 */
export function resolveSystemHomeDir(): string | undefined {
  try {
    const home = homedir().trim();
    if (home) return home;
  } catch {
    // fall through to userInfo()
  }
  try {
    const home = userInfo().homedir?.trim();
    if (home) return home;
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Append common user-local binary directories (e.g. `~/.local/bin`) to `PATH`
 * when running under non-login shells such as systemd or launchd, without
 * overriding directories already present in `currentPath`.
 */
export function augmentPathWithUserBins(
  currentPath?: string,
  homeDir = resolveSystemHomeDir(),
  checkExists: (p: string) => boolean = existsSync,
): string {
  const delimiter = process.platform === "win32" ? ";" : ":";
  const parts = (currentPath ?? "")
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const seen = new Set(parts);

  if (process.platform !== "win32") {
    const candidates: string[] = [];
    if (homeDir?.trim()) {
      const cleanHome = homeDir.trim();
      candidates.push(
        join(cleanHome, ".local", "bin"),
        join(cleanHome, ".bun", "bin"),
        join(cleanHome, ".cargo", "bin"),
      );
    }
    candidates.push("/usr/local/bin");

    for (const dir of candidates) {
      if (!seen.has(dir) && checkExists(dir)) {
        seen.add(dir);
        parts.push(dir);
      }
    }
  }

  return parts.join(delimiter);
}

/**
 * Resolve the user's Hato home directory (defaults to `~/.hato`, overridable via `HATO_HOME`).
 */
export function resolveHatoHomeDir(): string {
  const override = process.env.HATO_HOME?.trim();
  if (override) {
    return resolve(override.startsWith("~") ? join(homedir(), override.slice(1)) : override);
  }
  return join(homedir(), ".hato");
}

/**
 * Resolve the default `.env` path, preferring `~/.hato/.env` when present and falling back to `.env`.
 */
export function resolveDefaultEnvPath(): string {
  const homeEnv = join(resolveHatoHomeDir(), ".env");
  if (existsSync(homeEnv)) return homeEnv;
  return ".env";
}

/**
 * Ensure `~/.hato/` exists and return resolved config/env paths.
 */
export function ensureHatoHomeConfig(): HatoConfigPaths {
  const homeDir = resolveHatoHomeDir();
  mkdirSync(homeDir, { recursive: true });

  return {
    homeDir,
    hatoConfigPath: join(homeDir, "hato.toml"),
    modelsConfigPath: join(homeDir, "models.toml"),
    mcpConfigPath: join(homeDir, "mcp.toml"),
    envPath: join(homeDir, ".env"),
  };
}
