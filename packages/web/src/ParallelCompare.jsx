import React, { useEffect, useRef, useState } from "react";
import { ErrorLine, Select, errText, rpc, useT } from "./shared";

export default function ParallelCompare({ host, group, onReceipt }) {
  const t = useT(),
    [comparison, setComparison] = useState(null),
    [choices, setChoices] = useState({}),
    [receipt, setReceipt] = useState(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const lock = useRef(false),
    intents = useRef(new Map());
  const mounted = useRef(false);
  async function readComparison() {
    const r = await rpc(host, "parallel.compare", { groupId: group.id });
    if (mounted.current) setComparison(r);
  }
  async function reloadComparison() {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      await readComparison();
    } catch (e) {
      if (mounted.current) setError(errText(e));
    } finally {
      lock.current = false;
      if (mounted.current) setPending(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    void reloadComparison();
    return () => {
      mounted.current = false;
    };
  }, [host, group.id]);
  const latest =
    receipt ??
    (group.latestMerge?.type === "parallel.apply" ? group.latestMerge : null);
  async function recoverJournal() {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      const r = await rpc(host, "parallel.recover", {
        groupId: group.id,
        requestId: crypto.randomUUID(),
      });
      await readComparison();
      onReceipt?.(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  function edit(file, patch) {
    setChoices((previous) => ({
      ...previous,
      [file.path]: { ...previous[file.path], ...patch },
    }));
  }
  function selectHunk(file, id, patch) {
    const old = choices[file.path]?.parts || {};
    edit(file, { parts: { ...old, [id]: { ...old[id], ...patch } } });
  }
  async function write(undo) {
    if (lock.current || (!undo && !comparison)) return;
    const selections = (comparison?.files || []).flatMap((f) => {
      const c = choices[f.path];
      if (!c?.source) return [];
      const selected = { path: f.path };
      if (c.source === "hunks") {
        selected.hunks = Object.entries(c.parts || {})
          .filter(([, p]) => !!p.source)
          .map(([id, part]) => ({
            id,
            source: part.source,
            ...(part.source === "manual" ? { text: part.text ?? "" } : {}),
          }));
        if (!selected.hunks.length) return [];
      } else selected.source = c.source;
      if (c.saveAs?.trim()) selected.saveAs = c.saveAs.trim();
      return [selected];
    });
    if (!undo && !selections.length) {
      setError(
        t("先选择要采纳的文件或段落。", "Choose a file or hunk to apply."),
      );
      return;
    }
    const params = undo
      ? { groupId: group.id, mergeId: latest.mergeId }
      : { groupId: group.id, expectedDigest: comparison.digest, selections };
    const key = JSON.stringify([undo, params]);
    if (!intents.current.has(key))
      intents.current.set(key, crypto.randomUUID());
    lock.current = true;
    setPending("checkingTargets");
    setError("");
    try {
      const r = await rpc(host, undo ? "parallel.undo" : "parallel.apply", {
        ...params,
        requestId: intents.current.get(key),
      });
      setReceipt(undo ? null : r.receipt || r);
      setChoices({});
      setPending(true);
      await readComparison();
      onReceipt?.(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  const member = (id) => group.members?.find((m) => m.id === id)?.modelId || id;
  return (
    <section className="parallel-compare form-stack">
      <div className="section-title">
        <h3>{t("比较并采纳修改", "Compare and apply changes")}</h3>
        <button
          disabled={pending}
          onClick={() => {
            setChoices({});
            void reloadComparison();
          }}
        >
          {t("刷新比较", "Refresh comparison")}
        </button>
      </div>
      <small>
        {t(
          "逐文件选择整份或文本段落。确认后写回来源工作区，未选文件保持原状。",
          "Choose whole files or text hunks to write back to the source workspace.",
        )}
      </small>
      <ErrorLine>{error}</ErrorLine>
      {pending === "checkingTargets" && (
        <small role="status">
          {t("正在核验目标文件的占用情况与内容…", "Checking target file use and content…")}
        </small>
      )}
      {error && (
        <button disabled={pending} onClick={recoverJournal}>
          {t("核实并恢复中断的合并", "Check and recover interrupted merges")}
        </button>
      )}
      {pending && !comparison && (
        <small role="status">{t("正在比较文件…", "Comparing files…")}</small>
      )}
      {comparison && !comparison.files?.length && (
        <p>{t("没有可比较的改动", "No file changes to compare")}</p>
      )}
      {comparison?.files?.map((f) => {
        const choice = choices[f.path] || {};
        return (
          <details key={f.path} className="compare-file">
            <summary>
              <strong>{f.path}</strong> · {f.kind}
              {f.hunks?.some((h) => h.conflict)
                ? " · " + t("有冲突", "Conflict")
                : ""}
            </summary>
            <p>{f.reason || ""}</p>
            <small>
              {t("基线", "Base")} <code>{f.baseHash || "—"}</code> ·{" "}
              {t("来源当前", "Current source")}{" "}
              <code>{f.currentHash || "—"}</code>
            </small>
            {(f.branches || []).map((b) => (
              <small key={b.id}>
                {member(b.id)} · {b.change} · <code>{b.hash || "—"}</code>
                {b.renamedFrom && " ← " + b.renamedFrom}
              </small>
            ))}
            <Select
              label={t("采纳来源", "Apply source") + " " + f.path}
              value={choice.source || ""}
              onChange={(source) => edit(f, { source })}
            >
              <option value="">{t("跳过此文件", "Skip file")}</option>
              <option value="base">{t("基线版本", "Base version")}</option>
              <option value="current">
                {t("来源当前版本", "Current source version")}
              </option>
              {(f.branches || []).map((b) => (
                <option key={b.id} value={b.id}>
                  {member(b.id)}
                  {b.change === "removed" ? " · " + t("删除", "Delete") : ""}
                </option>
              ))}
              {!!f.hunks?.length && (
                <option value="hunks">
                  {t("逐段选择", "Choose per hunk")}
                </option>
              )}
            </Select>
            {choice.source === "hunks" &&
              f.hunks.map((h) => (
                <div className="compare-hunk" key={h.id}>
                  <strong>
                    {h.start}–{h.end}
                    {h.conflict ? " · " + t("冲突", "Conflict") : ""}
                  </strong>
                  <details>
                    <summary>
                      {t("查看原文与各版本", "View base and alternatives")}
                    </summary>
                    <pre>{h.base}</pre>
                    {h.variants?.map((v) => (
                      <div key={v.source}>
                        <small>{member(v.source)}</small>
                        <pre>{v.text}</pre>
                      </div>
                    ))}
                  </details>
                  <Select
                    label={t("段落来源", "Hunk source") + " " + h.id}
                    value={choice.parts?.[h.id]?.source || ""}
                    onChange={(source) => selectHunk(f, h.id, { source })}
                  >
                    <option value="">{t("保留当前", "Keep current")}</option>
                    <option value="base">{t("使用基线", "Use base")}</option>
                    {(h.variants || [])
                      .filter(
                        (v) =>
                          !["base", "current", "manual"].includes(v.source),
                      )
                      .map((v) => (
                        <option key={v.source} value={v.source}>
                          {member(v.source)}
                        </option>
                      ))}
                    <option value="manual">
                      {t("手动编辑", "Edit manually")}
                    </option>
                  </Select>
                  {choice.parts?.[h.id]?.source === "manual" && (
                    <textarea
                      aria-label={t("手动合并文本", "Manual merge text")}
                      value={choice.parts[h.id].text || ""}
                      onChange={(e) =>
                        selectHunk(f, h.id, { text: e.target.value })
                      }
                    />
                  )}
                </div>
              ))}
            {choice.source && (
              <label>
                {t("另存为（可选）", "Save as (optional)")}
                <input
                  value={choice.saveAs || ""}
                  onChange={(e) => edit(f, { saveAs: e.target.value })}
                />
              </label>
            )}
          </details>
        );
      })}
      {!!comparison?.files?.length && (
        <button
          disabled={pending || !Object.values(choices).some((c) => !!c.source)}
          onClick={() => write(false)}
        >
          {t("确认采纳所选修改", "Apply selected changes")}
        </button>
      )}
      {latest?.mergeId && (
        <div role="status">
          <code>{latest.mergeId}</code>
          <button disabled={pending} onClick={() => write(true)}>
            {t("撤回本次采纳", "Undo this merge")}
          </button>
        </div>
      )}
    </section>
  );
}
