export type TimeFormat = "system" | "12-hour" | "24-hour";

export function parseTimeFormat(value: string | null): TimeFormat {
  return value === "12-hour" || value === "24-hour" ? value : "system";
}

export function localCalendarDays(now: Date) {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return { today: now.toDateString(), yesterday: yesterday.toDateString() };
}

export function relativeCalendarDay(day: string, days: ReturnType<typeof localCalendarDays>): 0 | -1 | undefined {
  if (day === days.today) return 0;
  if (day === days.yesterday) return -1;
}

export function hourCycleOptions(format: TimeFormat): Intl.DateTimeFormatOptions {
  switch (format) {
    case "12-hour": return { hourCycle: "h12" };
    case "24-hour": return { hourCycle: "h23" };
    default: return {};
  }
}

export function createTimeFormatters(format: TimeFormat, locale: string, timeZone: string) {
  const clock = { timeZone, ...hourCycleOptions(format) };
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  return {
    relativeDate: (day: 0 | -1) => relative.format(day, "day").replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase(locale)),
    time: new Intl.DateTimeFormat(locale, { ...clock, hour: "2-digit", minute: "2-digit" }),
    dateTime: new Intl.DateTimeFormat(locale, { ...clock, dateStyle: "medium", timeStyle: "short" }),
    date: new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short", year: "numeric" }),
  };
}
