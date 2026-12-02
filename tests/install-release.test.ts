import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("remote installer verifies release assets before copying files into the target", () => {
  const dir = mkdtempSync(join(tmpdir(), "hato-release-install-"));
  try {
    const name = "hato-v1.2.3";
    const archive = name + ".tar.gz";
    const bin = join(dir, "bin");
    mkdirSync(bin);
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "package.json"), '{"name":"hato-test"}');
    execFileSync("tar", ["-czf", join(dir, archive), "-C", dir, name]);
    const sha = createHash("sha256").update(readFileSync(join(dir, archive))).digest("hex");
    const script = readFileSync(resolve("scripts/install.sh"), "utf8");
    const calls = join(dir, "requests");
    const manifest = join(dir, "SHA256SUMS");
    writeFileSync(join(bin, "curl"), `#!/bin/sh
set -eu
url=''
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://*) url=$1 ;;
    -o) shift; out=$1 ;;
  esac
  shift
done
printf '%s\\n' "$url" >> "$FIXTURE/requests"
case "$url" in
  https://api.github.com/*/releases/latest)
    case "$LATEST" in
      unavailable) exit 22 ;;
      partial) printf '%s\\n' '{"tag_name":"v1.2.3"}'; exit 18 ;;
      valid) printf '%s\\n' '{"tag_name":"v1.2.3"}' ;;
    esac ;;
  */hato-v1.2.3.tar.gz) cp "$FIXTURE/hato-v1.2.3.tar.gz" "$out" ;;
  */SHA256SUMS) [ -f "$FIXTURE/SHA256SUMS" ] || exit 22; cp "$FIXTURE/SHA256SUMS" "$out" ;;
  *) exit 22 ;;
esac
`, { mode: 0o755 });
    const mirror = ["--release-url", "https://mirror.invalid/builds"];
    const allow = "--allow-unverified-mirror";
    const run = (label: string, expectedSuccess: boolean, checksum: string | null, args: string[] = [], latest = "valid") => {
      const target = join(dir, label);
      rmSync(manifest, { force: true });
      if (checksum !== null) writeFileSync(manifest, checksum);
      writeFileSync(calls, "");
      const result = spawnSync("bash", ["-s", "--", "--dir", target, "--skip-setup", "--no-bin", ...args], {
        input: script, encoding: "utf8", cwd: dir,
        env: {
          PATH: bin + ":" + process.env.PATH, HOME: process.env.HOME,
          HATO_INSTALL_SYNC_ONLY: "1", FIXTURE: dir, LATEST: latest,
        },
      });
      assert.ifError(result.error);
      assert.equal(result.status === 0, expectedSuccess, label + "\n" + result.stdout + result.stderr);
      assert.equal(existsSync(join(target, "package.json")), expectedSuccess, label);
      return readFileSync(calls, "utf8").trim().split("\n");
    };

    for (const latest of ["unavailable", "partial"]) {
      const requests = run("latest-" + latest, false, null, [], latest);
      assert.deepEqual(requests, ["https://api.github.com/repos/peach0x33a/hato/releases/latest"]);
    }
    run("official-missing", false, null);
    run("official-no-entry", false, sha + "  unrelated.tar.gz\n");
    run("official-mismatch", false, "0".repeat(64) + "  " + archive + "\n");
    run("official-opt-out", false, null, [allow]);
    run("mirror-missing", false, null, mirror);
    run("mirror-opt-out", true, null, [...mirror, allow]);
    run("mirror-opt-out-mismatch", false, "0".repeat(64) + "  " + archive + "\n", [...mirror, allow]);
    run("official-valid", true, sha + "  " + archive + "\n");
    const mirrored = run("mirror-valid", true, sha.toUpperCase() + " *" + archive + "\n", ["--version", "1.2.3", ...mirror]);
    assert.deepEqual(mirrored, ["https://mirror.invalid/builds/" + archive, "https://mirror.invalid/builds/SHA256SUMS"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
