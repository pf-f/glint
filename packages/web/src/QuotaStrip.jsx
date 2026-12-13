import React, { useEffect, useId, useRef, useState } from "react";
import { ChevronUp, Clock3, RefreshCw, Settings2 } from "lucide-react";
import { IconButton, rpc, statusName, useT } from "./shared";
import "./styles/quota.css";

const names = { codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" };
const refreshAge = 5 * 60_000;

function percent(value) {
  if (value > 0 && value < 1) return "<1%";
  if (value > 99 && value < 100) return ">99%";
  return Math.round(value) + "%";
}

function duration(minutes, t) {
  if (minutes === 10080) return t("周", "wk");
  if (!minutes) return "";
  if (minutes % 1440 === 0) return minutes / 1440 + "d";
  return minutes % 60 === 0 ? minutes / 60 + "h" : minutes + "m";
}

function date(value, t) {
  if (!Number.isFinite(Date.parse(value))) return "";
  return new Date(value).toLocaleString(t("zh-CN", "en"), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
}

function groupName(group, t) {
  if (group === "gemini") return "Gemini";
  if (group === "claude-gpt") return "Claude / GPT";
  if (group === "individual") return t("个人限额", "Individual limit");
  return group ? t("模型组 ", "Group ") + group.split("-")[1] : "";
}

function describe(provider, now, t) {
  const { authState, installed, quotaWindows, remainingQuota, quotaCheckedAt } = provider;
  const ready = installed !== false && authState === "ready";
  const status = installed === false ? t("未安装", "Not installed") : statusName(authState || "unknown", t);
  const valid = value => Number.isFinite(value) && value >= 0 && value <= 100;
  const windows = !ready || provider.id === "opencode" ? [] :
    Array.isArray(quotaWindows) ? quotaWindows.filter(row => valid(row?.remainingPercent)) :
    valid(remainingQuota) ? [{ remainingPercent: remainingQuota }] : [];
  const expired = windows.some(row => Date.parse(row.resetsAt) <= now);
  const age = now - Date.parse(quotaCheckedAt);
  const stale = expired || !Number.isFinite(age) || age >= refreshAge || provider.status === "error";
  // Preserve model groups in the popover. In the compact row only compare
  // like periods, never the individual spend cap and a time window.
  const byPeriod = new Map();
  for (const row of windows) {
    if (row.group === "individual" && windows.length > 1) continue;
    const key = row.durationMinutes;
    if (!byPeriod.has(key) || row.remainingPercent < byPeriod.get(key).remainingPercent) byPeriod.set(key, row);
  }
  const brief = Array.from(byPeriod.values()).sort((a, b) => a.remainingPercent - b.remainingPercent)
    .slice(0, 2).sort((a, b) => a.durationMinutes - b.durationMinutes);
  return { ...provider, status, ready, stale, windows, brief, expired };
}

function Detail({ row, t, failed }) {
  const grouped = Object.groupBy(row.windows, w => w.group || "");
  return <section className="quota-section" data-agent={row.id}>
    <header>
      <strong><i />{names[row.id]}</strong>
      <small>{row.windows.length ? t("更新于 ", "Updated ") + date(row.quotaCheckedAt, t) : row.status}</small>
    </header>
    {failed && <small role="status">{t("刷新失败，请稍后重试。", "Refresh failed. Try again later.")}</small>}
    {!row.windows.length && row.ready && <small>
      {row.id === "opencode" ? t("仅免费模型，未提供统一额度。", "Free models only. No shared limit reported.") :
        t("助理暂未提供额度。", "No limit reported.")}
    </small>}
    {Object.entries(grouped).map(([group, windows]) => <div key={group}>
      {group && <div className="quota-group">{groupName(group, t)}</div>}
      {windows.map((w, i) => {
        const value = w.remainingPercent;
        const reset = date(w.resetsAt, t);
        return <div key={i} className="quota-window">
          <span>{duration(w.durationMinutes, t) || t("剩余", "Left")}</span>
          <span className="quota-track" aria-hidden="true">
            <span style={{ width: value + "%" }} data-critical={value <= 10 || undefined} />
          </span>
          <b>{percent(value)}</b>
          <small>{reset ? t(reset + " 重置", "Resets " + reset) : t("重置时间未知", "Reset unknown")}</small>
        </div>;
      })}
    </div>)}
    {row.expired && <small>{t("已过重置时间，请刷新。", "Reset time passed. Refresh for new values.")}</small>}
  </section>;
}

export function QuotaStrip({ host, providers, connected, replay, onSettings }) {
  const t = useT(), panel = useRef(null), id = useId();
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState([]);
  const lastAttempt = useRef(0);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // Only user actions can trigger an extra catalogue read. The daemon shares
  // concurrent reads and publishes provider.catalogChanged with the new snapshot.
  const rows = Object.keys(names).map(id => describe(providers.find(p => p.id === id) || { id }, now, t));
  const tracked = rows.filter(row => row.id !== "opencode");
  const canRead = connected && !replay && !busy;
  async function refresh(automatic) {
    if (!canRead || (automatic && Date.now() - lastAttempt.current < 60_000)) return;
    const targets = tracked.filter(row => !automatic || (row.ready && row.stale));
    if (!targets.length) return;
    lastAttempt.current = Date.now();
    setBusy(true);
    setFailed([]);
    const results = await Promise.allSettled(targets.map(row =>
      rpc(host, "provider.listModels", { providerId: row.id, forceRefresh: true })));
    setFailed(targets.filter((_, i) => results[i].status === "rejected").map(row => row.id));
    setNow(Date.now());
    setBusy(false);
  }
  const title = t("剩余额度", "Remaining limits");
  const cached = tracked.some(row => row.windows.length && (!connected || row.stale || failed.includes(row.id)));
  const SummaryIcon = cached ? Clock3 : ChevronUp;
  const tip = [title + (cached ? t(" · 含上次记录", " · Includes cached values") : ""),
    t("同一周期显示各模型组的最低剩余值", "Lowest remaining percentage per period"),
    ...rows.map(row => names[row.id] + " · " + (row.brief.length && !row.expired
      ? row.brief.map(w => percent(w.remainingPercent) + " " + duration(w.durationMinutes, t)).join(" · ")
      : row.status))].join("\n");
  return <div className="quota-strip">
    <button type="button" className="quota-summary" popoverTarget={id} title={tip} aria-label={tip}>
      {tracked.map(row => <span key={row.id} className="quota-summary-row" data-agent={row.id}
        data-cached={(!connected || row.stale || failed.includes(row.id)) || undefined}>
        <span className="quota-source"><i data-ready={row.ready} />{row.id === "codex" ? "Codex" : "AGY"}</span>
        {row.expired ? <small>{t("待刷新", "Refresh needed")}</small> :
          !row.brief.length ? <small>{row.ready ? t("未提供", "Unavailable") : row.status}</small> :
          row.brief.map((w, i) => <span className="quota-value" key={i}>
            <b data-critical={w.remainingPercent <= 10 || undefined}>{percent(w.remainingPercent)}</b>
            <small>{duration(w.durationMinutes, t)}</small>
          </span>)}
      </span>)}
      <SummaryIcon size={13} aria-hidden />
    </button>
    <div id={id} ref={panel} className="quota-popover" popover="auto" role="dialog" aria-label={title}
      onToggle={event => {
        if (event.currentTarget.matches(":popover-open")) {
          setNow(Date.now());
          void refresh(true);
        }
      }}>
      <header>
        <strong>{title}</strong>
        <IconButton label={t("刷新额度", "Refresh limits")} icon={RefreshCw} aria-busy={busy}
          onClick={() => refresh(false)} disabled={!canRead} />
      </header>
      {!connected && <small role="status">{t("主机离线，显示上次记录。", "Host offline. Showing last known values.")}</small>}
      {rows.map(row => <Detail key={row.id} row={row} t={t} failed={failed.includes(row.id)} />)}
      <button className="quota-settings" type="button" onClick={() => { panel.current?.hidePopover(); onSettings(); }}>
        <Settings2 size={14} />{t("助理设置", "Assistant settings")}
      </button>
    </div>
  </div>;
}
