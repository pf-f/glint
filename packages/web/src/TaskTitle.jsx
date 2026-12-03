import React, { useState } from "react";
import { Pencil } from "lucide-react";
import { ErrorLine, errText, rpc, useT } from "./shared";

export default function TaskTitle({ host, task, editable, reload }) {
  const t = useT();
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  if (!task || !editable) return <h1>{task?.title || t("正在打开任务", "Opening task")}</h1>;
  async function save(event) {
    event.preventDefault();
    if (saving || !draft?.trim()) return;
    setSaving(true);
    try {
      await rpc(host, "task.update", { taskId: task.id, title: draft.trim() });
      reload();
      setDraft(null);
    } catch (e) { setError(errText(e)); }
    finally { setSaving(false); }
  }
  if (draft !== null) return (
    <form className="task-rename" onSubmit={save}>
      <input autoFocus aria-label={t("任务名称", "Task name")} value={draft}
        onChange={e => setDraft(e.target.value)} disabled={saving}
        onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); setDraft(null); } }} />
      <button disabled={saving || !draft.trim()}>{t("保存", "Save")}</button>
      <button type="button" disabled={saving} onClick={() => setDraft(null)}>{t("取消", "Cancel")}</button>
      <ErrorLine>{error}</ErrorLine>
    </form>
  );
  return <h1 aria-label={task.title}><button className="title-edit" title={t("重命名任务", "Rename task")}
    aria-label={t("重命名任务", "Rename task") + " · " + task.title}
    onClick={() => { setError(""); setDraft(task.title); }}>
    {task.title} <Pencil size={13} aria-hidden="true" />
  </button></h1>;
}
