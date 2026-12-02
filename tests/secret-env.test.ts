import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("removing the managed env file revokes Bun's preload and restores independent environment values", () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-preloaded-env-"));
  try {
    const managed = join(dir, "home");
    const alias = join(dir, "home-alias");
    const other = join(dir, "other");
    mkdirSync(managed);
    mkdirSync(other);
    symlinkSync(managed, alias, "dir");
    const contents = "HATO_TEST_PRELOADED_TOKEN=file-value\nHATO_TEST_INHERITED_TOKEN=file-value\n";
    writeFileSync(join(other, ".env"), contents);
    for (const cwd of [managed, other]) {
      writeFileSync(join(managed, ".env"), contents);
      const observed = execFileSync(process.execPath, ["-e", `
        import { unlinkSync } from "node:fs";
        // Match hato's entry point: paths is imported before changing to the package root.
        await import(process.argv[1]);
        process.chdir(process.argv[2]);
        const { loadSecretEnv, reloadSecretEnv } = await import(process.argv[3]);
        const path = process.env.HATO_HOME + "/.env";
        const pair = () => [process.env.HATO_TEST_PRELOADED_TOKEN, process.env.HATO_TEST_INHERITED_TOKEN];
        const initial = pair();
        loadSecretEnv(path);
        const loaded = pair();
        reloadSecretEnv(path);
        unlinkSync(path);
        reloadSecretEnv(path);
        console.log(JSON.stringify([initial, loaded, pair()]));
      `, resolve("src/config/paths.ts"), process.cwd(), resolve("src/config/secrets.ts")], {
        cwd, encoding: "utf8", env: { HATO_HOME: alias, HATO_TEST_INHERITED_TOKEN: "system-value" },
      });
      const inherited = ["file-value", "system-value"];
      assert.deepEqual(JSON.parse(observed), [
        inherited, inherited, [cwd === managed ? null : "file-value", "system-value"],
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
