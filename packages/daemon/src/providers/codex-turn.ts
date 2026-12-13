import { type TurnOptions } from "../../../protocol/src/tasks.ts";
import { fail, type Dict } from "./common.ts";

const unavailable = () => fail(
  "当前模型不再支持所选速度或计划模式，请重新选择。消息尚未发送。",
  "ERR_TURN_OPTION_UNAVAILABLE",
);

// Accept only named choices. Do not forward arbitrary model configuration,
// instructions, sandbox settings, or unknown RPC properties.
export function checkedTurnOptions(value: unknown, launch: Dict, steer = false): { turnOptions?: TurnOptions } {
  if (value === undefined) return {};
  if (steer) throw fail(
    "速度和计划模式只适用于新回合。请排队或等当前回复结束。",
    "ERR_TURN_OPTION_STEER",
  );
  const v = value as Dict;
  if (launch.providerId !== "codex" || !v || typeof v !== "object" || Array.isArray(v) ||
      Object.keys(v).some(k => !["modelId", "serviceTier", "plan"].includes(k)) ||
      typeof v.modelId !== "string" || !v.modelId || v.modelId !== launch.modelId ||
      (v.plan !== undefined && v.plan !== true) ||
      (v.serviceTier !== undefined && !validTier(v.serviceTier)) ||
      (!v.plan && !v.serviceTier)) throw unavailable();
  return { turnOptions: { modelId: v.modelId, ...(v.plan ? { plan: true } : {}),
    ...(v.serviceTier ? { serviceTier: v.serviceTier } : {}) } };
}

function validTier(value: unknown): value is string {
  return typeof value === "string" && value !== "default" && /^[a-z][a-z0-9_-]{0,39}$/.test(value);
}

export function codexTiers(raw: unknown) {
  const tiers = new Map<string, { id: string; name: string }>();
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (validTier(row?.id) && typeof row.name === "string" && row.name.trim())
        tiers.set(row.id, { id: row.id, name: row.name.trim().slice(0, 42) });
    }
  }
  return [...tiers.values()];
}

// Validate against this process's advertised model, independent of the
// renderer cache. Turn options are deliberately excluded from thread/start.
export function codexTurnParameters(model: Dict, effort?: string, requested?: TurnOptions) {
  const { turnOptions } = checkedTurnOptions(requested, { providerId: "codex", modelId: model.id });
  const tier = turnOptions?.serviceTier;
  if ((tier && !model.serviceTiers?.some((row: Dict) => row.id === tier)) ||
      (turnOptions?.plan && !model.supportsPlan)) throw unavailable();
  return {
    // Do not set the sticky serviceTier field. The next turn must not inherit
    // a user's one-off higher-usage selection.
    ...(tier ? { serviceTierForTurn: tier } : {}),
    // Collaboration mode is sticky. Explicitly leave plan mode on a normal turn.
    ...(model.supportsPlan ? { collaborationMode: {
      mode: turnOptions?.plan ? "plan" : "default",
      settings: { model: model.id, reasoning_effort: effort || model.defaultReasoningEffort || null,
        developer_instructions: null },
    } } : {}),
  };
}
