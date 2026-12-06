import { useEffect, useState, useSyncExternalStore } from "react";
import { createTimeFormatters, localCalendarDays, parseTimeFormat } from "./clock-format";
import type { TimeFormat } from "./clock-format";

const storageKey = "eldstad.time-format";
const events = new EventTarget();

let preference: TimeFormat = "system";
let { locale, timeZone } = new Intl.DateTimeFormat().resolvedOptions();
let formatters = createTimeFormatters(preference, locale, timeZone);

function applyTimeFormat(next: TimeFormat) {
  const device = new Intl.DateTimeFormat().resolvedOptions();
  if (next === preference && device.locale === locale && device.timeZone === timeZone) return;
  preference = next;
  locale = device.locale;
  timeZone = device.timeZone;
  formatters = createTimeFormatters(preference, locale, timeZone);
  events.dispatchEvent(new Event("change"));
}

export function initializeTimeFormat() {
  try {
    applyTimeFormat(parseTimeFormat(window.localStorage.getItem(storageKey)));
  } catch {
    applyTimeFormat("system");
  }
  window.addEventListener("storage", (event) => {
    if (event.storageArea === window.localStorage && (event.key === storageKey || event.key === null)) {
      applyTimeFormat(parseTimeFormat(event.newValue));
    }
  });
  const refreshDeviceClock = () => applyTimeFormat(preference);
  window.addEventListener("focus", refreshDeviceClock);
  window.addEventListener("languagechange", refreshDeviceClock);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshDeviceClock();
  });
}

export function setTimeFormat(next: TimeFormat) {
  applyTimeFormat(next);
  try {
    window.localStorage.setItem(storageKey, next);
  } catch {
    // Keep the choice for this page when storage is unavailable.
  }
}

function subscribe(listener: () => void) {
  events.addEventListener("change", listener);
  return () => events.removeEventListener("change", listener);
}

export function useTimeFormat() {
  return useSyncExternalStore(subscribe, () => preference);
}

export function useTimeFormatters() {
  return useSyncExternalStore(subscribe, () => formatters);
}

export function useLocalCalendarDays() {
  const [days, setDays] = useState(() => localCalendarDays(new Date()));
  useEffect(() => {
    let timer: number;
    function update() {
      const now = new Date();
      const next = localCalendarDays(now);
      setDays((current) => current.today === next.today && current.yesterday === next.yesterday ? current : next);
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      window.clearTimeout(timer);
      timer = window.setTimeout(update, midnight.getTime() - now.getTime());
    }

    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return days;
}
