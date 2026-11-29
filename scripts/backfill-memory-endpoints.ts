#!/usr/bin/env bun
/**
 * External sidecar migration script: backfill `memory_record_endpoint:<id>`
 * entries in SQLite `runtime_settings` for pre-upgrade `memory_sync_records`
 * that were written before endpoint provenance tracking was introduced.
 *
 * Usage:
 *   bun scripts/backfill-memory-endpoints.ts --db /path/to/hato.db --provider hindsight --endpoint http://127.0.0.1:8888 [--dry-run]
 *   bun scripts/backfill-memory-endpoints.ts --db /path/to/hato.db --provider memoryecho --config /path/to/hato.toml [--dry-run]
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parse as parseToml } from "smol-toml";
import { normalizeMemoryEndpointKey } from "../src/memory/store.js";

export interface BackfillMemoryEndpointsOptions {
  dbPath: string;
  provider: string;
  endpoint?: string;
  configPath?: string;
  dryRun?: boolean;
  overwrite?: boolean;
}

export interface BackfillMemoryEndpointsResult {
  db: string;
  provider: string;
  endpointKey: string;
  dryRun: boolean;
  scanned: number;
  backfilled: number;
  skippedExisting: number;
}

function resolveEndpointFromConfig(configPath: string, provider: string): string | undefined {
  const raw = readFileSync(configPath, "utf8");
  const parsed = parseToml(raw) as Record<string, unknown>;
  const memory = parsed.memory as Record<string, unknown> | undefined;
  const section = memory?.[provider] as Record<string, unknown> | undefined;
  const baseUrl = section?.base_url;
  return typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : undefined;
}

export function backfillMemoryEndpoints(
  opts: BackfillMemoryEndpointsOptions,
): BackfillMemoryEndpointsResult {
  const provider = opts.provider.trim();
  if (!provider) {
    throw new Error("--provider is required");
  }

  const rawEndpoint =
    opts.endpoint?.trim() ||
    (opts.configPath?.trim() ? resolveEndpointFromConfig(opts.configPath.trim(), provider) : undefined);
  const endpointKey = normalizeMemoryEndpointKey(rawEndpoint);
  if (!endpointKey) {
    throw new Error("Could not resolve a valid --endpoint (or base_url from --config)");
  }

  const dryRun = Boolean(opts.dryRun);
  const overwrite = Boolean(opts.overwrite);
  const db = new Database(opts.dbPath);

  try {
    const rows = db
      .query<{ id: string }, [string]>(
        "SELECT id FROM memory_sync_records WHERE provider = ? AND status != 'erased' ORDER BY created_at ASC",
      )
      .all(provider);

    const selectSetting = db.prepare<{ key: string }, [string]>(
      "SELECT key FROM runtime_settings WHERE key = ?",
    );
    const upsertSetting = db.prepare(
      "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    );

    let backfilled = 0;
    let skippedExisting = 0;
    const now = Date.now();
    const payload = JSON.stringify({ endpointKey });

    const tx = db.transaction(() => {
      for (const row of rows) {
        const settingKey = `memory_record_endpoint:${row.id}`;
        const existing = selectSetting.get(settingKey);
        if (existing && !overwrite) {
          skippedExisting++;
          continue;
        }
        if (!dryRun) {
          upsertSetting.run(settingKey, payload, now);
        }
        backfilled++;
      }
    });

    tx();

    return {
      db: opts.dbPath,
      provider,
      endpointKey,
      dryRun,
      scanned: rows.length,
      backfilled,
      skippedExisting,
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      db: { type: "string" },
      provider: { type: "string" },
      endpoint: { type: "string" },
      config: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    console.log(
      "Usage: bun scripts/backfill-memory-endpoints.ts --db <sqlite-path> --provider <hindsight|memoryecho> (--endpoint <url> | --config <hato.toml>) [--dry-run] [--overwrite]",
    );
    process.exit(0);
  }

  if (!values.db || !values.provider || (!values.endpoint && !values.config)) {
    console.error(
      "Usage: bun scripts/backfill-memory-endpoints.ts --db <sqlite-path> --provider <hindsight|memoryecho> (--endpoint <url> | --config <hato.toml>) [--dry-run] [--overwrite]",
    );
    process.exit(1);
  }

  const result = backfillMemoryEndpoints({
    dbPath: values.db,
    provider: values.provider,
    endpoint: values.endpoint,
    configPath: values.config,
    dryRun: values["dry-run"],
    overwrite: values.overwrite,
  });
  console.log(JSON.stringify(result));
}
