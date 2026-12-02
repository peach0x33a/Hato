import dotenv from "dotenv";
import { resolve } from "node:path";
import { isStartupDotEnv, resolveDefaultEnvPath } from "./paths.js";

let envLoaded = false;
// Keep track of file-owned overrides so removing a key from disk also revokes it on reload.
const previousEnv = new Map<string, Map<string, string | undefined>>();

function applySecretFile(envPath: string, override: boolean, deletedKeys: readonly string[] = []): void {
  const path = resolve(envPath);
  const originals = previousEnv.get(path) ?? new Map<string, string | undefined>();
  const values: Record<string, string> = {};
  dotenv.config({ path, quiet: true, processEnv: values });
  for (const key of deletedKeys) {
    originals.delete(key);
    delete process.env[key];
  }
  for (const [key, original] of originals) {
    if (Object.hasOwn(values, key)) continue;
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
    originals.delete(key);
  }
  const bunPreloadedFile = !override && isStartupDotEnv(path);
  for (const [key, value] of Object.entries(values)) {
    if (!override && process.env[key] !== undefined) {
      // Bun preloads cwd/.env before our CLI runs. An identical inherited value
      // from that same file is indistinguishable, so prefer revocation on removal.
      if (bunPreloadedFile && process.env[key] === value) originals.set(key, undefined);
      continue;
    }
    if (!originals.has(key)) originals.set(key, process.env[key]);
    process.env[key] = value;
  }
  previousEnv.set(path, originals);
  envLoaded = true;
}

/**
 * Load .env into process.env once. Only secrets (API keys / bot tokens) should live in .env.
 */
export function loadSecretEnv(envPath = resolveDefaultEnvPath()): void {
  if (envLoaded) return;
  applySecretFile(envPath, false);
}

/**
 * Force-reload .env into process.env (used by /reload after secret edits).
 */
export function reloadSecretEnv(envPath = resolveDefaultEnvPath(), deletedKeys?: readonly string[]): void {
  applySecretFile(envPath, true, deletedKeys);
}

/**
 * Resolve a required secret from an environment variable name referenced in TOML config.
 */
export function requireSecret(envName: string, contextLabel: string): string {
  loadSecretEnv();
  const value = process.env[envName]?.trim();
  if (!value) {
    throw new Error(`Missing required secret environment variable "${envName}" for ${contextLabel}`);
  }
  return value;
}

/**
 * Resolve an optional secret from an environment variable name; returns undefined when unset.
 */
export function getOptionalSecret(envName: string | undefined): string | undefined {
  if (!envName) return undefined;
  loadSecretEnv();
  const value = process.env[envName]?.trim();
  return value && value.length > 0 ? value : undefined;
}
