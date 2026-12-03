import React, { useState } from "react";
import { ErrorLine, errText, Field, rpc, Select, useResource, useT } from "./shared";

export function CodexGroupingSetting({ host }) {
  const t = useT();
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const result = useResource(host, "settings.get", {}, revision);
  const settings = result.value?.settings;
  const label = t("新会话分区", "New chat section");

  async function save(mode) {
    setSaving(true);
    setError("");
    try {
      await rpc(host, "settings.update", { values: { nativeGrouping: mode } });
      setRevision(n => n + 1);
    } catch (cause) {
      setError(errText(cause));
    } finally {
      setSaving(false);
    }
  }
  return <>
    <Field label={label}>
      <Select label={label} value={settings?.nativeGrouping === "glint" ? "glint" : "project"}
        onChange={save} disabled={saving || result.loading || !settings}>
        <option value="project">{t("按项目名", "By project name")}</option>
        <option value="glint">{t("统一到 Glint", "One Glint section")}</option>
      </Select>
    </Field>
    <ErrorLine>{error || result.error}</ErrorLine>
  </>;
}

export function CodexGroupingRetry({ host, taskId, reload }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function retry() {
    setBusy(true);
    setError("");
    try {
      await rpc(host, "task.retryGrouping", { taskId });
      reload();
    } catch (cause) {
      setError(errText(cause));
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" onClick={retry} disabled={busy}>
      {t("分区未完成 · 重试", "Grouping incomplete · Retry")}
    </button>
    <ErrorLine>{error}</ErrorLine>
  </>;
}
