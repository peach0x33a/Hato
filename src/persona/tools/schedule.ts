import type { AgentTool } from "@earendil-works/pi-agent-core";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { formatLocalDateTime, parseLocalDateTimeToEpochMs } from "../../time/clock.js";
import { evaluateSafeMath, runDateMath, runListSchedules } from "../microtools-core.js";
import type { PersonaReadOnlyToolsParams } from "./types.js";

const CalcParams = obj({
  expression: str({
    description: "Arithmetic expression, e.g. '(356 * 24) / 12' or 'round(sqrt(10), 0)'",
  }),
});

const DateMathParams = obj({
  action: oneOf(["add_days", "diff_days", "weekday", "convert_timezone"]),
  date: opt(str({ description: "Base date YYYY-MM-DD in target timezone" })),
  target_date: opt(str({ description: "Target date YYYY-MM-DD for diff_days" })),
  days: opt(num({ description: "Days delta for add_days (can be negative)" })),
  timezone: opt(str({ description: "IANA timezone, defaults to owner timezone" })),
  target_timezone: opt(str({ description: "Target IANA timezone for convert_timezone" })),
  iso_timestamp: opt(str({ description: "ISO timestamp for convert_timezone" })),
});

const ListSchedulesParams = obj({});

const ScheduleCareParams = obj({
  content: str({ description: "What to care about, follow up on, or remind the user about" }),
  delay_minutes: opt(num({ description: "Optional minutes from now to follow up (e.g. 30)" })),
  due_at: opt(str({ description: "Optional local time 'YYYY-MM-DD HH:mm' in the user's timezone" })),
});

const SetScheduleOverrideParams = obj({
  action: opt(oneOf(["set", "clear"], { description: "Set (default) or clear active temporary override" })),
  temp_timezone: opt(str({ description: "Optional IANA timezone (e.g. Asia/Tokyo, America/New_York)" })),
  status_note: opt(str({ description: "Optional temporary status note (e.g. 出差中, 倒时差)" })),
  duration_hours: opt(num({ description: "How many hours the override remains active (default 24)" })),
});

/**
 * Builds math, calendar, schedule inspection, and proactive-care reminder tools.
 */
export function buildScheduleTools(params: PersonaReadOnlyToolsParams): AgentTool<any>[] {
  const calcTool: AgentTool<typeof CalcParams> = {
    name: "calc",
    label: "Calculator",
    description: "Safely evaluate arithmetic, powers, and basic math functions.",
    parameters: CalcParams,
    async execute(_toolCallId, input) {
      const value = evaluateSafeMath(input.expression);
      return {
        content: [{ type: "text", text: `${input.expression} = ${value}` }],
        details: { value },
      };
    },
  };

  const dateMathTool: AgentTool<typeof DateMathParams> = {
    name: "date_math",
    label: "Date & Time Math",
    description: "Compute weekdays, date offsets, day differences, and timezone conversions.",
    parameters: DateMathParams,
    async execute(_toolCallId, input) {
      const text = runDateMath(input, Date.now(), params.getTimezone());
      return {
        content: [{ type: "text", text }],
        details: { text },
      };
    },
  };

  const listSchedulesTool: AgentTool<typeof ListSchedulesParams> = {
    name: "list_schedules",
    label: "List Schedules",
    description:
      "Read-only list of registered scheduled jobs and reminders. Call only when the user asks about schedules, cron jobs, or reminders.",
    parameters: ListSchedulesParams,
    async execute() {
      const text = runListSchedules(params.repo, params.canonicalUserId, params.getTimezone());
      return {
        content: [{ type: "text", text }],
        details: { text },
      };
    },
  };

  const scheduleCareTool: AgentTool<typeof ScheduleCareParams> = {
    name: "schedule_care",
    label: "Schedule Proactive Care",
    description:
      "Record a lightweight proactive-care follow-up or reminder (open loop) for the user at a future time (via delay_minutes or due_at 'YYYY-MM-DD HH:mm').",
    parameters: ScheduleCareParams,
    async execute(_toolCallId, input) {
      const tz = params.getTimezone();
      let dueAt: number | null = null;
      if (typeof input.delay_minutes === "number" && Number.isFinite(input.delay_minutes) && input.delay_minutes > 0) {
        dueAt = Date.now() + input.delay_minutes * 60_000;
      } else if (input.due_at?.trim()) {
        dueAt = parseLocalDateTimeToEpochMs(input.due_at, tz, 9, 30);
      }
      if (dueAt === null) {
        return {
          content: [{ type: "text", text: "请提供有效的 delay_minutes 或 due_at（格式 YYYY-MM-DD HH:mm）。" }],
          details: { ok: false },
        };
      }
      const created = params.repo.createOpenLoop({
        canonicalUserId: params.canonicalUserId,
        content: input.content,
        dueAt,
        notifyChannel: "default",
      });
      const dueStr = formatLocalDateTime(created.dueAt, tz).fullStamp;
      return {
        content: [{ type: "text", text: `已记录主动关怀提醒 [${created.id}]：${created.content}（预计 ${dueStr} 跟进）。` }],
        details: { ok: true, id: created.id, dueAt: created.dueAt },
      };
    },
  };

  const setScheduleOverrideTool: AgentTool<typeof SetScheduleOverrideParams> = {
    name: "set_schedule_override",
    label: "Set Schedule Override",
    description:
      "Temporarily override the user's timezone (e.g. traveling) and/or status note for a duration, or clear active overrides.",
    parameters: SetScheduleOverrideParams,
    async execute(_toolCallId, input) {
      if (input.action === "clear") {
        const cleared = params.repo.clearScheduleOverrides(params.canonicalUserId);
        return {
          content: [{ type: "text", text: cleared > 0 ? "已清除临时时区/状态覆盖。" : "当前没有生效的临时覆盖。" }],
          details: { ok: true, cleared },
        };
      }
      const tz = input.temp_timezone?.trim();
      const note = input.status_note?.trim();
      if (!tz && !note) {
        return {
          content: [{ type: "text", text: "请至少提供 temp_timezone 或 status_note。" }],
          details: { ok: false },
        };
      }
      if (tz) {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: tz });
        } catch {
          return {
            content: [{ type: "text", text: `无效的 IANA 时区: ${tz}` }],
            details: { ok: false },
          };
        }
      }
      const hours = Math.min(Math.max(Number(input.duration_hours) || 24, 1), 24 * 30);
      const expiresAt = Date.now() + hours * 3600 * 1000;
      const created = params.repo.createScheduleOverride({
        canonicalUserId: params.canonicalUserId,
        tempTimezone: tz ?? null,
        statusNote: note ?? null,
        expiresAt,
      });
      return {
        content: [
          {
            type: "text",
            text: `已设置临时覆盖 [${created.id}]：${tz ? `时区=${tz} ` : ""}${note ? `状态=${note} ` : ""}（有效期 ${hours} 小时）。`,
          },
        ],
        details: { ok: true, id: created.id, expiresAt: created.expiresAt },
      };
    },
  };

  return [
    calcTool,
    dateMathTool,
    listSchedulesTool,
    scheduleCareTool,
    setScheduleOverrideTool,
  ];
}
