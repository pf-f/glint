import React, { useEffect, useMemo, useState } from "react";
import { Activity, ArrowRight, Folder, RefreshCw } from "lucide-react";
import {
  ErrorLine,
  Modal,
  Select,
  safeRead,
  safeStore,
  statusName,
  useResource,
  useT,
} from "./shared";

export default function HostOverview({
  hosts,
  initial,
  initialTasks,
  close,
  openTask,
  openGroup,
}) {
  const t = useT(),
    [host, setHost] = useState(initial),
    [project, setProject] = useState(""),
    [attention, setAttention] = useState(false),
    [rev, setRev] = useState(0);
  const record = hosts.find((h) => h.id === host),
    online = host === "local" || record?.status === "connected";
  const fresh = useResource(host, "overview.list", { limit: 500 }, rev, online);
  const key = "glint.overview.v1." + host;
  useEffect(() => {
    if (fresh.value)
      safeStore(key, {
        at: new Date().toISOString(),
        tasks: fresh.value.tasks,
        groups: fresh.value.groups,
        capabilities: fresh.value.capabilities,
      });
  }, [fresh.value, key]);
  useEffect(() => {
    const off = window.glint?.onEvent?.((e) => {
      if (
        e.hostId === host &&
        (e.method === "events.push" || e.method === "host.connectionState")
      )
        schedule();
    });
    let timer;
    function schedule() {
      if (!timer)
        timer = setTimeout(() => {
          timer = null;
          setRev((v) => v + 1);
        }, 600);
    }
    return () => {
      off?.();
      clearTimeout(timer);
    };
  }, [host]);
  const previous = useMemo(() => safeRead(key, null), [key]),
    data = fresh.value || previous;
  const tasks = useMemo(
    () => data?.tasks || initialTasks.filter((x) => x.hostId === host),
    [data?.tasks, initialTasks, host],
  );
  const taskById = useMemo(() => new Map(tasks.map((x) => [x.id, x])), [tasks]);
  // User paths are absolute, so the virtual group cannot collide with a directory.
  const scratchGroup = "scratch";
  const projectOf = row => row.isScratch ? scratchGroup : row.projectCwd || row.cwd;
  const scratchLabel = t("无项目聊天", "Chats without a project");
  const paths = useMemo(() => [...new Set(tasks.map(projectOf).filter(Boolean))].sort(), [tasks]);
  const rows = useMemo(
    () =>
      tasks.filter(
        (x) =>
          (!project || projectOf(x) === project) &&
          (!attention || x.attentionState === "needs_you"),
      ),
    [tasks, project, attention],
  );
  const groups = useMemo(
    () =>
      (data?.groups || []).filter(
        (g) =>
          (!project ||
            g.cwd === project ||
            (g.sourceTaskId && taskById.has(g.sourceTaskId) && projectOf(taskById.get(g.sourceTaskId)) === project)) &&
          (!attention ||
            g.members?.some((m) =>
              ["paused_approval", "status_uncertain", "awaiting_manual"].includes(
                m.status,
              ),
            )),
      ),
    [data?.groups, project, attention, taskById],
  );
  return (
    <Modal title={t("任务总览", "Task overview")} close={close} wide>
      <div className="modal-body form-stack">
        <div className="overview-filters">
          <Select
            label={t("筛选执行主机", "Filter by host")}
            value={host}
            onChange={(id) => {
              setHost(id);
              setProject("");
            }}
          >
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label || h.id}
              </option>
            ))}
          </Select>
          <Select
            label={t("筛选项目", "Filter by project")}
            value={project}
            onChange={setProject}
          >
            <option value="">{t("所有项目", "All projects")}</option>
            {paths.map((p) => (
              <option key={p} value={p}>
                {p === scratchGroup ? scratchLabel : p}
              </option>
            ))}
          </Select>
          <label>
            <input
              type="checkbox"
              checked={attention}
              onChange={(e) => setAttention(e.target.checked)}
            />
            {t("只看等我处理", "Needs my attention")}
          </label>
          <button
            aria-label={t("刷新总览", "Refresh overview")}
            disabled={!online}
            onClick={() => setRev((v) => v + 1)}
          >
            <RefreshCw size={15} />
          </button>
        </div>
        <small role="status">
          {record?.label || host} ·{" "}
          {online && !fresh.error
            ? t("已连接", "Connected")
            : t("离线 · 最后一次快照", "Offline · last snapshot")}
          {(fresh.error || !online) &&
            previous?.at &&
            " · " + new Date(previous.at).toLocaleString()}
        </small>
        <ErrorLine>{fresh.error}</ErrorLine>
        {groups.map((g) => (
          <details key={g.id} className="overview-group">
            <summary>
              <Activity size={15} />{" "}
              {g.title || t("并行任务", "Parallel group")} ·{" "}
              {g.members?.length || 0}
              {t(" 位成员", " members")} · {statusName(g.status, t)}
            </summary>
            <small>
              {record?.label || host} ·{" "}
              {tasks.find((x) => x.id === g.sourceTaskId)?.cwd || g.cwd}
            </small>
            <button disabled={!online} onClick={() => openGroup(host, g.id)}>
              {t("打开任务组", "Open group")}
            </button>
            {g.members?.map((m) => {
              const row = tasks.find((x) => x.id === m.taskId);
              return (
                <button
                  className="overview-record"
                  key={m.id}
                  disabled={!online || !m.taskId}
                  onClick={() =>
                    openTask(
                      { id: m.taskId, hostId: host },
                      row?.attentionState === "needs_you",
                    )
                  }
                >
                  <span>
                    <strong>
                      {m.modelId} · {statusName(m.status, t)}
                    </strong>
                    <small>{m.cwd || row?.cwd}</small>
                    {row?.approvalTitle && <small>{row.approvalTitle}</small>}
                  </span>
                  <ArrowRight size={14} />
                </button>
              );
            })}
          </details>
        ))}
        {rows
          .filter(
            (row) =>
              !row.parallelGroupId ||
              !groups.some((g) => g.id === row.parallelGroupId),
          )
          .map((row) => (
            <button
              className="overview-record"
              key={row.id}
              disabled={!online}
              onClick={() =>
                openTask(
                  { ...row, hostId: host },
                  row.attentionState === "needs_you",
                )
              }
            >
              <Folder size={16} />
              <span>
                <strong>{row.title}</strong>
                <small>
                  {record?.label || host} · <span title={row.cwd}>{row.isScratch ? scratchLabel : row.cwd}</span>
                </small>
                <small>
                  {row.approvalTitle ||
                    row.attentionReason ||
                    statusName(row.status, t)}
                </small>
              </span>
              <span className="link">
                {row.attentionState === "needs_you"
                  ? t("去处理", "Review now")
                  : t("打开任务", "Open task")}
              </span>
            </button>
          ))}
        {!rows.length && !groups.length && (
          <p>
            {fresh.loading
              ? t("正在读取任务…", "Loading tasks…")
              : t("当前筛选下没有任务", "No tasks match these filters")}
          </p>
        )}
      </div>
    </Modal>
  );
}
