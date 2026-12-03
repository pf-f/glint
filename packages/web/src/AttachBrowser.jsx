import React, { useState } from "react";
import { ArrowLeft, File, Folder, X } from "lucide-react";
import { ErrorLine, IconButton, useResource, useT } from "./shared";
export default function AttachBrowser({ host, taskId, cwd, onSelect, close }) {
  const t = useT(),
    [path, setPath] = useState(cwd),
    dir = useResource(host, "fs.listDir", {
      taskId: taskId || undefined,
      dirPath: path,
    });
  return (
    <div className="attach-browser">
      <div className="pane-bar">
        <strong>{t("从工作目录选择", "Choose from workspace")}</strong>
        <IconButton label={t("关闭", "Close")} icon={X} onClick={close} />
      </div>
      <div className="directory-list">
        {dir.value?.parentPath && path !== cwd && (
          <button onClick={() => setPath(dir.value.parentPath)}>
            <ArrowLeft size={14} />
            ..
          </button>
        )}
        {dir.value?.entries.map((e) => (
          <button
            key={e.path}
            onClick={() =>
              e.kind === "dir" ? setPath(e.path) : onSelect(e.path)
            }
          >
            {e.kind === "dir" ? <Folder size={14} /> : <File size={14} />}{" "}
            {e.name}
          </button>
        ))}
        <ErrorLine>{dir.error}</ErrorLine>
      </div>
    </div>
  );
}
