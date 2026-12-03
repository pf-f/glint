import { fail } from "./common.ts";

export const pricingUrl = "https://opencode.ai/zen/v1/models";
function zeroTree(value: unknown): boolean {
  if (typeof value === "number") return value === 0;
  if (!value || typeof value !== "object") return false;
  const items = Object.values(value);
  return items.length > 0 && items.every(zeroTree);
}
export function freeIds(body: any): Set<string> {
  const ids = new Set<string>();
  for (const entry of body?.data ?? []) {
    const c = entry?.cost;
    if (
      typeof entry.id === "string" &&
      (entry.id.endsWith("-free") || entry.id === "big-pickle") &&
      c?.text?.input?.price === 0 &&
      c?.text?.output?.price === 0 &&
      zeroTree(c)
    )
      ids.add("opencode/" + entry.id);
  }
  return ids;
}
// Coalesce concurrent reads of the same official catalogue. Settled prices
// never authorize a later send or native session launch.
const checking = new WeakMap<typeof fetch, Promise<Set<string>>>();
export function officialFreeModels(read: typeof fetch = fetch): Promise<Set<string>> {
  const active = checking.get(read);
  if (active) return active;
  const request = fetchFreeModels(read).finally(() => checking.delete(read));
  checking.set(read,request);
  return request;
}
async function fetchFreeModels(read:typeof fetch):Promise<Set<string>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      response = await read(pricingUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
    } catch (error: any) {
      const transient =
        error.name === "TimeoutError" ||
        /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/.test(
          error.cause?.code ?? "",
        );
      if (!attempt && transient) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      break;
    }
    if (response.ok) {
      try {
        return freeIds(await response.json());
      } catch {
        break;
      }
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
