#!/usr/bin/env bun
/**
 * External sidecar migration script: backfill `memory_record_endpoint:<id>`
 * entries in SQLite `runtime_settings` for pre-upgrade `memory_sync_records`
 * that were written before endpoint provenance tracking was introduced.
 *
 * Zero external npm dependencies — runs directly via `bun` inside extracted
 * formal release archives without `node_modules`.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { normalizeMemoryEndpointKey } from "../src/memory/store.js";

const VALID_PROVIDERS = new Set(["hindsight", "memoryecho"]);

export interface BackfillMapEntry {
  id: string;
  endpoint: string;
  provider?: string;
}

export interface BackfillMemoryEndpointsOptions {
  dbPath: string;
  provider?: string;
  endpoint?: string;
  configPath?: string;
  ids?: string[];
  mapPath?: string;
  endpointMap?: Record<string, string> | BackfillMapEntry[];
  dryRun?: boolean;
  overwrite?: boolean;
  /**
   * Optional test hook invoked after pre-read inspection completes and right
   * before acquiring the `BEGIN IMMEDIATE` write transaction lock.
   */
  beforeWriteTransaction?: () => void;
}

export type BackfillRecordAction =
  | "backfill"
  | "overwrite"
  | "skip_existing"
  | "skip_erased";

export interface BackfillRecordReport {
  id: string;
  provider: string;
  bank: string;
  vaultId: string | null;
  externalMemoryId: string | null;
  currentEndpointKey: string | null;
  targetEndpointKey: string;
  action: BackfillRecordAction;
}

export interface BackfillMemoryEndpointsResult {
  db: string;
  provider?: string;
  endpointKey?: string;
  dryRun: boolean;
  scanned: number;
  backfilled: number;
  overwritten: number;
  skippedExisting: number;
  skippedErased: number;
  records: BackfillRecordReport[];
}

interface SyncRecordRow {
  id: string;
  provider: string;
  bank: string;
  vault_id: string | null;
  external_memory_id: string | null;
  status: string;
}

interface PlannedTarget {
  id: string;
  targetEndpointKey: string;
  expectedProvider?: string;
}

const HELP_TEXT = `Usage:
  # Backfill all non-erased records for a provider:
  bun scripts/backfill-memory-endpoints.ts --db <sqlite-path> --provider <hindsight|memoryecho> (--endpoint <url> | --config <hato.toml>) [--dry-run] [--overwrite]

  # Backfill specific record IDs (useful when a provider switched between multiple instances):
  bun scripts/backfill-memory-endpoints.ts --db <sqlite-path> --provider <hindsight|memoryecho> (--endpoint <url> | --config <hato.toml>) --id <record-id> [--id <record-id> ...] [--dry-run] [--overwrite]
  bun scripts/backfill-memory-endpoints.ts --db <sqlite-path> --provider <hindsight|memoryecho> (--endpoint <url> | --config <hato.toml>) --ids <id1,id2,...> [--dry-run] [--overwrite]

  # Backfill heterogeneous records from a JSON/TOML mapping file:
  bun scripts/backfill-memory-endpoints.ts --db <sqlite-path> --map <map.json> [--provider <hindsight|memoryecho>] [--dry-run] [--overwrite]

Map file formats:
  1. Object map:      { "mem_1": "https://a.example.com", "mem_2": "https://b.example.com" }
  2. Wrapped map:     { "records": { "mem_1": "https://a.example.com" } }
  3. Array of items:  [{ "id": "mem_1", "endpoint": "https://a.example.com", "provider": "memoryecho" }]

Options:
  --db <path>         Path to existing Hato SQLite database (must already exist)
  --provider <name>   Memory provider: "hindsight" or "memoryecho"
  --endpoint <url>    Target HTTP(S) memory service base URL
  --config <path>     Path to hato.toml to read [memory.<provider>].base_url via Bun.TOML
  --id <recordId>     Target record ID (repeatable)
  --ids <list>        Comma-separated target record IDs
  --map <path>        Path to JSON (or TOML) per-record endpoint mapping file
  --dry-run           Open DB read-only and preview planned actions without modifying SQLite
  --overwrite         Overwrite existing memory_record_endpoint:<id> mappings
  -h, --help          Show this help message`;

function validateProvider(raw: string, context = "provider"): string {
  const normalized = raw.trim();
  if (!VALID_PROVIDERS.has(normalized)) {
    throw new Error(
      `Invalid ${context}: "${raw}". Allowed providers: hindsight, memoryecho`,
    );
  }
  return normalized;
}

function validateAndNormalizeEndpointUrl(raw: string, context = "endpoint"): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${context} must not be empty`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${context} URL: "${raw}"`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(
      `Invalid ${context} URL "${raw}": must use http:// or https:// with a valid hostname`,
    );
  }
  const normalized = normalizeMemoryEndpointKey(trimmed);
  if (!normalized) {
    throw new Error(`Invalid ${context} URL: "${raw}"`);
  }
  return normalized;
}

function assertExistingFile(filePath: string, label: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error(`${label} path is required`);
  }
  if (!existsSync(trimmed) || !statSync(trimmed).isFile()) {
    throw new Error(`${label} not found or is not a regular file: ${trimmed}`);
  }
  return trimmed;
}

function resolveEndpointFromConfig(configPath: string, provider: string): string | undefined {
  const verifiedPath = assertExistingFile(configPath, "Config file");
  const raw = readFileSync(verifiedPath, "utf8");
  const parsed = Bun.TOML.parse(raw) as Record<string, unknown>;
  const memory = parsed.memory as Record<string, unknown> | undefined;
  const section = memory?.[provider] as Record<string, unknown> | undefined;
  const baseUrl = section?.base_url;
  return typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : undefined;
}

function parseMapEntriesFromUnknown(rawData: unknown, defaultProvider?: string): PlannedTarget[] {
  const targets: PlannedTarget[] = [];
  const seen = new Set<string>();

  const pushTarget = (rawId: unknown, rawEndpoint: unknown, rawProvider?: unknown) => {
    if (typeof rawId !== "string" || !rawId.trim()) {
      throw new Error("Map entry has an empty or non-string record id");
    }
    const id = rawId.trim();
    if (seen.has(id)) {
      throw new Error(`Duplicate record id in endpoint map: "${id}"`);
    }
    seen.add(id);

    if (typeof rawEndpoint !== "string") {
      throw new Error(`Map entry for "${id}" must have a string endpoint URL`);
    }
    const targetEndpointKey = validateAndNormalizeEndpointUrl(rawEndpoint, `endpoint for "${id}"`);

    let expectedProvider = defaultProvider;
    if (rawProvider !== undefined && rawProvider !== null) {
      if (typeof rawProvider !== "string") {
        throw new Error(`Map entry for "${id}" has non-string provider`);
      }
      const entryProvider = validateProvider(rawProvider, `provider for "${id}"`);
      if (defaultProvider && entryProvider !== defaultProvider) {
        throw new Error(
          `Map entry for "${id}" specifies provider "${entryProvider}", which conflicts with --provider "${defaultProvider}"`,
        );
      }
      expectedProvider = entryProvider;
    }

    targets.push({ id, targetEndpointKey, expectedProvider });
  };

  let normalizedInput = rawData;
  if (
    normalizedInput &&
    typeof normalizedInput === "object" &&
    !Array.isArray(normalizedInput) &&
    "records" in normalizedInput &&
    typeof (normalizedInput as Record<string, unknown>).records === "object" &&
    (normalizedInput as Record<string, unknown>).records !== null
  ) {
    normalizedInput = (normalizedInput as Record<string, unknown>).records;
  }

  if (Array.isArray(normalizedInput)) {
    for (const item of normalizedInput) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Map array entries must be objects with { id, endpoint, provider? }");
      }
      const obj = item as Record<string, unknown>;
      pushTarget(obj.id, obj.endpoint, obj.provider);
    }
  } else if (normalizedInput && typeof normalizedInput === "object") {
    for (const [id, val] of Object.entries(normalizedInput as Record<string, unknown>)) {
      if (typeof val === "string") {
        pushTarget(id, val);
      } else if (val && typeof val === "object" && !Array.isArray(val)) {
        const obj = val as Record<string, unknown>;
        pushTarget(id, obj.endpoint, obj.provider);
      } else {
        throw new Error(`Invalid mapping value for "${id}": expected URL string or { endpoint, provider? }`);
      }
    }
  } else {
    throw new Error("Endpoint map must be a JSON/TOML object or array");
  }

  if (targets.length === 0) {
    throw new Error("Endpoint map contains no record entries");
  }
  return targets;
}

function loadEndpointMapFile(mapPath: string, defaultProvider?: string): PlannedTarget[] {
  const verifiedPath = assertExistingFile(mapPath, "Mapping file");
  const raw = readFileSync(verifiedPath, "utf8");
  let parsed: unknown;
  if (verifiedPath.toLowerCase().endsWith(".toml")) {
    parsed = Bun.TOML.parse(raw);
  } else {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Failed to parse mapping file "${verifiedPath}" as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return parseMapEntriesFromUnknown(parsed, defaultProvider);
}

function parseStoredEndpointKey(valueJson: string | undefined): string | null {
  if (!valueJson) return null;
  try {
    const parsed = JSON.parse(valueJson) as { endpointKey?: unknown };
    return typeof parsed?.endpointKey === "string" && parsed.endpointKey.trim()
      ? parsed.endpointKey.trim()
      : null;
  } catch {
    return null;
  }
}

function buildProvenancePayload(
  targetEndpointKey: string,
  existingValueJson?: string,
): string {
  if (existingValueJson) {
    try {
      const parsed = JSON.parse(existingValueJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const next: Record<string, unknown> = {
          ...obj,
          endpointKey: targetEndpointKey,
        };
        if ("remoteRefs" in obj) {
          if (Array.isArray(obj.remoteRefs)) {
            next.remoteRefs = obj.remoteRefs.map((item) => {
              if (!item || typeof item !== "object" || Array.isArray(item)) {
                return item;
              }
              const ref = item as Record<string, unknown>;
              const hasRefEndpoint =
                typeof ref.endpointKey === "string" && ref.endpointKey.trim().length > 0;
              if (!hasRefEndpoint) {
                return { ...ref, endpointKey: targetEndpointKey };
              }
              return ref;
            });
          } else {
            delete next.remoteRefs;
          }
        }
        return JSON.stringify(next);
      }
    } catch {
      // Replace malformed JSON cleanly when --overwrite is explicitly set
    }
  }
  return JSON.stringify({ endpointKey: targetEndpointKey });
}

function assertRequiredTables(db: Database, dbPath: string): void {
  const existing = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_sync_records', 'runtime_settings')",
    )
    .all()
    .map((r) => r.name);
  if (!existing.includes("memory_sync_records") || !existing.includes("runtime_settings")) {
    throw new Error(
      `Database "${dbPath}" is missing required tables (memory_sync_records, runtime_settings)`,
    );
  }
}

function queryRowsByIds(db: Database, ids: string[]): Map<string, SyncRecordRow> {
  const byId = new Map<string, SyncRecordRow>();
  const chunkSize = 200;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .query<SyncRecordRow, string[]>(
        `SELECT id, provider, bank, vault_id, external_memory_id, status FROM memory_sync_records WHERE id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) {
      byId.set(row.id, row);
    }
  }
  return byId;
}

export function backfillMemoryEndpoints(
  opts: BackfillMemoryEndpointsOptions,
): BackfillMemoryEndpointsResult {
  const dbPath = assertExistingFile(opts.dbPath, "SQLite database file");
  const dryRun = Boolean(opts.dryRun);
  const overwrite = Boolean(opts.overwrite);

  const hasMapMode = Boolean(opts.mapPath?.trim()) || opts.endpointMap !== undefined;
  const hasIdsMode = opts.ids !== undefined;

  if (hasMapMode && (hasIdsMode || opts.endpoint?.trim() || opts.configPath?.trim())) {
    throw new Error("--map cannot be combined with --endpoint, --config, --id, or --ids");
  }

  const optionalProvider = opts.provider?.trim()
    ? validateProvider(opts.provider, "provider")
    : undefined;

  let singleProvider: string | undefined;
  let singleEndpointKey: string | undefined;
  let plannedTargets: PlannedTarget[] | null = null;

  if (hasMapMode) {
    plannedTargets = opts.mapPath?.trim()
      ? loadEndpointMapFile(opts.mapPath, optionalProvider)
      : parseMapEntriesFromUnknown(opts.endpointMap, optionalProvider);
    singleProvider = optionalProvider;
  } else {
    if (!optionalProvider) {
      throw new Error("--provider is required unless --map is provided");
    }
    singleProvider = optionalProvider;

    const rawEndpoint =
      opts.endpoint?.trim() ||
      (opts.configPath?.trim() ? resolveEndpointFromConfig(opts.configPath, singleProvider) : undefined);
    if (!rawEndpoint) {
      throw new Error("Could not resolve --endpoint (or [memory.<provider>].base_url from --config)");
    }
    singleEndpointKey = validateAndNormalizeEndpointUrl(rawEndpoint, "endpoint");

    if (hasIdsMode) {
      const cleanIds = [...new Set((opts.ids ?? []).map((id) => id.trim()).filter(Boolean))];
      if (cleanIds.length === 0) {
        throw new Error("--id / --ids must include at least one non-empty record ID");
      }
      plannedTargets = cleanIds.map((id) => ({
        id,
        targetEndpointKey: singleEndpointKey!,
        expectedProvider: singleProvider,
      }));
    }
  }

  const db = dryRun
    ? new Database(dbPath, { readonly: true, create: false })
    : new Database(dbPath, { readwrite: true, create: false });

  try {
    if (!dryRun) {
      db.exec("PRAGMA busy_timeout = 5000;");
    }
    assertRequiredTables(db, dbPath);

    let resolvedPairs: Array<{
      row: SyncRecordRow;
      targetEndpointKey: string;
      expectedProvider?: string;
    }> = [];

    if (plannedTargets) {
      const rowsById = queryRowsByIds(
        db,
        plannedTargets.map((t) => t.id),
      );
      const missingIds: string[] = [];
      const erasedIds: string[] = [];
      const mismatchedIds: string[] = [];
      const invalidProviderIds: string[] = [];

      for (const target of plannedTargets) {
        const row = rowsById.get(target.id);
        if (!row) {
          missingIds.push(target.id);
          continue;
        }
        if (row.status === "erased") {
          erasedIds.push(target.id);
          continue;
        }
        if (!VALID_PROVIDERS.has(row.provider)) {
          invalidProviderIds.push(`${target.id} (${row.provider})`);
          continue;
        }
        if (target.expectedProvider && row.provider !== target.expectedProvider) {
          mismatchedIds.push(
            `${target.id} (expected=${target.expectedProvider}, actual=${row.provider})`,
          );
          continue;
        }
        resolvedPairs.push({
          row,
          targetEndpointKey: target.targetEndpointKey,
          expectedProvider: target.expectedProvider,
        });
      }

      const problems: string[] = [];
      if (missingIds.length > 0) problems.push(`unknown record IDs: ${missingIds.join(", ")}`);
      if (erasedIds.length > 0) problems.push(`erased record IDs: ${erasedIds.join(", ")}`);
      if (invalidProviderIds.length > 0) {
        problems.push(`unsupported providers on IDs: ${invalidProviderIds.join(", ")}`);
      }
      if (mismatchedIds.length > 0) {
        problems.push(`provider-mismatched IDs: ${mismatchedIds.join(", ")}`);
      }
      if (problems.length > 0) {
        throw new Error(`Refusing backfill due to ${problems.join("; ")}`);
      }
    } else {
      const rows = db
        .query<SyncRecordRow, [string]>(
          "SELECT id, provider, bank, vault_id, external_memory_id, status FROM memory_sync_records WHERE provider = ? AND status != 'erased' ORDER BY created_at ASC, id ASC",
        )
        .all(singleProvider!);
      resolvedPairs = rows.map((row) => ({
        row,
        targetEndpointKey: singleEndpointKey!,
        expectedProvider: singleProvider,
      }));
    }

    const selectSetting = db.prepare<{ value_json: string }, [string]>(
      "SELECT value_json FROM runtime_settings WHERE key = ?",
    );

    let records: BackfillRecordReport[] = [];
    let backfilled = 0;
    let overwritten = 0;
    let skippedExisting = 0;
    let skippedErased = 0;

    for (const { row, targetEndpointKey } of resolvedPairs) {
      const settingKey = `memory_record_endpoint:${row.id}`;
      const existing = selectSetting.get(settingKey);
      const currentEndpointKey = parseStoredEndpointKey(existing?.value_json);
      const hasExistingEndpoint = currentEndpointKey !== null;

      let action: BackfillRecordAction;
      if (hasExistingEndpoint && !overwrite) {
        action = "skip_existing";
        skippedExisting++;
      } else if (hasExistingEndpoint) {
        action = "overwrite";
        overwritten++;
      } else {
        action = "backfill";
        backfilled++;
      }

      records.push({
        id: row.id,
        provider: row.provider,
        bank: row.bank,
        vaultId: row.vault_id,
        externalMemoryId: row.external_memory_id,
        currentEndpointKey,
        targetEndpointKey,
        action,
      });
    }

    if (!dryRun) {
      opts.beforeWriteTransaction?.();

      if (resolvedPairs.length > 0) {
        const selectSyncRow = db.prepare<SyncRecordRow, [string]>(
          "SELECT id, provider, bank, vault_id, external_memory_id, status FROM memory_sync_records WHERE id = ?",
        );
        const insertIgnoreSetting = db.prepare(
          "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
        );
        const fillMissingEndpointSetting = db.prepare(
          "UPDATE runtime_settings SET value_json = ?, updated_at = ? WHERE key = ? AND value_json = ?",
        );
        const upsertOverwriteSetting = db.prepare(
          "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        );

        const tx = db.transaction(() => {
          const txRecords: BackfillRecordReport[] = [];
          let txBackfilled = 0;
          let txOverwritten = 0;
          let txSkippedExisting = 0;
          let txSkippedErased = 0;
          const now = Date.now();

          for (const { row: preReadRow, targetEndpointKey, expectedProvider } of resolvedPairs) {
            const liveRow = selectSyncRow.get(preReadRow.id);
            const settingKey = `memory_record_endpoint:${preReadRow.id}`;
            if (!liveRow || liveRow.status === "erased") {
              const existingAfterErase = selectSetting.get(settingKey);
              const refRow = liveRow ?? preReadRow;
              txSkippedErased++;
              txRecords.push({
                id: preReadRow.id,
                provider: refRow.provider,
                bank: refRow.bank,
                vaultId: refRow.vault_id,
                externalMemoryId: refRow.external_memory_id,
                currentEndpointKey: parseStoredEndpointKey(existingAfterErase?.value_json),
                targetEndpointKey,
                action: "skip_erased",
              });
              continue;
            }

            if (
              !VALID_PROVIDERS.has(liveRow.provider) ||
              (expectedProvider && liveRow.provider !== expectedProvider)
            ) {
              throw new Error(
                `Refusing backfill due to concurrent provider change on "${liveRow.id}" (actual=${liveRow.provider})`,
              );
            }

            const existing = selectSetting.get(settingKey);
            const currentEndpointKey = parseStoredEndpointKey(existing?.value_json);
            const hasExistingEndpoint = currentEndpointKey !== null;
            let action: BackfillRecordAction;

            if (!overwrite) {
              if (!existing || hasExistingEndpoint) {
                const payload = JSON.stringify({ endpointKey: targetEndpointKey });
                const info = insertIgnoreSetting.run(settingKey, payload, now);
                if (info.changes === 1) {
                  action = "backfill";
                  txBackfilled++;
                } else {
                  action = "skip_existing";
                  txSkippedExisting++;
                }
              } else {
                const payload = buildProvenancePayload(targetEndpointKey, existing.value_json);
                const info = fillMissingEndpointSetting.run(
                  payload,
                  now,
                  settingKey,
                  existing.value_json,
                );
                if (info.changes === 1) {
                  action = "backfill";
                  txBackfilled++;
                } else {
                  action = "skip_existing";
                  txSkippedExisting++;
                }
              }
            } else {
              const payload = buildProvenancePayload(targetEndpointKey, existing?.value_json);
              const info = upsertOverwriteSetting.run(settingKey, payload, now);
              if (info.changes === 0) {
                action = "skip_existing";
                txSkippedExisting++;
              } else if (hasExistingEndpoint) {
                action = "overwrite";
                txOverwritten++;
              } else {
                action = "backfill";
                txBackfilled++;
              }
            }

            txRecords.push({
              id: liveRow.id,
              provider: liveRow.provider,
              bank: liveRow.bank,
              vaultId: liveRow.vault_id,
              externalMemoryId: liveRow.external_memory_id,
              currentEndpointKey,
              targetEndpointKey,
              action,
            });
          }

          records = txRecords;
          backfilled = txBackfilled;
          overwritten = txOverwritten;
          skippedExisting = txSkippedExisting;
          skippedErased = txSkippedErased;
        });

        tx.immediate();
      }
    }

    const result: BackfillMemoryEndpointsResult = {
      db: dbPath,
      ...(singleProvider ? { provider: singleProvider } : {}),
      ...(singleEndpointKey ? { endpointKey: singleEndpointKey } : {}),
      dryRun,
      scanned: records.length,
      backfilled,
      overwritten,
      skippedExisting,
      skippedErased,
      records,
    };
    return result;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        db: { type: "string" },
        provider: { type: "string" },
        endpoint: { type: "string" },
        config: { type: "string" },
        id: { type: "string", multiple: true },
        ids: { type: "string" },
        map: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        overwrite: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    });

    if (values.help) {
      console.log(HELP_TEXT);
      process.exit(0);
    }

    if (!values.db) {
      console.error(HELP_TEXT);
      process.exit(1);
    }

    const hasIdFlags = values.id !== undefined || values.ids !== undefined;
    const collectedIds = hasIdFlags
      ? [
          ...(values.id ?? []),
          ...(values.ids ? values.ids.split(",") : []),
        ]
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    if (hasIdFlags && (!collectedIds || collectedIds.length === 0)) {
      throw new Error("--id / --ids was provided without any non-empty record ID");
    }

    if (!values.map && (!values.provider || (!values.endpoint && !values.config))) {
      console.error(HELP_TEXT);
      process.exit(1);
    }

    const result = backfillMemoryEndpoints({
      dbPath: values.db,
      provider: values.provider,
      endpoint: values.endpoint,
      configPath: values.config,
      ids: collectedIds,
      mapPath: values.map,
      dryRun: values["dry-run"],
      overwrite: values.overwrite,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
