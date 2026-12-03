import React, { useState } from "react";
import { ArrowLeft, ChevronRight, Folder } from "lucide-react";
import { ErrorLine, useResource, useT } from "./shared";
export function DirectoryPicker({ host, start, choose, close }) {
  const t = useT(),
    [path, setPath] = useState(start || ""),
    [input, setInput] = useState(start || "");
  const dir = useResource(host, "fs.listDir", { dirPath: path || undefined });
  return (
    <>
      <div className="picker-path">
        <input
          aria-label={t("目录", "Directory")}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && setPath(input)}
        />
        <button onClick={() => setPath(input)}>{t("转到", "Go")}</button>
      </div>
      <div className="directory-list">
        {dir.value?.parentPath && (
          <button
            onClick={() => {
              setPath(dir.value.parentPath);
              setInput(dir.value.parentPath);
            }}
          >
            <ArrowLeft size={15} />
            ..
          </button>
        )}
        {dir.value?.entries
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
        <ErrorLine>{dir.error}</ErrorLine>
      </div>
      <footer className="modal-foot">
        <button onClick={close}>{t("取消", "Cancel")}</button>
        <button
          className="primary"
          disabled={!dir.value || dir.loading || !!dir.error || input !== path}
          onClick={() => choose(dir.value.currentPath)}
        >
          {t("使用此目录", "Use directory")}
        </button>
      </footer>
    </>
  );
}
