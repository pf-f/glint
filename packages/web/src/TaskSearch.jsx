import React, { useEffect, useState } from "react";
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
    [limit, setLimit] = useState(80);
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
  const shown = tasks.filter((row) =>
    (row.title + " " + row.hostId + " " + row.cwd + (row.isScratch ? " " + t("无项目聊天", "Chats without a project") : ""))
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );
  return (
    <Modal
      title={
        attentionOnly
          ? t("需要你处理", "Needs attention")
          : t("搜索任务与文件", "Search tasks and files")
      }
      close={close}
    >
      <div className="modal-body">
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
          />
        </div>
        <h4 className="search-heading">{t("任务", "Tasks")}</h4>
        {shown.slice(0, limit).map((row) => (
          <button
            className="search-hit"
            key={row.hostId + row.id}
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
            {files.value?.entries.map((entry) => (
              <button
                key={entry.path}
                className="search-hit"
                disabled={entry.kind === "dir"}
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
            ))}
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
