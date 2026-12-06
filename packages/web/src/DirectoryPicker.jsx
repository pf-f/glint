import React, { useState } from "react";
import { ArrowLeft, ChevronRight, Folder } from "lucide-react";
import { ErrorLine, useResource, useT } from "./shared";

function directoryError(message, t) {
  if (/^ENOENT\b/.test(message))
    return t("找不到此目录。请检查路径或重试。", "Folder not found. Check the path or retry.");
  if (/^ENOTDIR\b/.test(message))
    return t("路径中包含文件。请选择目录。", "The path contains a file. Choose a folder.");
  if (/^(EACCES|EPERM)\b/.test(message))
    return t("无法读取此目录。请检查访问权限或选择其他目录。", "Cannot read this folder. Check access or choose another folder.");
  return message;
}

export function DirectoryPicker({ host, start, choose, close }) {
  const t = useT(),
    [path, setPath] = useState(start || ""),
    [input, setInput] = useState(start || ""),
    [refresh, setRefresh] = useState(0);
  const dir = useResource(host, "fs.listDir", { dirPath: path || undefined }, refresh);
  const edited = input !== path;
  const current = !dir.loading && !dir.error && dir.value?.currentPath;
  function go() {
    if (edited) setPath(input);
    else if (!dir.loading) setRefresh((n) => n + 1);
  }
  return (
    <>
      <div className="picker-path">
        <input
          aria-label={t("目录", "Directory")}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              e.stopPropagation();
              return;
            }
            if (e.key === "Enter") go();
          }}
        />
        <button disabled={!edited && dir.loading} onClick={go}>
          {!edited && dir.error ? t("重试", "Retry") : t("转到", "Go")}
        </button>
      </div>
      <div className="directory-target" role="status">
        {edited ? t("按回车或点“转到”检查路径。", "Press Enter or click Go to check the path.")
          : dir.loading ? t("正在读取目录…", "Reading folder…")
          : current && (
            <>
              {path ? t("工作目录", "Working folder") : t("用户主目录", "Home folder")}{" "}
              <code dir="ltr">{current}</code>
            </>
          )}
      </div>
      <div className="directory-list">
        {!edited && current && dir.value.parentPath && (
          <button
            onClick={() => {
              setPath(dir.value.parentPath);
              setInput(dir.value.parentPath);
            }}
          >
            <ArrowLeft size={15} />
            <span>{t("上一级", "Parent folder")}</span>
          </button>
        )}
        {!edited && current && dir.value.entries
          .filter((x) => x.kind === "dir")
          .map((x) => (
            <button
              key={x.path}
              onClick={() => {
                setPath(x.path);
                setInput(x.path);
              }}
            >
              <Folder size={16} />
              {x.name}
              <ChevronRight size={14} />
            </button>
          ))}
        {!edited && <ErrorLine>{directoryError(dir.error, t)}</ErrorLine>}
      </div>
      <footer className="modal-foot">
        <button onClick={close}>{t("取消", "Cancel")}</button>
        <button
          className="primary"
          disabled={!current || edited}
          onClick={() => choose(current)}
        >
          {t("使用此目录", "Use directory")}
        </button>
      </footer>
    </>
  );
}
