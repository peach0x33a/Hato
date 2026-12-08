import { randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { HomeChannelPlatform } from "../../gateway/types.js";
import type { HatoDb } from "../client.js";
import { owners, runtimeSettings } from "../schema.js";

/**
 * Persists owner registry rows, generic JSON runtime settings, and short-lived home pairing codes.
 */
export class SettingsRepo {
  constructor(private readonly db: HatoDb) {}

  ensureOwner(params: {
    canonicalUserId: string;
    tgUserId?: string | null;
    qqOpenId?: string | null;
    timezone: string;
    proactiveChannel: string;
  }): void {
    const now = Date.now();
    this.db
      .insert(owners)
      .values({
        canonicalUserId: params.canonicalUserId,
        tgUserId: params.tgUserId ?? null,
        qqOpenId: params.qqOpenId ?? null,
        timezone: params.timezone,
        proactiveChannel: params.proactiveChannel,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: owners.canonicalUserId,
        set: {
          tgUserId: params.tgUserId ?? null,
          qqOpenId: params.qqOpenId ?? null,
          timezone: params.timezone,
          proactiveChannel: params.proactiveChannel,
          updatedAt: now,
        },
      })
      .run();
  }

  getRuntimeSetting<T>(key: string): T | null {
    const row = this.db.select().from(runtimeSettings).where(eq(runtimeSettings.key, key)).get();
    if (!row) return null;
    try {
      return JSON.parse(row.valueJson) as T;
    } catch {
      return null;
    }
  }

  setRuntimeSetting(key: string, value: unknown): void {
    this.db
      .insert(runtimeSettings)
      .values({
        key,
        valueJson: JSON.stringify(value),
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: runtimeSettings.key,
        set: {
          valueJson: JSON.stringify(value),
          updatedAt: Date.now(),
        },
      })
      .run();
  }

  deleteRuntimeSetting(key: string): void {
    this.db.delete(runtimeSettings).where(eq(runtimeSettings.key, key)).run();
  }

  private homeKey(prefix: string, channel: HomeChannelPlatform): string {
    return `${prefix}:${channel}`;
  }

  clearHomePairingState(channel: HomeChannelPlatform): void {
    this.deleteRuntimeSetting(this.homeKey("home_pairing_code", channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_failures", channel));
  }

  getHomePairingCodeInfo(
    channel: HomeChannelPlatform,
    ttlMs = 15 * 60_000,
    nowMs = Date.now(),
  ): { code: string; createdAt: number; expiresAt: number } {
    const codeKey = this.homeKey("home_pairing_code", channel);
    const failuresKey = this.homeKey("home_pairing_failures", channel);
    const existing = this.getRuntimeSetting<{
      code?: string;
      createdAt?: number;
      expiresAt?: number;
    }>(codeKey);
    if (
      existing?.code &&
      typeof existing.code === "string" &&
      typeof existing.expiresAt === "number" &&
      existing.expiresAt > nowMs
    ) {
      return {
        code: existing.code,
        createdAt: existing.createdAt ?? nowMs,
        expiresAt: existing.expiresAt,
      };
    }
    const code = `HATO-${randomBytes(5).toString("hex").toUpperCase()}`;
    const expiresAt = nowMs + Math.max(60_000, ttlMs);
    this.setRuntimeSetting(codeKey, { code, createdAt: nowMs, expiresAt });
    this.deleteRuntimeSetting(failuresKey);
    return { code, createdAt: nowMs, expiresAt };
  }

  getOrCreateHomePairingCode(
    channel: HomeChannelPlatform,
    ttlMs = 15 * 60_000,
    nowMs = Date.now(),
  ): string {
    return this.getHomePairingCodeInfo(channel, ttlMs, nowMs).code;
  }

  deleteHomePairingCode(channel: HomeChannelPlatform): void {
    this.deleteRuntimeSetting(this.homeKey("home_pairing_code", channel));
    this.deleteRuntimeSetting(this.homeKey("home_pairing_failures", channel));
  }

  verifyAndConsumeHomePairingCode(
    channel: HomeChannelPlatform,
    candidate: string,
    nowMs = Date.now(),
  ): boolean {
    const MAX_FAILURES = 5;
    const LOCKOUT_WINDOW_MS = 5 * 60_000;
    const codeKey = this.homeKey("home_pairing_code", channel);
    const failuresKey = this.homeKey("home_pairing_failures", channel);
    const failureState = this.getRuntimeSetting<{ count?: number; windowStartMs?: number }>(
      failuresKey,
    );
    if (
      failureState &&
      typeof failureState.count === "number" &&
      typeof failureState.windowStartMs === "number" &&
      nowMs - failureState.windowStartMs < LOCKOUT_WINDOW_MS &&
      failureState.count >= MAX_FAILURES
    ) {
      return false;
    }

    const stored = this.getRuntimeSetting<{ code?: string; expiresAt?: number }>(codeKey);
    if (!stored?.code || typeof stored.code !== "string") return false;
    if (typeof stored.expiresAt === "number" && nowMs > stored.expiresAt) {
      this.deleteRuntimeSetting(codeKey);
      return false;
    }

    const expected = Buffer.from(stored.code.trim().toUpperCase(), "utf8");
    const provided = Buffer.from(candidate.trim().toUpperCase(), "utf8");
    const matched =
      expected.length > 0 && expected.length === provided.length && timingSafeEqual(expected, provided);
    if (!matched) {
      const withinWindow =
        failureState &&
        typeof failureState.windowStartMs === "number" &&
        nowMs - failureState.windowStartMs < LOCKOUT_WINDOW_MS;
      this.setRuntimeSetting(failuresKey, {
        count: withinWindow ? (failureState.count ?? 0) + 1 : 1,
        windowStartMs: withinWindow ? failureState.windowStartMs : nowMs,
      });
      return false;
    }

    this.deleteRuntimeSetting(codeKey);
    this.deleteRuntimeSetting(failuresKey);
    return true;
  }
}
