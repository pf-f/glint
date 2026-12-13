import React, { useEffect, useId, useRef, useState } from "react";
import { Check, Loader2, Search } from "lucide-react";
import { ErrorLine, Field, Select, useT } from "./shared";
import "./modelPicker.css";

export function ReasoningPicker({ modelId, model, value, onChange }) {
  const t = useT();
  const levels = model?.reasoningEfforts || [];
  if (!modelId || !model) return null;
  if (levels.length < 2) {
    return value && !levels.includes(value)
      ? <button type="button" onClick={() => onChange("")}>{t("恢复默认思考强度", "Use default reasoning effort")}</button>
      : null;
  }
  return (
    <Field label={t("思考强度", "Reasoning effort")}>
      <Select label={t("思考强度", "Reasoning effort")} value={value || ""} onChange={onChange}>
        <option value="">{[t("默认思考强度", "Default reasoning effort"), model.defaultReasoningEffort].filter(Boolean).join(" · ")}</option>
        {value && !levels.includes(value) && <option value={value} disabled>{value} · {t("上次配置", "Previous setting")}</option>}
        {levels.map((level) => <option key={level} value={level}>{level}</option>)}
      </Select>
    </Field>
  );
}

export default function ModelPicker({ models, value, onChange, query, setQuery, allowDefault, loading = false, error, focusOnMount = false, compact = false }) {
  const t = useT(), listId = useId(), input = useRef(null);
  const composing = useRef(false), committedAt = useRef(null);
  const [cursor, setCursor] = useState(null);
  const selected = models.find((item) => item.id === value);
  const choices = allowDefault
    ? [{ id: "", label: t("默认模型", "Provider default") }, ...models]
    : models;
  const normalized = query.trim().toLowerCase();
  const visible = choices.filter((item) =>
    !normalized || [item.label, item.id].some((text) => text?.toLowerCase().includes(normalized)));
  const highlighted = visible.find((item) => item.id === cursor)
    || visible.find((item) => item.id === value) || visible[0];
  const activeIndex = visible.indexOf(highlighted);
  useEffect(() => {
    if (focusOnMount) input.current?.focus({ preventScroll: true });
  }, [focusOnMount]);
  useEffect(() => {
    if (document.activeElement === input.current && activeIndex >= 0)
      document.getElementById(listId + "-" + activeIndex)?.scrollIntoView({ block: "nearest" });
  }, [listId, activeIndex, query]);
  function choose(item) {
    if (!item) return;
    onChange(item.id);
    setCursor(item.id);
  }
  function onKeyDown(event) {
    const { key } = event;
    const sinceCommit = committedAt.current == null ? Infinity : event.timeStamp - committedAt.current;
    committedAt.current = null;
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      ((key === "Enter" || key === "Escape") && sinceCommit >= 0 && sinceCommit <= 50)) {
      if (key === "Escape") event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key) && visible.length) {
      // Home and End retain their ordinary text-editing use inside a query.
      if ((key === "Home" || key === "End") && query.length) return;
      event.preventDefault();
      const index = key === "Home" ? 0 : key === "End" ? visible.length - 1
        : Math.max(0, Math.min(visible.length - 1, activeIndex + (key === "ArrowDown" ? 1 : -1)));
      setCursor(visible[index].id);
    } else if (key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      choose(highlighted);
    }
  }
  return (
    <div className="model-picker">
      {!compact && <div className="picker-selected" aria-live="polite">
        <span>{t("已选模型", "Selected model")}</span>
        <strong>{selected?.label || value || (allowDefault ? t("默认模型", "Provider default") : t("尚未选择", "None selected"))}</strong>
      </div>}
      <div className="picker-search">
        <Search size={14} aria-hidden="true" />
        <input ref={input} type="text" role="combobox" aria-label={t("搜索模型", "Search models")}
          aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={activeIndex >= 0 ? listId + "-" + activeIndex : undefined}
          placeholder={t("搜索名称或模型 ID", "Search name or model ID")}
          value={query} onChange={(event) => { setQuery(event.target.value); setCursor(null); }} onKeyDown={onKeyDown}
          onCompositionStart={() => { composing.current = true; committedAt.current = null; }}
          onCompositionEnd={(event) => { composing.current = false; committedAt.current = event.timeStamp; }}
          onKeyUp={() => { committedAt.current = null; }}
          onBlur={() => { composing.current = false; committedAt.current = null; }} />
      </div>
      {normalized && <small className="picker-filter" role="status">
        {t("筛选中", "Filtered")} · {visible.length}
        <button type="button" className="link" onClick={() => { setQuery(""); input.current?.focus(); }}>{t("清除筛选", "Clear filter")}</button>
      </small>}
      <div id={listId} role="listbox" aria-label={t("可选模型", "Available models")} className="picker-options" aria-busy={loading}>
        {visible.map((item, index) => (
          <div key={item.id} id={listId + "-" + index} role="option" aria-label={item.id || item.label}
            aria-selected={item.id === value} data-model-id={item.id} data-active={index === activeIndex}
            onMouseDown={(event) => event.preventDefault()} onClick={() => { choose(item); if (!compact) input.current?.focus({ preventScroll: true }); }}>
            <span><strong>{item.label || item.id}</strong>
              {item.label && item.id && item.label !== item.id && <code>{item.id}</code>}
              {item.verifiedFree && item.priceCheckedAt && <small>{t("零价核实于", "Zero price checked at")} {new Date(item.priceCheckedAt).toLocaleTimeString()}</small>}
            </span>
            {item.id === value && <Check size={15} aria-hidden="true" />}
          </div>
        ))}
      </div>
      {loading && <small className="picker-loading" role="status"><Loader2 size={13} className="spin" aria-hidden="true" />{t("正在加载模型…", "Loading models…")}</small>}
      {error && <ErrorLine>{t("无法加载模型列表", "Could not load the model list")} · {error}</ErrorLine>}
      {!loading && !error && !visible.length && <small role="status">{normalized
        ? t("没有匹配的模型", "No matching models") : t("没有已核实的可选模型", "No verified choices available")}</small>}
    </div>
  );
}
