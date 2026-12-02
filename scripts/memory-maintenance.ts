#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";

const usage = `bun scripts/memory-maintenance.ts scrub-erased --db <existing.db> [--dry-run]
bun scripts/memory-maintenance.ts bind-notebook --db <existing.db> --id <entry-id> --provider <name> --endpoint <original-url> [--vault <original-vault>] [--remote-id <confirmed-id>] [--dry-run]

scrub-erased clears derived text and source IDs from previously forgotten ledger rows.
bind-notebook records the verified original endpoint of one existing notebook index.`;

function run(args: string[]): void {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      db: { type: "string" }, id: { type: "string" }, provider: { type: "string" },
      endpoint: { type: "string" }, vault: { type: "string" }, "remote-id": { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" },
    },
  });
  if (values.help) { console.log(usage); return; }
  const [command] = positionals;
  if (positionals.length !== 1 || !values.db || !["scrub-erased", "bind-notebook"].includes(command!)) {
    throw new Error(usage);
  }
  const dryRun = values["dry-run"] === true;
  const db = new Database(values.db, dryRun ? { readonly: true } : { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const work = db.transaction(() => {
      if (command === "scrub-erased") {
        if (values.id || values.provider || values.endpoint || values.vault || values["remote-id"]) throw new Error(usage);
        const where = "status = 'erased' AND (content <> '' OR source_msg_ids_json <> '[]')";
        const result = db.query<{ count: number }, []>(
          `SELECT count(*) AS count FROM memory_sync_records WHERE ${where}`,
        ).get()!;
        if (!dryRun) {
          db.run(`UPDATE memory_sync_records SET content = '', source_msg_ids_json = '[]' WHERE ${where}`);
        }
        return result.count;
      }

      if (!values.id || !values.provider || !values.endpoint) throw new Error(usage);
      const target = new URL(values.endpoint);
      if (!["https:", "http:"].includes(target.protocol) || target.username || target.password || target.hash) {
        throw new Error("Expected an HTTP(S) endpoint without credentials or a fragment");
      }
      const endpoint = target.origin + target.pathname.replace(/\/+$/, "") + target.search;
      const entry = db.query<{ remote: string | null; vault: string | null }, [string, string]>(
        "SELECT external_memory_id remote, memory_vault_id vault FROM notebook_entries WHERE id = ? AND memory_provider = ?",
      ).get(values.id, values.provider);
      if (!entry) throw new Error("No indexed entry matches this ID and provider");
      const remote = entry.remote || values["remote-id"]?.trim();
      const vault = entry.vault || values.vault?.trim();
      if (!remote || !vault) throw new Error("The original index ID and vault must be known; supply --remote-id or --vault after verification");
      if ((values["remote-id"] && values["remote-id"] !== remote) || (values.vault && values.vault !== vault)) {
        throw new Error("The supplied index ID or vault conflicts with the existing record");
      }
      const key = `notebook_index_endpoint:${values.id}`;
      const existing = db.query<{ value_json: string }, [string]>("SELECT value_json FROM runtime_settings WHERE key = ?").get(key);
      if (existing && JSON.parse(existing.value_json) !== endpoint) {
        throw new Error("Another endpoint is already bound to this entry");
      }
      if (existing && entry.remote && entry.vault) return 0;
      if (!dryRun) {
        if (!existing) db.run("INSERT INTO runtime_settings(key,value_json,updated_at) VALUES (?,?,?)", [key, JSON.stringify(endpoint), Date.now()]);
        db.run("UPDATE notebook_entries SET external_memory_id = ?, memory_vault_id = ? WHERE id = ?", [remote, vault, values.id]);
      }
      return 1;
    });
    console.log(JSON.stringify({ dryRun, affected: dryRun ? work.deferred() : work.immediate() }));
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try { run(process.argv.slice(2)); }
  catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
