import { useSyncExternalStore } from "react";

const appearanceStorageKey = "eldstad.appearance";
const colorThemeStorageKey = "eldstad.color-theme";
const appearanceEvents = new EventTarget();

export type Appearance = "system" | "light" | "dark";
export const colorThemes = { ember: "Ember", forest: "Forest", ocean: "Ocean", plum: "Plum" } as const;
export type ColorTheme = keyof typeof colorThemes;

function parseAppearance(value: string | null | undefined): Appearance {
  return value === "light" || value === "dark" ? value : "system";
}

function getAppearance(): Appearance {
  return parseAppearance(document.documentElement.dataset.appearance);
}

function parseColorTheme(value: string | null | undefined): ColorTheme {
  return value && Object.hasOwn(colorThemes, value) ? value as ColorTheme : "ember";
}

function getColorTheme(): ColorTheme {
  return parseColorTheme(document.documentElement.dataset.colorTheme);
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

function applyColorTheme(theme: ColorTheme) {
  document.documentElement.dataset.colorTheme = theme;
  appearanceEvents.dispatchEvent(new Event("change"));
}

export function initializeAppearance() {
  try {
    const storage = window.localStorage;
    applyAppearance(parseAppearance(storage.getItem(appearanceStorageKey)));
    applyColorTheme(parseColorTheme(storage.getItem(colorThemeStorageKey)));
    window.addEventListener("storage", (event) => {
      if (event.storageArea !== storage) return;
      if (event.key === appearanceStorageKey || event.key === null) applyAppearance(parseAppearance(event.newValue));
      if (event.key === colorThemeStorageKey || event.key === null) applyColorTheme(parseColorTheme(event.newValue));
    });
  } catch {
    applyAppearance("system");
    applyColorTheme("ember");
  }
}

export function setAppearance(appearance: Appearance) {
  applyAppearance(appearance);
  savePreference(appearanceStorageKey, appearance);
}

export function setColorTheme(theme: ColorTheme) {
  applyColorTheme(theme);
  savePreference(colorThemeStorageKey, theme);
}

function savePreference(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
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

export function useColorTheme() {
  return useSyncExternalStore(subscribe, getColorTheme);
}
