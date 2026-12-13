import { fail } from "./common.ts";
import { pricingTimeoutMs, pricingUrl, windowsPricingReader } from "./pricing-transport.ts";

export { pricingUrl };
const hostFetch = globalThis.fetch;
const hostPrices = process.platform === "win32" ? windowsPricingReader(hostFetch) : hostFetch;
function zeroTree(value: unknown): boolean {
  if (typeof value === "number") return value === 0;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const items = Object.values(value);
  return items.length > 0 && items.every(zeroTree);
}
export function freeIds(body: any): Set<string> {
  const ids = new Set<string>();
  const disqualified = new Set<string>();
  for (const entry of body?.data ?? []) {
    if (typeof entry?.id !== "string" || !(entry.id.endsWith("-free") || entry.id === "big-pickle")) continue;
    const id = "opencode/" + entry.id;
    const c = entry.cost;
    // Every row for the selected model must agree on complete zero pricing.
    if (c?.text?.input?.price !== 0 || c?.text?.output?.price !== 0 || !zeroTree(c)) {
      disqualified.add(id);
      ids.delete(id);
    } else if (!disqualified.has(id)) ids.add(id);
  }
  return ids;
}
// Coalesce concurrent reads of the same official catalogue. Settled prices
// never authorize a later send or native session launch.
const checking = new WeakMap<typeof fetch, Promise<Set<string>>>();
export function officialFreeModels(read: typeof fetch = fetch): Promise<Set<string>> {
  // An explicitly supplied transport owns the entire request.
  if (read === hostFetch) read = hostPrices;
  const active = checking.get(read);
  if (active) return active;
  const request = fetchFreeModels(read).finally(() => checking.delete(read));
  checking.set(read, request);
  return request;
}

// One session may stop while another is waiting for the same public GET.
// Drop the cancelled waiter without cancelling the other session's proof.
export async function sessionFreeModels(signal?: AbortSignal): Promise<Set<string>> {
  if (!signal) return officialFreeModels();
  const cancelled = () => fail("已停止。", "ERR_CANCELLED");
  if (signal.aborted) throw cancelled();
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(cancelled());
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([officialFreeModels(), stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function fetchFreeModels(read: typeof fetch): Promise<Set<string>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") break;
    let response: Response;
    const timeout = AbortSignal.timeout(pricingTimeoutMs);
    try {
      response = await read(pricingUrl, {
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: timeout,
      });
      if (response.redirected || (response.url && response.url !== pricingUrl)) {
        await response.body?.cancel().catch(() => {});
        break;
      }
      // Fetch resolves at the headers. The connection can still be lost
      // while reading the body. Only retry the official GET, never a prompt.
      if (response.status === 200) {
        const body = await response.json();
        timeout.throwIfAborted();
        if (!Array.isArray(body?.data) || body.data.some((row: any) => typeof row?.id !== "string")) break;
        return freeIds(body);
      }
    } catch (error: any) {
      const transient =
        timeout.aborted || error?.name === "TimeoutError" ||
        /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET|RES_CONTENT_LENGTH_MISMATCH))$/.test(
          error?.cause?.code ?? error?.code ?? "",
        );
      if (!attempt && transient) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      break;
    }
    await response.body?.cancel().catch(() => {});
    if (attempt || ![408, 429, 500, 502, 503, 504].includes(response.status))
      break;
    const after = response.headers.get("retry-after");
    const delay =
      after === null
        ? 300
        : /^\d+$/.test(after)
          ? Number(after) * 1000
          : Date.parse(after) - Date.now();
    if (!Number.isFinite(delay) || delay > 1500) break;
    await new Promise((r) => setTimeout(r, Math.max(0, delay)));
  }
  throw fail(
    "无法验证 OpenCode 官方免费价格，已阻止调用。",
    "ERR_FREE_MODEL_UNCONFIRMED",
  );
}
export function requireFree(modelId: unknown, free: Set<string>) {
  if (typeof modelId !== "string" || !free.has(modelId))
    throw fail(
      "请选择执行机可用且官方当前价格为零的 OpenCode 模型。",
      "ERR_FREE_MODEL_UNCONFIRMED",
    );
}
