import React, { useEffect, useMemo, useRef, useState } from "react";
import { File, Folder, MessageSquare, Search } from "lucide-react";
import { ErrorLine, Modal, useResource, useT } from "./shared";
export default function TaskSearch({
  tasks,
  host,
  taskId,
  attentionOnly,
  close,
  openTask,
  openFile,
}) {
  const t = useT(),
    [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [limit, setLimit] = useState(80),
    [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef(null);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 220);
    return () => clearTimeout(timer);
  }, [search]);
  const files = useResource(
    host,
    "fs.search",
    { taskId, query, limit: 80 },
    0,
    !!taskId && !!query && !attentionOnly,
  );
  const shown = useMemo(
    () =>
      tasks.filter((row) =>
        (row.title + " " + row.hostId + " " + row.cwd + (row.isScratch ? " " + t("无项目聊天", "Chats without a project") : ""))
          .toLocaleLowerCase()
          .includes(search.trim().toLocaleLowerCase()),
      ),
    [tasks, search, t],
  );
  const visibleTasks = shown.slice(0, limit);
  const visibleFiles = useMemo(
    () => (taskId && query && !attentionOnly ? (files.value?.entries || []).filter((entry) => entry.kind !== "dir") : []),
    [taskId, query, attentionOnly, files.value],
  );
  const items = useMemo(
    () => [
      ...visibleTasks.map((row) => ({ kind: "task", key: "task:" + row.hostId + row.id, row })),
      ...visibleFiles.map((entry) => ({ kind: "file", key: "file:" + entry.path, entry })),
    ],
    [visibleTasks, visibleFiles],
  );
  useEffect(() => {
    setActiveIndex(0);
  }, [search, query]);
  const clamped = items.length ? Math.min(activeIndex, items.length - 1) : -1;
  useEffect(() => {
    if (clamped < 0) return;
    listRef.current?.querySelector('[data-search-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [clamped]);
  function activate(item) {
    if (!item) return;
    if (item.kind === "task") openTask(item.row);
    else {
      close();
      openFile(item.entry.path);
    }
  }
  return (
    <Modal
      title={
        attentionOnly
          ? t("需要你处理", "Needs attention")
          : t("搜索任务与文件", "Search tasks and files")
      }
      close={close}
    >
      <div className="modal-body" ref={listRef}>
        <div className="input-icon">
          <Search size={17} />
          <input
            autoFocus
            aria-label={t("搜索", "Search")}
            placeholder={t(
              "输入任务名、目录或当前任务文件名",
              "Find tasks, folders or files in this task",
            )}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setLimit(80);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowDown" && items.length) {
                e.preventDefault();
                setActiveIndex((i) => (i + 1) % items.length);
              } else if (e.key === "ArrowUp" && items.length) {
                e.preventDefault();
                setActiveIndex((i) => (i - 1 + items.length) % items.length);
              } else if (e.key === "Enter" && clamped >= 0) {
                e.preventDefault();
                activate(items[clamped]);
              }
            }}
          />
        </div>
        <h4 className="search-heading">{t("任务", "Tasks")}</h4>
        {visibleTasks.map((row, idx) => (
          <button
            className={"search-hit" + (clamped === idx ? " active" : "")}
            data-search-active={clamped === idx || undefined}
            key={row.hostId + row.id}
            onMouseEnter={() => setActiveIndex(idx)}
            onClick={() => openTask(row)}
          >
            <MessageSquare size={15} />
            <span>
              <strong>{row.title}</strong>
              <small title={row.cwd}>{row.isScratch ? t("无项目聊天", "Chats without a project") : row.cwd}</small>
            </span>
          </button>
        ))}
        {shown.length > limit && (
          <button className="link" onClick={() => setLimit((v) => v + 80)}>
            {t("显示更多任务", "Show more tasks")}
          </button>
        )}
        {!shown.length && (
          <p className="search-note">
            {t("没有匹配的任务", "No matching tasks")}
          </p>
        )}
        {!!taskId && !!query && !attentionOnly && (
          <>
            <h4 className="search-heading">
              {t("当前任务的文件", "Files in the current task")}
            </h4>
            {files.loading && !files.value && (
              <p className="search-note" role="status">{t("正在搜索文件…", "Searching files…")}</p>
            )}
            {files.value?.entries.map((entry) => {
              const fileIdx = entry.kind === "dir"
                ? -1
                : visibleTasks.length + visibleFiles.findIndex((f) => f.path === entry.path);
              const isActive = fileIdx >= 0 && clamped === fileIdx;
              return (
                <button
                  key={entry.path}
                  className={"search-hit" + (isActive ? " active" : "")}
                  data-search-active={isActive || undefined}
                  disabled={entry.kind === "dir"}
                  onMouseEnter={() => { if (fileIdx >= 0) setActiveIndex(fileIdx); }}
                  onClick={() => {
                    close();
                    openFile(entry.path);
                  }}
                >
                  {entry.kind === "dir" ? (
                    <Folder size={15} />
                  ) : (
                    <File size={15} />
                  )}
                  <span>
                    <strong>{entry.name}</strong>
                    <small>{entry.path}</small>
                  </span>
                </button>
              );
            })}
            {files.value && !files.value.entries.length && (
              <p className="search-note">
                {t("没有匹配文件", "No matching files")}
              </p>
            )}
            {files.value?.truncated && (
              <small>
                {t(
                  "结果已截取，可继续缩小搜索范围。",
                  "Results are limited. Refine your search.",
                )}
              </small>
            )}
            <ErrorLine>{files.error}</ErrorLine>
          </>
        )}
      </div>
    </Modal>
  );
}
