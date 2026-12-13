import http from "node:http";
import https from "node:https";
import { windowsLoopbackProxy, windowsProxyForProvider } from "./windows-proxy.ts";

export const pricingUrl = "https://opencode.ai/zen/v1/models";
export const pricingTimeoutMs = 8000;

// Node fetch doesn't discover the current user's WinINet settings. Check the
// same endpoint and listener as the provider, anew for every official GET.
// Never change global agents, forward caller headers or fall back on failure.
export function windowsPricingReader(
  direct: typeof fetch,
  resolve = () => windowsProxyForProvider(process.env),
): typeof fetch {
  return async (url, options) => {
    const signal = options?.signal;
    if (url !== pricingUrl || !signal) throw new Error("Invalid pricing request");
    signal.throwIfAborted();
    const deadline = Date.now() + pricingTimeoutMs;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      const proxy = await Promise.race([resolve(), cancelled]);
      signal.throwIfAborted();
      if (proxy === undefined) return direct(pricingUrl, {
        signal, credentials: "omit", redirect: "error", cache: "no-store",
      });
      // Older runtimes may silently ignore proxyEnv and connect directly.
      if (!("setGlobalProxyFromEnv" in http) || !proxy || windowsLoopbackProxy(proxy) !== proxy)
        throw new Error("Unsupported pricing proxy");
      // After selecting a verified proxy the official GET must use CONNECT.
      // Inheriting NO_PROXY here could silently send the request directly.
      const agent = new https.Agent({ proxyEnv: { HTTPS_PROXY: proxy } });
      try {
        // Node's tunnel establishment has its own timeout. Don't grant it
        // another full window after a slow Windows settings lookup.
        const timeout = Math.max(1, deadline - Date.now());
        return await Promise.race([proxiedCatalogue(agent, signal, timeout), cancelled]);
      } finally {
        agent.destroy();
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
}

async function proxiedCatalogue(agent: https.Agent, signal: AbortSignal, timeout: number) {
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    https.get(pricingUrl, {
      agent, signal, timeout, rejectUnauthorized: true,
      headers: { Accept: "application/json", "Cache-Control": "no-cache, no-store" },
    }, resolve).on("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    const retry = response.headers["retry-after"];
    return new Response(null, {
      status: response.statusCode,
      headers: retry ? { "retry-after": retry } : undefined,
    });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error("Oversized pricing catalogue");
    chunks.push(chunk);
  }
  if (!response.complete) throw new Error("Incomplete pricing catalogue");
  return new Response(Buffer.concat(chunks));
}
