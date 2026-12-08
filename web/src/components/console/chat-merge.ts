export interface ChatItemLike {
  id: string;
  role: "user" | "assistant" | "system";
  bubbles: string[];
  images?: string[];
  createdAt: number;
}

const MAX_LOCAL_IMAGE_MATCH_SKEW_MS = 60_000;
const MAX_LOCAL_ASSISTANT_EMPTY_SKEW_MS = 30_000;

function getLocalDataImages(item: ChatItemLike): string[] {
  return (item.images ?? []).filter((src) => src.startsWith("data:"));
}

function matchesOptimisticLocalItem(local: ChatItemLike, server: ChatItemLike): boolean {
  if (local.role !== server.role) return false;
  if (Math.abs(local.createdAt - server.createdAt) >= MAX_LOCAL_IMAGE_MATCH_SKEW_MS) {
    return false;
  }

  const localText = local.bubbles.join("\n").trim();
  const serverText = server.bubbles.join("\n").trim();

  if (local.role === "user") {
    if (localText === "[图片消息]") {
      return (
        serverText === "" ||
        serverText === "[图片消息]" ||
        /^\[image\](?:\s+\[image\])*$/i.test(serverText)
      );
    }
    return localText.length > 0 && serverText === localText;
  }

  if (local.role === "assistant") {
    if (localText.length > 0) {
      return serverText === localText;
    }
    return (
      serverText === "" &&
      Math.abs(local.createdAt - server.createdAt) < MAX_LOCAL_ASSISTANT_EMPTY_SKEW_MS
    );
  }

  return false;
}

function pickClosestMatch<T extends ChatItemLike>(
  candidates: readonly T[],
  used: ReadonlySet<string>,
  server: ChatItemLike,
): T | undefined {
  let best: T | undefined;
  let bestSkew = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (used.has(candidate.id)) continue;
    if (!matchesOptimisticLocalItem(candidate, server)) continue;
    const skew = Math.abs(candidate.createdAt - server.createdAt);
    if (skew < bestSkew) {
      bestSkew = skew;
      best = candidate;
    }
  }
  return best;
}

/**
 * Preserves optimistic/ephemeral `data:` image previews across history refreshes
 * without leaking server-backed `/api/chat/media` URLs onto unrelated messages.
 */
export function mergeStoredWithLocalImages<T extends ChatItemLike>(next: T[], prev: T[]): T[] {
  const localCandidates = prev.filter(
    (p) => p.id.startsWith("local-") && getLocalDataImages(p).length > 0,
  );
  const hasNonLocalDataImages = prev.some(
    (p) => !p.id.startsWith("local-") && getLocalDataImages(p).length > 0,
  );
  if (localCandidates.length === 0 && !hasNonLocalDataImages) {
    return next;
  }

  const prevById = new Map(prev.map((p) => [p.id, p]));
  const usedLocalIds = new Set<string>();

  // First consume optimistic local-* items whose server messages already carry images.
  for (const item of next) {
    if (item.images && item.images.length > 0 && !prevById.has(item.id)) {
      const match = pickClosestMatch(localCandidates, usedLocalIds, item);
      if (match) {
        usedLocalIds.add(match.id);
      }
    }
  }

  return next.map((item) => {
    if (item.images && item.images.length > 0) return item;
    const prevSame = prevById.get(item.id);
    if (prevSame) {
      const dataImgs = getLocalDataImages(prevSame);
      return dataImgs.length > 0 ? { ...item, images: dataImgs } : item;
    }
    const match = pickClosestMatch(localCandidates, usedLocalIds, item);
    if (!match) return item;
    usedLocalIds.add(match.id);
    return { ...item, images: getLocalDataImages(match) };
  });
}
