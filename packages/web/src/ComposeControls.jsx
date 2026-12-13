import React, { useEffect, useLayoutEffect, useState } from "react";
import { Brain, ChevronDown, Cpu, Layers3, ListTodo, Plus, Shield, ShieldCheck, ShieldOff, X, Zap } from "lucide-react";
import ModelPicker from "./ModelPicker";
import { agentIds, agentLabel } from "./WorkspaceShell";
import { IconButton, permissionName, profileName, Select, statusName, useT } from "./shared";
import "./styles/composeControls.css";

// Speed may increase usage. Scope it to one visible composer and never save it in
// presets, the restored location, a task, or another editor's draft.
export function useTurnControls(editorKey) {
  const [choice, setChoice] = useState(null);
  const options = choice?.key === editorKey ? choice?.options : undefined;
  useLayoutEffect(() => {
    setChoice(old => old && old.key !== editorKey ? null : old);
  }, [editorKey]);
  return {
    options,
    clear: () => setChoice(old => old?.key === editorKey ? null : old),
    update(modelId, changes) {
      const next = { ...(options?.modelId === modelId ? options : {}), ...changes };
      setChoice(next.plan || next.serviceTier ? { key: editorKey, options: {
        modelId, ...(next.plan ? { plan: true } : {}), ...(next.serviceTier ? { serviceTier: next.serviceTier } : {}),
      } } : null);
    },
  };
}

function effortName(level, t) {
  return {
    minimal: t("最低", "Minimal"), low: t("低", "Low"), medium: t("中", "Medium"),
    high: t("高", "High"), xhigh: t("极高", "Extra high"), ultra: t("超高", "Ultra"),
  }[level] || level;
}

function speedName(tier, t) {
  if (tier?.name === "Fast") return t("快速", "Fast");
  if (tier?.name === "Ultrafast") return t("极速", "Ultrafast");
  return tier?.name;
}

function shortPermissionName(mode, t) {
  return {
    read_only: t("只读", "RO"),
    workspace_auto: t("区内", "WS"),
    full_access: t("全权", "Full"),
  }[mode] || permissionName(mode, t);
}

// Read-only access and asking for a plan are independent choices.
function accessLabel(mode, t) {
  return mode === "read_only" ? t("只读访问", "Read only") : permissionName(mode, t);
}

export function ComposeModelPicker({ providers, browse, chooseProvider, models, model, onChange, loading, error, allowDefault }) {
  const t = useT();
  const [query, setQuery] = useState("");
  useEffect(() => {
    setQuery("");
  }, [browse]);
  return <>
    <div className="agent-groups" aria-label={t("本地订阅", "Local subscriptions")}>
      {agentIds.map((id) => {
        const provider = providers.find((p) => p.id === id);
        return <button key={id} type="button" aria-pressed={browse === id}
          title={agentLabel(id) + " · " + statusName(provider?.authState || "unknown", t)}
          disabled={provider?.installed === false}
          onClick={() => chooseProvider(id)}>
          <i className="agent-color" data-agent={id} />{agentLabel(id)}
        </button>;
      })}
    </div>
    <ModelPicker key={browse} models={models} value={model} onChange={onChange}
      query={query} setQuery={setQuery} allowDefault={allowDefault && browse !== "opencode" && models.length > 0}
      loading={loading} error={error} focusOnMount compact />
  </>;
}

export function ComposeControls({ menu, agentId, modelLabel, modelRecord, controls, running, reasoning, reasoningLevels, onReasoning,
  permission, onPermission, environments, env, onEnv, disabled, onModelOpen, onAttachMenu, children }) {
  const t = useT();
  const model = agentId === "codex" ? modelRecord : undefined;
  const tiers = model?.serviceTiers || [];
  const options = controls?.options;
  const speed = tiers.find(row => row.id === options?.serviceTier);
  const levels = reasoningLevels.length ? reasoningLevels : modelRecord?.reasoningEfforts || [];
  const effort = effortName(reasoning || modelRecord?.defaultReasoningEffort, t);
  const ShieldIcon = permission === "full_access" ? ShieldOff : permission === "read_only" ? ShieldCheck : Shield;
  const planLabel = t("计划模式", "Plan mode");
  const displayModel = modelRecord?.label || modelLabel;
  useLayoutEffect(() => {
    if (options && (agentId !== "codex" || (model && model.id !== options.modelId))) controls.clear();
  }, [agentId, model?.id, options]);
  return <>
    {options && <div className="turn-summary" role="status">
      <span>{[
        running ? t("排队的下一轮", "Next queued turn") : t("仅下一轮", "Next turn only"),
        options.plan && t("先规划，权限不变", "Plan first, permissions unchanged"),
        options.serviceTier && (speed ? speedName(speed, t) + t("可能增加用量", " may increase usage") : t("请重新确认速度", "Confirm speed again")),
      ].filter(Boolean).join(" · ")}</span>
      <IconButton icon={X} label={t("清除本轮选项", "Clear turn options")} disabled={disabled} onClick={controls.clear} />
    </div>}
    <div className="compose-bottom compose-controls turn-controls">
    <IconButton icon={Plus} data-menu-trigger="attachment" aria-expanded={menu === "attachment"}
      label={t("添加附件", "Attach file")} disabled={disabled} onClick={onAttachMenu} />
    <button type="button" className="model-capsule" data-menu-trigger="model" disabled={disabled}
      aria-label={t("模型与思考强度", "Model and reasoning effort")} aria-expanded={menu === "model"}
      title={[agentLabel(agentId), displayModel, modelLabel !== displayModel && modelLabel].filter(Boolean).join(" · ")}
      onClick={onModelOpen}>
      <i className="agent-color" data-agent={agentId} />
      <span className="capsule-agent">{agentId ? agentLabel(agentId) : t("选择助理", "Choose an agent")}</span>
      {displayModel && <span className="capsule-model">{displayModel}</span>}
      <ChevronDown size={12} className="capsule-arrow" />
    </button>
    {levels.length > 1 && <label className="composer-select reasoning-select" title={[t("思考强度", "Reasoning effort"), effort].filter(Boolean).join(" · ")}>
      <Brain size={16} aria-hidden />
      <Select label={t("思考强度", "Reasoning effort")} value={reasoning} disabled={disabled} onChange={onReasoning}>
        <option value="">{[t("默认思考", "Default effort"), effortName(modelRecord?.defaultReasoningEffort, t)].filter(Boolean).join(" · ")}</option>
        {reasoning && !levels.includes(reasoning) && <option value={reasoning} disabled>{reasoning}</option>}
        {levels.map((level) => <option key={level} value={level}>{effortName(level, t)}</option>)}
      </Select>
      <span className="select-display" aria-hidden>{effort || t("思考", "Effort")}</span>
      <ChevronDown size={11} className="select-chevron" aria-hidden />
    </label>}
    <label className="composer-select permission-select" data-permission={permission} title={accessLabel(permission, t)}>
      <ShieldIcon size={16} aria-hidden />
      <Select label={t("权限", "Permissions")} value={permission} onChange={onPermission} disabled={disabled}>
        {["read_only", "workspace_auto", "full_access"].map((id) => <option key={id} value={id}>{accessLabel(id, t)}</option>)}
      </Select>
      <span className="select-display select-full" aria-hidden>{accessLabel(permission, t)}</span>
      <span className="select-short" aria-hidden>{shortPermissionName(permission, t)}</span>
      <ChevronDown size={11} className="select-chevron" aria-hidden />
    </label>
    {controls && tiers.length > 0 && <label className="composer-select speed-select" data-enabled={!!speed}
      title={t("本轮速度 · 加速可能增加额度消耗", "Turn speed · Faster responses may use more quota")}>
      <Zap size={16} aria-hidden />
      <Select label={t("本轮速度", "Turn speed")} value={options?.serviceTier || ""} disabled={disabled}
        onChange={serviceTier => controls.update(model.id, { serviceTier })}>
        <option value="">{t("默认速度", "Default speed")}</option>
        {tiers.map(item => <option key={item.id} value={item.id}>
          {speedName(item, t)} · {t("仅本轮，可能增加用量", "This turn only, may increase usage")}
        </option>)}
      </Select>
    </label>}
    {controls && model?.supportsPlan && <IconButton icon={ListTodo} label={planLabel}
      title={t("计划模式 · 下一轮先规划，不改变执行权限", "Plan the next turn without changing permissions")}
      active={!!options?.plan} aria-pressed={!!options?.plan} disabled={disabled}
      onClick={() => controls.update(model.id, { plan: !options?.plan })} />}
    {!!environments.length && <label className="composer-select environment-select" title={t("脚本环境", "Environment")}>
      <Cpu size={14} aria-hidden />
      <Select label={t("脚本环境", "Environment")} value={env} onChange={onEnv} disabled={disabled}>
        <option value="">{t("默认环境", "Default environment")}</option>
        {environments.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
      </Select>
      <span className="select-display" aria-hidden>{environments.find((item) => item.key === env)?.label || t("环境", "Environment")}</span>
      <ChevronDown size={11} className="select-chevron" aria-hidden />
    </label>}
    <div className="right">{children}</div>
    </div>
  </>;
}

export function PresetPicker({ profiles, profile, onChange }) {
  const t = useT();
  return <label className="workspace-host-control preset-control" title={t("启动预设", "Launch preset")}>
    <Layers3 size={14} aria-hidden />
    <Select label={t("启动预设", "Launch preset")} value={profile} onChange={onChange}>
      <option value="general">{t("启动预设", "Launch preset")}</option>
      {profiles.filter((item) => item.id !== "general").map((item) =>
        <option key={item.id} value={item.id}>{profileName(item, t)}</option>)}
    </Select>
  </label>;
}
