import { fail, type Dict } from "./common.ts";

export function reasoningLevels(values: unknown[], defaultLevel?: unknown) {
  const reasoningEfforts = [...new Set(values.filter((v): v is string =>
    typeof v === "string" && v.length > 0 && v !== "default"))];
  return {
    reasoningEfforts,
    supportsReasoning: reasoningEfforts.length > 0,
    ...(typeof defaultLevel === "string" && reasoningEfforts.includes(defaultLevel)
      ? { defaultReasoningEffort: defaultLevel } : {}),
  };
}

export function requireEffort(level: unknown, model?: Dict) {
  if (level != null && level !== "" && !model?.reasoningEfforts?.includes(level))
    throw fail("助理未提供该模型的这档推理强度，请重新选择。", "ERR_REASONING_UNAVAILABLE");
}
