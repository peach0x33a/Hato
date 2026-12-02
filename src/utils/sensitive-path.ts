import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

/**
 * Returns true if the target path (or its resolved symlink target) refers to a `.env` / `.env.*` file.
 */
export function isSensitiveEnvFilePath(filePath: string): boolean {
  const normalized = resolve(filePath);
  const candidates = [normalized];
  try {
    if (existsSync(normalized)) {
      candidates.push(realpathSync(normalized));
    }
  } catch {
    // ignore realpath errors
  }
  return candidates.some((candidate) => {
    const name = basename(candidate).toLowerCase();
    return name === ".env" || name.startsWith(".env.");
  });
}
