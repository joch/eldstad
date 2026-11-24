import { useSyncExternalStore } from "react";

const storageKey = "eldstad.appearance";
const appearanceEvents = new EventTarget();

export type Appearance = "system" | "light" | "dark";

function parseAppearance(value: string | null | undefined): Appearance {
  return value === "light" || value === "dark" ? value : "system";
}

function getAppearance(): Appearance {
  return parseAppearance(document.documentElement.dataset.appearance);
}

function applyAppearance(appearance: Appearance) {
  document.documentElement.dataset.appearance = appearance;
  for (const theme of document.querySelectorAll<HTMLMetaElement>("meta[data-appearance-color]")) {
    const scheme = theme.dataset.appearanceColor;
    theme.media = appearance === "system" ? `(prefers-color-scheme: ${scheme})`
      : appearance === scheme ? "all" : "not all";
  }
  appearanceEvents.dispatchEvent(new Event("change"));
}

export function initializeAppearance() {
  try {
    applyAppearance(parseAppearance(window.localStorage.getItem(storageKey)));
  } catch {
    applyAppearance("system");
  }
  window.addEventListener("storage", (event) => {
    if (event.storageArea === window.localStorage && (event.key === storageKey || event.key === null)) {
      applyAppearance(parseAppearance(event.newValue));
    }
  });
}

export function setAppearance(appearance: Appearance) {
  applyAppearance(appearance);
  try {
    window.localStorage.setItem(storageKey, appearance);
  } catch {
    // Keep the choice for this page when storage is unavailable.
  }
}

function subscribe(listener: () => void) {
  appearanceEvents.addEventListener("change", listener);
  return () => appearanceEvents.removeEventListener("change", listener);
}

export function useAppearance() {
  return useSyncExternalStore(subscribe, getAppearance);
}
