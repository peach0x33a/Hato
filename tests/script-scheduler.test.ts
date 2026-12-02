import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import {
  buildSanitizedScriptEnv,
  isValidCronExpression,
  matchesCronExpression,
  nextCronTime,
  ScriptScheduler,
} from "../src/dispatch/script-scheduler.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { parseLocalDateTimeToEpochMs } from "../src/time/clock.js";

describe("script-scheduler", () => {
  test("matchesCronExpression evaluates 5-field cron expressions in target timezone", () => {
    // 2026-11-21 09:30 Asia/Singapore (Saturday = 6)
    const ts = parseLocalDateTimeToEpochMs("2026-11-21 09:30", "Asia/Singapore")!;
    expect(matchesCronExpression("30 9 * * *", ts, "Asia/Singapore")).toBe(true);
    expect(matchesCronExpression("*/15 9 * * 6", ts, "Asia/Singapore")).toBe(true);
    expect(matchesCronExpression("0 9 * * *", ts, "Asia/Singapore")).toBe(false);
    expect(matchesCronExpression("30 9 * * 1-5", ts, "Asia/Singapore")).toBe(false);
  });

  test("next cron occurrence handles annual dates, DST gaps and the repeated hour", () => {
    const next = (cron: string, after: string) => nextCronTime(cron, Date.parse(after), "America/New_York");
    expect(next("30 9 10 12 *", "2026-01-01T10:00:00Z")).toBe(Date.parse("2026-12-10T14:30:00Z"));
    expect(next("30 2 * * *", "2026-03-08T05:00:00Z")).toBe(Date.parse("2026-03-09T06:30:00Z"));
    expect(next("30 1 * * *", "2026-11-01T05:40:00Z")).toBe(Date.parse("2026-11-01T06:30:00Z"));
    expect(next("0 0 29 2 */7", "2026-01-01T00:00:00Z")).toBe(Date.parse("2032-02-29T05:00:00Z"));
    expect(next("0 0 29 2 */7", "2032-03-01T00:00:00Z")).toBe(Date.parse("2060-02-29T05:00:00Z"));
    expect(next("30 2 8-14 3 */7", "2026-01-01T00:00:00Z")).toBeNull(); // always inside the DST gap
    expect(next("0 0 31 2 *", "2026-01-01T00:00:00Z")).toBeNull();
  });

  test("fall-back runs both physical 01:30 minutes and a restart repeats neither", async () => {
    const db = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(db.db);
      const cfg = createDefaultHatoConfig();
      cfg.owner.timezone = "America/New_York";
      const job = repo.registerScript({
        name: "job", ticketId: "t", scriptPath: "/job", cronExpr: "30 1 * * *", notifyChannel: "tg",
      });
      const make = () => new ScriptScheduler({
        repo, getHatoConfig: () => cfg, runScript: async () => ({ exitCode: 0, stdoutTail: "", stderrTail: "" }),
      });
      const first = Date.parse("2026-11-01T05:30:00Z");
      const second = Date.parse("2026-11-01T06:30:00Z");
      const scheduler = make();
      await scheduler.tick(first);
      await scheduler.dispose();
      const restored = make();
      await restored.tick(first + 20_000);
      await restored.tick(second);
      await restored.tick(second + 20_000);
      await restored.dispose();
      expect(repo.listJobRuns(job.id).map((run) => run.ranAt).sort()).toEqual([first, second]);
    } finally {
      db.close();
    }
  });

  test("catch-up runs each script serially and stops after its fifth failure", async () => {
    const db = openDatabase(":memory:");
    try {
      const repo = new HatoRepository(db.db);
      const script = repo.registerScript({ name: "job", ticketId: "t", scriptPath: "/job", cronExpr: "* * * * *", notifyChannel: "tg" });
      let concurrent = 0, peak = 0;
      const scheduler = new ScriptScheduler({
        repo, getHatoConfig: createDefaultHatoConfig,
        runScript: async () => {
          peak = Math.max(peak, ++concurrent);
          await Promise.resolve();
          concurrent--;
          return { exitCode: 1, stdoutTail: "", stderrTail: "failed" };
        },
      });
      await scheduler.tick(60_000);
      await scheduler.tick(7 * 60_000);
      expect(peak).toBe(1);
      expect(repo.getScript(script.id)?.enabled).toBe(false);
      expect(repo.listJobRuns(script.id)).toHaveLength(5);
    } finally {
      db.close();
    }
  });

  test("dispose drains or cancels an in-flight run and prevents later dispatch", async () => {
    for (const cancel of [false, true]) {
      const db = openDatabase(":memory:");
      try {
        const repo = new HatoRepository(db.db);
        const script = repo.registerScript({ name: "job", ticketId: "t", scriptPath: "/job", cronExpr: "* * * * *", notifyChannel: "tg" });
        const gate = Promise.withResolvers<void>();
        let cancelled = false;
        const scheduler = new ScriptScheduler({
          repo, getHatoConfig: createDefaultHatoConfig,
          runScript: async (_path, _secrets, signal) => {
            signal.addEventListener("abort", () => { cancelled = true; gate.resolve(); });
            await gate.promise;
            return { exitCode: cancelled ? 1 : 0, stdoutTail: "", stderrTail: "" };
          },
        });
        const tick = scheduler.tick(60_000);
        const drain = scheduler.dispose(cancel ? 1 : 1_000);
        await scheduler.tick(120_000);
        if (!cancel) gate.resolve();
        await Promise.all([drain, tick]);
        expect(cancelled).toBe(cancel);
        expect(repo.listJobRuns(script.id).map((run) => run.exitCode)).toEqual([cancel ? 1 : 0]);
      } finally {
        db.close();
      }
    }
  });

  test("disposal stops a live scheduled script before its run is finalized", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-script-stop-"));
    const db = openDatabase(":memory:");
    const repo = new HatoRepository(db.db);
    const scheduler = new ScriptScheduler({ repo, getHatoConfig: createDefaultHatoConfig });
    try {
      const scriptPath = join(dir, "wait.sh");
      const pidFile = join(dir, "pid");
      writeFileSync(scriptPath, 'echo $$ > pid\nexec sleep 30\n');
      const script = repo.registerScript({ name: "wait", ticketId: "t", scriptPath, cronExpr: "* * * * *", notifyChannel: "tg" });
      const run = scheduler.tick(60_000);
      const deadline = Date.now() + 3_000;
      while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(10);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await scheduler.dispose(1);
      await run;
      expect(repo.listJobRuns(script.id)[0]?.exitCode).toBe(1);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await scheduler.dispose(1);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ScriptScheduler executes due scripts, records job_runs, and auto-disables after 5 failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-script-"));
    try {
      const dbHandle = openDatabase(join(dir, "test.db"));
      const repo = new HatoRepository(dbHandle.db);
      const cfg = createDefaultHatoConfig();
      cfg.owner.timezone = "Asia/Singapore";

      const registered = repo.registerScript({
        ticketId: "t_1",
        name: "daily-check",
        scriptPath: "/tmp/check.sh",
        cronExpr: "30 9 * * *",
        notifyChannel: "tg",
      });

      const notices: string[] = [];
      let nextExit = 0;
      const scheduler = new ScriptScheduler({
        getHatoConfig: () => cfg,
        repo,
        runScript: async () => ({
          exitCode: nextExit,
          stdoutTail: nextExit === 0 ? "all good" : "",
          stderrTail: nextExit === 0 ? "" : "boom",
        }),
        onScriptOutput: async ({ name, exitCode, stdoutTail }) => {
          notices.push(`${name}:${exitCode}:${stdoutTail}`);
        },
      });

      const ts = parseLocalDateTimeToEpochMs("2026-11-21 09:30", "Asia/Singapore")!;
      await scheduler.tick(ts);
      // Same minute deduplicated
      await scheduler.tick(ts + 10_000);

      expect(notices).toEqual(["daily-check:0:all good"]);
      expect(repo.listJobRuns(registered.id)).toHaveLength(1);

      // 5 consecutive failures auto-disable script
      nextExit = 1;
      for (let i = 1; i <= 5; i++) {
        await scheduler.tick(ts + i * 24 * 3600 * 1000);
      }
      const afterFail = repo.listScripts(10).find((s) => s.id === registered.id)!;
      expect(afterFail.consecutiveFailures).toBe(5);
      expect(afterFail.enabled).toBe(false);

      dbHandle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isValidCronExpression validates 5-field cron syntax and bounds", () => {
    expect(isValidCronExpression("*/5 * * * *")).toBe(true);
    expect(isValidCronExpression("0 9 * * 1-5")).toBe(true);
    expect(isValidCronExpression("1,15,30 0-23/2 1-31 1-12 0-7")).toBe(true);

    expect(isValidCronExpression("* * * *")).toBe(false);
    expect(isValidCronExpression("60 * * * *")).toBe(false);
    expect(isValidCronExpression("* 24 * * *")).toBe(false);
    expect(isValidCronExpression("* * 0 * *")).toBe(false);
    expect(isValidCronExpression("* * * 13 *")).toBe(false);
    expect(isValidCronExpression("5-2 * * * *")).toBe(false);
    expect(isValidCronExpression("*/0 * * * *")).toBe(false);
    expect(isValidCronExpression("0x10 * * * *")).toBe(false);
  });

  test("buildSanitizedScriptEnv blocks dangerous loader keys and blockedSecrets", () => {
    const env = buildSanitizedScriptEnv(
      ["RSS_API_KEY", "TG_BOT_TOKEN", "LD_PRELOAD", "NODE_OPTIONS", "HATO_HOME"],
      {
        PATH: "/usr/bin",
        RSS_API_KEY: "rss-secret",
        TG_BOT_TOKEN: "tg-secret",
        LD_PRELOAD: "/tmp/evil.so",
        NODE_OPTIONS: "--require /tmp/evil.js",
        HATO_HOME: "/tmp/hato",
      },
      new Set(["TG_BOT_TOKEN"]),
    );

    expect(env.PATH).toBe("/usr/bin");
    expect(env.RSS_API_KEY).toBe("rss-secret");
    expect(env.TG_BOT_TOKEN).toBeUndefined();
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.HATO_HOME).toBeUndefined();
  });

  test("ScriptScheduler catches up missed minutes and deduplicates same-minute restarts via job_runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-sched-catchup-"));
    try {
      const dbHandle = openDatabase(join(dir, "test.db"));
      const repo = new HatoRepository(dbHandle.db);
      const cfg = createDefaultHatoConfig();
      cfg.owner.timezone = "Asia/Singapore";

      const registered = repo.registerScript({
        ticketId: "t_catchup",
        name: "catchup-job",
        scriptPath: join(dir, "job.sh"),
        cronExpr: "*/1 * * * *",
        notifyChannel: "tg",
      });

      const scheduler1 = new ScriptScheduler({
        getHatoConfig: () => cfg,
        repo,
        runScript: async () => ({ exitCode: 0, stdoutTail: "", stderrTail: "" }),
      });

      const t0 = parseLocalDateTimeToEpochMs("2026-11-21 10:00", "Asia/Singapore")!;
      await scheduler1.tick(t0);
      expect(repo.listJobRuns(registered.id, 10)).toHaveLength(1);

      // Jump forward 3 minutes: should catch up 10:01, 10:02, and 10:03
      await scheduler1.tick(t0 + 3 * 60_000);
      expect(repo.listJobRuns(registered.id, 10)).toHaveLength(4);

      // Simulate process restart in the same minute (10:03): should not re-run
      const scheduler2 = new ScriptScheduler({
        getHatoConfig: () => cfg,
        repo,
        runScript: async () => ({ exitCode: 0, stdoutTail: "", stderrTail: "" }),
      });
      await scheduler2.tick(t0 + 3 * 60_000 + 20_000);
      expect(repo.listJobRuns(registered.id, 10)).toHaveLength(4);

      dbHandle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("matchesCronExpression uses Vixie OR semantics when both DOM and DOW are restricted and handles stepped wildcards", () => {
    const tz = "Asia/Singapore";
    // 0 9 1 * 1 => 09:00 on the 1st of the month OR on Monday
    const mondayNot1st = parseLocalDateTimeToEpochMs("2026-11-23 09:00", tz)!; // Monday Nov 23
    const firstNotMonday = parseLocalDateTimeToEpochMs("2026-12-01 09:00", tz)!; // Tuesday Dec 1
    const bothFirstAndMonday = parseLocalDateTimeToEpochMs("2026-06-01 09:00", tz)!; // Monday Jun 1
    const neither = parseLocalDateTimeToEpochMs("2026-11-24 09:00", tz)!; // Tuesday Nov 24

    expect(matchesCronExpression("0 9 1 * 1", mondayNot1st, tz)).toBe(true);
    expect(matchesCronExpression("0 9 1 * 1", firstNotMonday, tz)).toBe(true);
    expect(matchesCronExpression("0 9 1 * 1", bothFirstAndMonday, tz)).toBe(true);
    expect(matchesCronExpression("0 9 1 * 1", neither, tz)).toBe(false);

    // Stepped wildcard in DOW with plain * in DOM: only DOW governs (Sun=0, Tue=2, Thu=4, Sat=6)
    expect(matchesCronExpression("0 9 * * */2", mondayNot1st, tz)).toBe(false); // Monday = 1
    expect(matchesCronExpression("0 9 * * */2", neither, tz)).toBe(true); // Tuesday = 2

    // Stepped wildcard in DOM with plain * in DOW: only DOM governs (1, 3, 5, ..., 23)
    expect(matchesCronExpression("0 9 */2 * *", mondayNot1st, tz)).toBe(true); // 23rd
    expect(matchesCronExpression("0 9 */2 * *", neither, tz)).toBe(false); // 24th

    // Stepped wildcard in DOM + restricted DOW: Vixie DOM_STAR -> AND semantics
    // 0 9 */1 * 1 => ONLY Mondays (every day AND Monday)
    expect(matchesCronExpression("0 9 */1 * 1", mondayNot1st, tz)).toBe(true); // Monday Nov 23
    expect(matchesCronExpression("0 9 */1 * 1", neither, tz)).toBe(false); // Tuesday Nov 24
    expect(matchesCronExpression("0 9 */1 * 1", firstNotMonday, tz)).toBe(false); // Tuesday Dec 1

    // 0 9 */2 * 1 => odd-day Mondays only
    const evenDayMonday = parseLocalDateTimeToEpochMs("2026-11-16 09:00", tz)!; // Monday Nov 16
    expect(matchesCronExpression("0 9 */2 * 1", mondayNot1st, tz)).toBe(true); // odd-day Monday (Nov 23)
    expect(matchesCronExpression("0 9 */2 * 1", evenDayMonday, tz)).toBe(false); // even-day Monday (Nov 16)
    expect(matchesCronExpression("0 9 */2 * 1", firstNotMonday, tz)).toBe(false); // odd-day Tuesday (Dec 1)

    // Restricted DOM + stepped wildcard in DOW: Vixie DOW_STAR -> AND semantics
    // 0 9 1 * */2 => 1st of month when DOW is Sun(0)/Tue(2)/Thu(4)/Sat(6)
    expect(matchesCronExpression("0 9 1 * */2", firstNotMonday, tz)).toBe(true); // 1st on Tuesday Dec 1
    expect(matchesCronExpression("0 9 1 * */2", bothFirstAndMonday, tz)).toBe(false); // 1st on Monday Jun 1
    expect(matchesCronExpression("0 9 1 * */2", neither, tz)).toBe(false); // 24th on Tuesday Nov 24
  });

  test("ScriptScheduler executes all 51+ every-minute scripts without 50-item cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hato-sched-51-"));
    try {
      const dbHandle = openDatabase(join(dir, "test.db"));
      const repo = new HatoRepository(dbHandle.db);
      const cfg = createDefaultHatoConfig();
      cfg.owner.timezone = "Asia/Singapore";

      const ids: string[] = [];
      for (let i = 1; i <= 51; i++) {
        const rec = repo.registerScript({
          ticketId: `t_${i}`,
          name: `job-${i}`,
          scriptPath: join(dir, `job-${i}.sh`),
          cronExpr: "* * * * *",
          notifyChannel: "tg",
        });
        ids.push(rec.id);
      }

      const executed: string[] = [];
      const scheduler = new ScriptScheduler({
        getHatoConfig: () => cfg,
        repo,
        runScript: async (scriptPath) => {
          executed.push(scriptPath);
          return { exitCode: 0, stdoutTail: "", stderrTail: "" };
        },
      });

      const ts = parseLocalDateTimeToEpochMs("2026-11-21 12:00", "Asia/Singapore")!;
      await scheduler.tick(ts);
      expect(executed).toHaveLength(51);
      for (const id of ids) {
        expect(repo.listJobRuns(id, 5)).toHaveLength(1);
      }

      dbHandle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("matchesCronExpression handles Sunday DOW ranges (7, 5-7, 5-7/2, 0-7)", () => {
    // 2026-11-23 (Mon=1) through 2026-11-29 (Sun=0) in Asia/Singapore
    const weekDays = [
      { dow: 1, ts: parseLocalDateTimeToEpochMs("2026-11-23 09:00", "Asia/Singapore")! },
      { dow: 2, ts: parseLocalDateTimeToEpochMs("2026-11-24 09:00", "Asia/Singapore")! },
      { dow: 3, ts: parseLocalDateTimeToEpochMs("2026-11-25 09:00", "Asia/Singapore")! },
      { dow: 4, ts: parseLocalDateTimeToEpochMs("2026-11-26 09:00", "Asia/Singapore")! },
      { dow: 5, ts: parseLocalDateTimeToEpochMs("2026-11-27 09:00", "Asia/Singapore")! },
      { dow: 6, ts: parseLocalDateTimeToEpochMs("2026-11-28 09:00", "Asia/Singapore")! },
      { dow: 0, ts: parseLocalDateTimeToEpochMs("2026-11-29 09:00", "Asia/Singapore")! },
    ];

    expect(weekDays.filter((d) => matchesCronExpression("0 9 * * 7", d.ts, "Asia/Singapore")).map((d) => d.dow)).toEqual([
      0,
    ]);
    expect(weekDays.filter((d) => matchesCronExpression("0 9 * * 5-7", d.ts, "Asia/Singapore")).map((d) => d.dow)).toEqual([
      5, 6, 0,
    ]);
    expect(
      weekDays.filter((d) => matchesCronExpression("0 9 * * 5-7/2", d.ts, "Asia/Singapore")).map((d) => d.dow),
    ).toEqual([5, 0]);
    expect(weekDays.filter((d) => matchesCronExpression("0 9 * * 0-7", d.ts, "Asia/Singapore")).map((d) => d.dow)).toEqual([
      1, 2, 3, 4, 5, 6, 0,
    ]);
  });
});
