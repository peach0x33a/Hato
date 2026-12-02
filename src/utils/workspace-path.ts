import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** Resolve existing symlinks before appending any as-yet-uncreated path segments. */
export function resolveRealPathOrAncestor(targetPath: string): string {
  let cursor = resolve(targetPath);
  const missingSegments: string[] = [];
  while (!lstatSync(cursor, { throwIfNoEntry: false })) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(basename(cursor));
    cursor = parent;
  }
  const realBase = realpathSync(cursor);
  return missingSegments.length > 0 ? resolve(realBase, ...missingSegments) : realBase;
}

export function resolveAuthorizedWorkspacePath(rawPath: string, workspaceDir: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  try {
    const root = resolveRealPathOrAncestor(workspaceDir);
    const target = resolveRealPathOrAncestor(resolve(workspaceDir, trimmed));
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
    return target;
  } catch {
    return null;
  }
}
