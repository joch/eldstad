import type { NativeGoogleExchange, NativeGoogleResult, NativeGoogleStart } from "@eldstad/protocol";

type Browser = {
  postMessage(input: { url: string; state: string }): Promise<{ code: string } | { error: string }>;
};

export function googleBrowser() {
  return (window as Window & { webkit?: { messageHandlers?: { eldstadGoogle?: Browser } } })
    .webkit?.messageHandlers?.eldstadGoogle;
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function continueInBrowser(browser: Browser, signal: AbortSignal,
  start: (native: NativeGoogleStart) => Promise<{ url: string }>,
  exchange: (input: NativeGoogleExchange) => Promise<NativeGoogleResult>): Promise<NativeGoogleResult> {
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const state = encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  signal.throwIfAborted();
  const { url } = await start({ state, challenge });
  signal.throwIfAborted();
  const result = await browser.postMessage({ url, state });
  signal.throwIfAborted();
  if ("error" in result) return result;
  return exchange({ code: result.code, verifier });
}
