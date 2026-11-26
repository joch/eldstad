import type { PersonalAgentTaskInput } from "@eldstad/protocol";

export type PersonalAgentTaskChannel = { id: string; name: string };
export const choosePersonalTaskSource = "choose-source";

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const cadence = /^(?:every\s+(day|weekday|sunday|monday|tuesday|wednesday|thursday|friday|saturday)|daily|on weekdays|tomorrow|on (\d{4}-\d{2}-\d{2}))\s+at\s+(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?\s*[,;:]\s+([\s\S]+)$/i;
const questionOpening = /^(?:am|are|can|could|did|do|does|has|have|how|is|should|was|were|what|when|where|which|who|why|will|would)\b/i;

function tomorrowIn(timeZone: string, now: Date) {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now);
  const part = (type: "year" | "month" | "day") => Number(parts.find((part) => part.type === type)?.value);
  return new Date(Date.UTC(part("year"), part("month") - 1, part("day") + 1)).toISOString().slice(0, 10);
}

export function proposePersonalAgentTask(question: string, channels: PersonalAgentTaskChannel[], timeZone: string,
  now = new Date()): PersonalAgentTaskInput | undefined {
  const request = question.trim();
  const match = cadence.exec(request);
  if (!match) return;
  const [, repeat, date, hour, minute = "00", period, instructions] = match;
  if (questionOpening.test(instructions) || instructions.trim().endsWith("?")) return;
  const clock = Number(hour);
  if (Number(minute) > 59 || (period ? clock < 1 || clock > 12 : clock > 23)) return;
  const hours = period ? (clock % 12) + (period.toLowerCase() === "pm" ? 12 : 0) : clock;
  const day = weekdays.findIndex((name) => name.toLowerCase() === repeat?.toLowerCase());
  const once = /^tomorrow/i.test(request) ? tomorrowIn(timeZone, now) : date;
  const recurrence = once ? "once" : day >= 0 ? "weekly" : /weekdays?/i.test(request.split(/\s+at\s+/i, 1)[0]) ? "weekdays" : "daily";
  const names = [...new Set([...instructions.matchAll(/(?:^|[^\w])#([a-z0-9_-]+)/gi)].map((entry) => entry[1].toLowerCase()))];
  const channel = names.length === 1 ? channels.find(({ name }) => name.toLowerCase() === names[0]) : undefined;
  const normalized = instructions.trim();
  const label = /^(?:summarize|summarise|recap)\b/i.test(normalized) && channel
    ? `#${channel.name} summary`
    : normalized.split(/[.!?\n]/, 1)[0].slice(0, 60).trim();
  return {
    name: label.charAt(0).toUpperCase() + label.slice(1),
    instructions: normalized.charAt(0).toUpperCase() + normalized.slice(1),
    recurrence,
    time: `${String(hours).padStart(2, "0")}:${minute}`,
    timeZone,
    ...(once && { date: once }),
    ...(day >= 0 && !once && { weekday: day }),
    ...(names.length > 0 && { channelId: channel?.id ?? choosePersonalTaskSource }),
    notify: true,
  };
}
