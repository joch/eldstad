import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { initializeAppearance, setAppearance, setColorTheme } from "./appearance.ts";

test("the first paint uses the saved color theme and display mode", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const dataset = {};
  const localStorage = new Map([["eldstad.appearance", "dark"], ["eldstad.color-theme", "plum"]]);

  runInNewContext(script, { document: { documentElement: { dataset } }, localStorage: { getItem: (key) => localStorage.get(key) ?? null } });

  assert.deepEqual(dataset, { appearance: "dark", colorTheme: "plum" });
});

test("color theme and display mode persist and update independently across tabs", (t) => {
  const entries = new Map([["eldstad.appearance", "light"], ["eldstad.color-theme", "forest"]]);
  const localStorage = { getItem: (key) => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) };
  const window = Object.assign(new EventTarget(), { localStorage });
  const dataset = {};
  globalThis.window = window;
  globalThis.document = { documentElement: { dataset }, querySelectorAll: () => [] };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  initializeAppearance();
  assert.deepEqual(dataset, { appearance: "light", colorTheme: "forest" });

  setAppearance("dark");
  setColorTheme("ocean");
  assert.deepEqual(dataset, { appearance: "dark", colorTheme: "ocean" });
  assert.equal(entries.get("eldstad.appearance"), "dark");
  assert.equal(entries.get("eldstad.color-theme"), "ocean");

  function receiveStorageChange(key, newValue) {
    window.dispatchEvent(Object.assign(new Event("storage"), { storageArea: localStorage, key, newValue }));
  }

  receiveStorageChange("eldstad.color-theme", "plum");
  assert.deepEqual(dataset, { appearance: "dark", colorTheme: "plum" });
  receiveStorageChange("eldstad.color-theme", "unknown");
  assert.deepEqual(dataset, { appearance: "dark", colorTheme: "ember" });
  receiveStorageChange(null, null);
  assert.deepEqual(dataset, { appearance: "system", colorTheme: "ember" });
});
