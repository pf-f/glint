import React, { useRef, useState } from "react";
import {
  ArchiveRestore,
  File,
  Folder,
  MessageSquare,
  Paperclip,
  Link as LinkIcon,
  X,
} from "lucide-react";
import {
  ErrorLine,
  Field,
  Modal,
  Select,
  baseName,
  errText,
  providerName,
  rpc,
  useResource,
  useT,
} from "./shared";
import AttachBrowser from "./AttachBrowser";

export function ArchiveManager({ hosts, initial, close, onChange, openTask }) {
  const t = useT(),
    [host, setHost] = useState(initial),
    [search, setSearch] = useState(""),
    [revision, setRevision] = useState(0);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState("");
  const result = useResource(host, "task.list", { archived: true }, revision);
  const projects = useResource(host, "workspace.list", {}, revision);
  const folders = (projects.value?.workspaces || []).filter(
    (v) =>
      v.archived &&
      (v.displayName + " " + v.cwd)
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const rows = (result.value?.tasks || []).filter((v) =>
    (v.title + " " + v.cwd).toLowerCase().includes(search.toLowerCase()),
  );
  async function restore(taskId, folder = false) {
    if (busy) return;
    setBusy(taskId);
    setError("");
    try {
      await rpc(host, folder ? "workspace.update" : "task.update", {
        [folder ? "workspaceId" : "taskId"]: taskId,
        archived: false,
      });
      setRevision((v) => v + 1);
      onChange(host);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy("");
    }
  }
  return (
    <Modal title={t("已归档任务", "Archived tasks")} close={close}>
      <div className="modal-body form-stack">
        <div className="form-grid">
          <Field label={t("执行主机", "Host")}>
            <Select
              label={t("归档主机", "Archive host")}
              value={host}
              onChange={setHost}
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label || h.id}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("搜索", "Search")}>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("任务名或目录", "Task or folder")}
            />
          </Field>
        </div>
        {folders.map((row) => (
          <div className="archive-row" key={row.id}>
            <Folder size={17} />
            <div>
              <strong>{row.isScratch ? t("无项目聊天", "Chats without a project") : row.displayName}</strong>
              <small>{row.cwd}</small>
            </div>
            <button disabled={!!busy} onClick={() => restore(row.id, true)}>
              {t("还原项目", "Restore project")}
            </button>
          </div>
        ))}
        {rows.map((row) => (
          <div className="archive-row" key={row.id}>
            <MessageSquare size={17} />
            <div>
              <strong>{row.title}</strong>
              <small>{row.cwd}</small>
            </div>
            <button onClick={() => openTask({ ...row, hostId: host })}>
              {t("查看", "View")}
            </button>
            <button
              disabled={!!busy || row.readOnly}
              onClick={() => restore(row.id)}
            >
              <ArchiveRestore size={15} />
              {t("还原", "Restore")}
            </button>
          </div>
        ))}
        {!result.loading &&
          !result.error &&
          !rows.length &&
          !folders.length && (
            <p className="pane-empty">
              {t("没有匹配的已归档任务", "No matching archived tasks")}
            </p>
          )}
        <ErrorLine>{result.error || projects.error || error}</ErrorLine>
      </div>
    </Modal>
  );
}

export function ReferenceTask({
  host,
  detail,
  initialEvent,
  close,
  accept,
  loadOlder,
}) {
  const t = useT(),
    [ids, setIds] = useState(initialEvent ? [initialEvent] : []),
    [refs, setRefs] = useState([]),
    [files, setFiles] = useState([]);
  const [pick, setPick] = useState(""),
    [frozen, setFrozen] = useState(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const pending = useRef(false);
  // A draft or the generated handoff envelope must not be offered as
  // ordinary reference material. The Host independently verifies the selection.
  const delivered = new Set(detail.events
    .filter(e => e.type === "delivery.received")
    .map(e => e.payload?.dispatchId));
  const messages = detail.events.filter(({ type, payload: p }) =>
    (type === "user.message" || type === "agent.message") && p?.text &&
    !p.parallelGenerated && (!p.handoffId || p.silent) &&
    (!p.dispatchId || type === "agent.message" || delivered.has(p.dispatchId)));

  async function preview() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await rpc(host, "task.prepareReference", {
        sourceTaskId: detail.task.id,
        eventIds: ids,
        references: refs,
        attachments: files,
      });
      setFrozen(r.reference);
    } catch (e) {
      setError(errText(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      title={detail.task.isScratch ? t("引用到新无项目聊天", "Reference in a new chat without a project") : t("引用到同项目新任务", "Reference in a new project task")}
      close={close}
    >
      <div className="modal-body form-stack">
        <div className="context-path">
          <Folder size={14} /> {detail.task.cwd}
        </div>
        {frozen ? (
          <>
            <h3>{t("冻结的引用材料", "Frozen reference material")}</h3>
            <pre className="frozen">{frozen.compiledPrompt}</pre>
            <small>SHA-256</small>
            <code className="digest">{frozen.digest}</code>
          </>
        ) : (
          <>
            <p>
              {t(
                "选中的消息与文件会在新任务首次发送时提供给助理。新任务拥有独立的会话。",
                "Selected material accompanies the first message in a new, independent task.",
              )}
            </p>
            <div className="reference-events">
              {detail.hasOlder && (
                <button className="link" onClick={loadOlder}>
                  {t("载入更早消息", "Load earlier messages")}
                </button>
              )}
              {messages.map((e) => (
                <label key={e.id}>
                  <input
                    type="checkbox"
                    checked={ids.includes(e.id)}
                    onChange={() =>
                      setIds((v) =>
                        v.includes(e.id)
                          ? v.filter((i) => i !== e.id)
                          : [...v, e.id],
                      )
                    }
                  />
                  <span>
                    <small>
                      #{e.seq} ·{" "}
                      {e.type === "user.message"
                        ? t("你", "You")
                        : providerName(
                            detail.segments.find((s) => s.id === e.segmentId)
                              ?.providerId || detail.task.providerId,
                          )}
                    </small>
                    {e.payload.text}
                  </span>
                </label>
              ))}
            </div>
            <div className="attachment-action">
              {!detail.task.isScratch && <button onClick={() => setPick("refs")}>
                <LinkIcon size={14} />
                {t("仅引用路径", "Reference a path")}
              </button>}
              <button onClick={() => setPick("files")}>
                <Paperclip size={14} />
                {t("附上文件内容", "Attach file contents")}
              </button>
            </div>
            {pick && (
              <AttachBrowser
                host={host}
                taskId={detail.task.id}
                cwd={detail.task.cwd}
                close={() => setPick("")}
                onSelect={(v) => {
                  (pick === "refs" ? setRefs : setFiles)((old) => [
                    ...new Set([...old, v]),
                  ]);
                  setPick("");
                }}
              />
            )}
            {[
              [refs, setRefs],
              [files, setFiles],
            ].map(([rows, update], kind) =>
              rows.map((v) => (
                <button
                  key={kind + v}
                  className="link"
                  title={v}
                  onClick={() => update((a) => a.filter((x) => x !== v))}
                >
                  <File size={14} />
                  {baseName(v)}
                  <X size={12} />
                </button>
              )),
            )}
          </>
        )}
        <ErrorLine>{error}</ErrorLine>
      </div>
      <footer className="modal-foot">
        <button onClick={close}>{t("取消", "Cancel")}</button>
        {frozen ? (
          <>
            <button onClick={() => setFrozen(null)}>
              {t("调整材料", "Change selection")}
            </button>
            <button className="primary" onClick={() => accept(frozen)}>
              {t("打开新任务草稿", "Open new task draft")}
            </button>
          </>
        ) : (
          <button
            className="primary"
            disabled={busy || !(ids.length + refs.length + files.length)}
            onClick={preview}
          >
            {t("预览引用", "Preview reference")}
          </button>
        )}
      </footer>
    </Modal>
  );
}
