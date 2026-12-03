import { maxChannelAgentSchedulePromptLength, personalAgentQuestionLimit, type PersonalAgentTaskInput } from "@eldstad/protocol";
import { z } from "zod";

type Schedule = Pick<PersonalAgentTaskInput, "recurrence" | "time" | "timeZone" | "date" | "weekday">;

const minute = 60_000;
const day = 24 * 60 * minute;

function zoneFormat(timeZone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
}

const scheduleShape = {
  recurrence: z.enum(["manual", "once", "daily", "weekdays", "weekly"]),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/).refine((value) => {
    try {
      zoneFormat(value);
      return true;
    } catch {
      return false;
    }
  }, "Choose an IANA time zone."),
  date: z.iso.date().optional(),
  weekday: z.number().int().min(0).max(6).optional(),
};

function requireOccurrenceFields(schedule: Schedule, context: z.RefinementCtx) {
  if (schedule.recurrence === "once" && !schedule.date) {
    context.addIssue({ code: "custom", path: ["date"], message: "Choose a date for the one-time task." });
  }
  if (schedule.recurrence === "weekly" && schedule.weekday === undefined) {
    context.addIssue({ code: "custom", path: ["weekday"], message: "Choose a day of the week." });
  }
}

export const taskScheduleFields = z.strictObject(scheduleShape).superRefine(requireOccurrenceFields);

export const channelAgentScheduleInput = z.strictObject({
  recurrence: z.enum(["daily", "weekdays", "weekly"]),
  time: scheduleShape.time,
  timeZone: scheduleShape.timeZone,
  weekday: scheduleShape.weekday,
  prompt: z.string().trim().min(1).max(maxChannelAgentSchedulePromptLength).refine((text) => !text.includes("\u0000")).optional(),
  channelId: z.uuid().transform((value) => value.toLowerCase()),
  paused: z.boolean(),
}).superRefine(requireOccurrenceFields);

export const taskScheduleInput = z.strictObject({
  ...scheduleShape,
  name: z.string().trim().min(1).max(60).regex(/^[^\x00-\x1f\x7f]+$/),
  instructions: z.string().trim().min(1).max(personalAgentQuestionLimit).refine((text) => !text.includes("\u0000")),
  channelId: z.uuid().transform((value) => value.toLowerCase()).optional(),
  notify: z.boolean(),
}).superRefine(requireOccurrenceFields);

function offsetAt(zone: Intl.DateTimeFormat, instant: number) {
  const name = zone.formatToParts(instant).find(({ type }) => type === "timeZoneName")?.value;
  if (name === "GMT") return 0;
  const offset = name?.match(/^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!offset) throw new Error("Could not resolve the task's time zone offset.");
  const [, sign, hours, minutes, seconds = "0"] = offset;
  return (sign === "-" ? -1 : 1) * ((Number(hours) * 60 + Number(minutes)) * minute + Number(seconds) * 1_000);
}

function instantForWallTime(zone: Intl.DateTimeFormat, wallTime: number) {
  // Wall time stores calendar fields as UTC. Neighboring days capture both offsets when those fields straddle a transition.
  const before = offsetAt(zone, wallTime - day);
  const after = offsetAt(zone, wallTime + day);
  if (before === after) return wallTime - before;

  const earlier = wallTime - Math.max(before, after);
  if (earlier + offsetAt(zone, earlier) === wallTime) return earlier;
  // In a gap the earlier candidate lands before the requested wall time. The later instant advances by the gap.
  return wallTime - Math.min(before, after);
}

export function nextTaskRun(schedule: Schedule, after: Date): Date | undefined {
  if (schedule.recurrence === "manual") return undefined;
  const zone = zoneFormat(schedule.timeZone);
  const instant = after.getTime();
  if (schedule.recurrence === "once") {
    if (!schedule.date) return undefined;
    const wallTime = Date.parse(`${schedule.date}T${schedule.time}:00Z`);
    const next = instantForWallTime(zone, wallTime);
    return next > instant ? new Date(next) : undefined;
  }

  const [hours, minutes] = schedule.time.split(":").map(Number);
  const clockTime = (hours * 60 + minutes) * minute;
  const localMidnight = Math.floor((instant + offsetAt(zone, instant)) / day) * day;
  // Start one day back so a skipped calendar date can still run at its shifted instant.
  for (let date = localMidnight - day; date <= localMidnight + 7 * day; date += day) {
    const weekday = new Date(date).getUTCDay();
    if (schedule.recurrence === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    if (schedule.recurrence === "weekly" && weekday !== schedule.weekday) continue;
    const next = instantForWallTime(zone, date + clockTime);
    if (next > instant) return new Date(next);
  }
}
