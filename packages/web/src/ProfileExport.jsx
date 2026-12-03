import React, { useState } from "react";
import { Field, ErrorLine, rpc, errText, useT } from "./shared";
export default function ProfileExport({
  host,
  initialCwd,
  profileId,
  envKey,
  readOnly,
}) {
  const t = useT(),
    [cwd, setCwd] = useState(initialCwd || ""),
    [plan, setPlan] = useState(null),
    [mode, setMode] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function act(action) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const args = {
        cwd: cwd.trim(),
        profileId,
        envKey: cwd === initialCwd ? envKey : undefined,
      };
      if (action === "preview") {
        setPlan(await rpc(host, "profile.previewWorkspaceExport", args));
        setMode("preview");
      } else if (action === "apply") {
        await rpc(host, "profile.applyWorkspaceExport", {
          ...args,
          expectedDigest: plan.digest,
        });
        setPlan(null);
        setMode("applied");
      } else {
        await rpc(host, "profile.revertWorkspaceExport", { cwd: args.cwd });
        setPlan(null);
        setMode("reverted");
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="setting-card form-stack">
      <strong>{t("导出场景到项目", "Export this profile to a project")}</strong>
      <p>
        {t(
          "默认规则随会话发送。主动导出会写入下列项目文件，可供官方命令行工具直接使用。",
          "Rules are sent with each session by default. Exporting writes project files for use by the provider CLI.",
        )}
      </p>
      <Field
        label={t("此主机的项目绝对路径", "Absolute project path on this host")}
      >
        <input
          value={cwd}
          onChange={(e) => {
            setCwd(e.target.value);
            setMode("");
            setPlan(null);
            setError("");
          }}
        />
      </Field>
      <div className="actions">
        <button disabled={busy || !cwd.trim()} onClick={() => act("preview")}>
          {t("预览导出", "Preview export")}
        </button>
        <button
          disabled={busy || readOnly || !cwd.trim()}
          onClick={() => {
            setPlan(null);
            setMode("revert");
          }}
        >
          {t("撤回已有导出…", "Revert an export…")}
        </button>
      </div>
      {plan && (
        <>
          <code>{plan.digest}</code>
          {plan.files?.map((f) => (
            <div key={f.path}>
              <strong>{f.path}</strong> · {f.action}
            </div>
          ))}
          {plan.trackedRuleFile && (
            <p>
              {t(
                "受 Git 跟踪的规则文件会出现在改动列表中。",
                "The tracked rule file will appear in Git changes.",
              )}
            </p>
          )}
          {!!plan.conflicts?.length && (
            <ErrorLine>{plan.conflicts.join(" · ")}</ErrorLine>
          )}
          <button
            disabled={busy || readOnly || !!plan.conflicts?.length}
            onClick={() => act("apply")}
          >
            {t("确认写入预览中的文件", "Confirm writing these files")}
          </button>
        </>
      )}
      {mode === "revert" && (
        <>
          <p>
            {t(
              "将恢复导出前的文件。导出后被其他人修改的文件会产生冲突并保留。",
              "Restore the files from before export. Edits made since the export cause a conflict and stay in place.",
            )}
          </p>
          <button disabled={busy || readOnly} onClick={() => act("revert")}>
            {t("确认撤回", "Confirm revert")}
          </button>
        </>
      )}
      {mode === "applied" && (
        <small>{t("场景已导出。", "Profile exported.")}</small>
      )}
      {mode === "reverted" && (
        <small>{t("已恢复导出前的文件。", "Previous files restored.")}</small>
      )}
      <ErrorLine>{error}</ErrorLine>
    </section>
  );
}
