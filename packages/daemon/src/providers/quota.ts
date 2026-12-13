import type { QuotaWindow, QuotaSnapshot } from "../../../protocol/src/rpc-methods.ts";
import type { Dict } from "./common.ts";

function validNumber(n: unknown, max: number): n is number {
  return typeof n === "number" && n >= 0 && n <= max;
}

function agyDuration(window: unknown) {
  if (window === "weekly") return 10080;
  if (window === "daily") return 1440;
  const match = typeof window === "string" && /^(\d{1,5})(m|h|d)$/.exec(window);
  return match ? Number(match[1]) * (match[2] === "m" ? 1 : match[2] === "h" ? 60 : 1440) : undefined;
}

// Keep only bounded, displayable quota metadata. Never pass provider responses,
// arbitrary group labels or account details to the renderer or catalogue cache.
function windowOf(remaining: unknown, minutes: unknown, reset: unknown, group?: QuotaWindow["group"]): QuotaWindow[] {
  if (!validNumber(remaining, 100)) return [];
  const at = typeof reset === "string" && /^\d{4}-\d\d-\d\dT/.test(reset) ? Date.parse(reset) : NaN;
  return [{
    remainingPercent: remaining,
    ...(validNumber(minutes, 525600) && Number.isInteger(minutes) && minutes > 0 ? { durationMinutes: minutes } : {}),
    ...(Number.isFinite(at) ? { resetsAt: new Date(at).toISOString() } : {}),
    ...(group ? { group } : {}),
  }];
}

function snapshot(quotaWindows: QuotaWindow[], quotaCheckedAt = new Date().toISOString()): QuotaSnapshot | undefined {
  if (!quotaWindows.length) return;
  return {
    quotaWindows, quotaCheckedAt,
    remainingQuota: Math.round(Math.min(...quotaWindows.map(w => w.remainingPercent))),
  };
}

export function antigravityQuota(response: Dict) {
  const groups = response?.command?.data?.groups;
  if (response?.status !== "SUCCESS" || response.command?.name !== "usage" || !Array.isArray(groups)) return;
  return snapshot(groups.slice(0, 12).flatMap((item, i): QuotaWindow[] => {
    if (!Array.isArray(item?.buckets)) return [];
    const group = item.name === "Gemini Models" ? "gemini" :
      item.name === "Claude and GPT models" ? "claude-gpt" : `group-${i + 1}` as const;
    return item.buckets.slice(0, 8).flatMap((bucket: Dict) => validNumber(bucket?.remaining_fraction, 1)
      ? windowOf(100 * bucket.remaining_fraction, agyDuration(bucket.window), bucket.reset_time, group) : []);
  }));
}

export function codexQuota(response: Dict) {
  const limit = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits;
  if (!limit || (limit.limitId && limit.limitId !== "codex")) return;
  const windows = [limit.primary, limit.secondary, limit.individualLimit].flatMap((slot, index) => {
    const remaining = validNumber(slot?.usedPercent, 100) ? 100 - slot.usedPercent :
      index === 2 && slot?.usedPercent == null ? slot?.remainingPercent : undefined;
    const reset = validNumber(slot?.resetsAt, 253402300799) ? new Date(slot.resetsAt * 1000).toISOString() : undefined;
    return windowOf(remaining, slot?.windowDurationMins, reset, index === 2 ? "individual" : undefined);
  });
  return snapshot(windows);
}

export function cachedQuota(row: Dict): Partial<QuotaSnapshot> {
  if (row.authState !== "ready" || typeof row.quotaCheckedAt !== "string" ||
      !Number.isFinite(Date.parse(row.quotaCheckedAt))) return {};
  const checked = new Date(row.quotaCheckedAt).toISOString();
  if (!Array.isArray(row.quotaWindows)) {
    // Pre-window catalogues carried the lowest reported value only.
    return validNumber(row.remainingQuota, 100) && Number.isInteger(row.remainingQuota)
      ? { remainingQuota: row.remainingQuota, quotaCheckedAt: checked } : {};
  }
  const windows = row.quotaWindows.slice(0, 96).flatMap((w: Dict) => {
    const group = typeof w?.group === "string" && /^(gemini|claude-gpt|individual|group-\d{1,2})$/.test(w.group)
      ? w.group as QuotaWindow["group"] : undefined;
    return windowOf(w?.remainingPercent, w?.durationMinutes, w?.resetsAt, group);
  });
  return snapshot(windows, checked) ?? {};
}
