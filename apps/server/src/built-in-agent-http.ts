import { isIP } from "node:net";
import { Agent, Dispatcher1Wrapper } from "undici";
import { isPublicAddress, publicAddressLookup } from "./public-address.js";

// Node 24's fetch uses the legacy dispatcher callbacks.
const dispatcher = new Dispatcher1Wrapper(new Agent({
  connect: { lookup: publicAddressLookup("Agent endpoints must resolve to public IP addresses."), timeout: 8_000 },
}));

export function parseBuiltInAgentUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.href.includes("#")) {
    throw new Error("Agent endpoints require HTTPS URLs without credentials or fragments.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(hostname) ? !isPublicAddress(hostname) : !hostname.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(hostname)) {
    throw new Error("Agent endpoints require public addresses.");
  }
  return url;
}

type PublicAgentFetchOptions = {
  authorize: () => Promise<void>;
  endpoint?: URL;
  maxBytes: number;
  signal: AbortSignal;
  timeout: number;
  transport?: typeof fetch;
};

export function publicAgentFetch({ authorize, endpoint, maxBytes, signal, timeout, transport = globalThis.fetch }: PublicAgentFetchOptions): typeof fetch {
  return async (input, options) => {
    const url = parseBuiltInAgentUrl(input instanceof Request ? input.url : String(input));
    if (endpoint && url.href !== endpoint.href) throw new Error("Unexpected agent endpoint.");
    signal.throwIfAborted();
    await authorize();
    const inputSignal = options?.signal ?? (input instanceof Request ? input.signal : undefined);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout), ...(inputSignal ? [inputSignal] : [])]);
    requestSignal.throwIfAborted();
    const requestOptions = { ...options, signal: requestSignal, redirect: endpoint ? "error" : "manual", dispatcher } as const;
    const response = await transport(input instanceof Request ? input : url, requestOptions);
    if (!response.body) return response;
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body.cancel();
      throw new Error("The agent endpoint response was too large.");
    }
    let received = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) controller.error(new Error("The agent endpoint response was too large."));
        else controller.enqueue(chunk);
      },
    }));
    return new Response(body, response);
  };
}
