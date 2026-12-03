import { fileTabs, previewState } from "./viewState";
import { useWheelZoom, dragMedia } from "./MediaControls";
import CsvRows from "./CsvRows";
import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Columns2,
  Copy,
  ExternalLink,
  File,
  FileText,
  Folder,
  FolderOpen,
  GitCompareArrows,
  Image,
  LockKeyhole,
  Maximize2,
  Maximize,
  Minus,
  Plus,
  RotateCw,
  TerminalSquare,
  Unlock,
  X,
} from "lucide-react";
import {
  ErrorLine,
  IconButton,
  baseName,
  errText,
  niceSize,
  rpc,
  useResource,
  useT,
} from "./shared";
const Terminal = lazy(() => import("./Terminal")),
  PdfPreview = lazy(() => import("./PdfPreview")),
  Markdown = lazy(() => import("./Markdown"));
function Files({ host, task, preview, tick }) {
  const t = useT(),
    [path, setPath] = useState(task.cwd),
    [showHidden, setHidden] = useState(false),
    [counter, reload] = useState(0),
    [error, setError] = useState("");
  const dir = useResource(
    host,
    "fs.listDir",
    { taskId: task.id, dirPath: path, showHidden },
    tick + counter,
  );
  async function protect(entry) {
    try {
      const existing = await rpc(host, "fs.getProtectedPaths", {
        taskId: task.id,
        cwd: task.cwd,
      });
      const paths = existing.protectedPaths || [];
      const next = paths.includes(entry.path)
        ? paths.filter((p) => p !== entry.path)
        : [...paths, entry.path];
      await rpc(host, "fs.setProtectedPaths", {
        taskId: task.id,
        workspaceId: task.workspaceId || task.cwd,
        cwd: task.cwd,
        protectedPaths: next,
      });
      reload((x) => x + 1);
      setError("");
    } catch (e) {
      setError(errText(e));
    }
  }
  return (
    <>
      <div className="pane-bar">
        <strong>{baseName(path)}</strong>
        <div className="right">
          <label className="small-check">
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(e) => setHidden(e.target.checked)}
            />
            {t("隐藏文件", "Hidden")}
          </label>
          <IconButton
            icon={RotateCw}
            label={t("刷新", "Refresh")}
            onClick={() => reload((x) => x + 1)}
          />
        </div>
      </div>
      {path !== task.cwd && (
        <button
          className="file-row"
          onClick={() => setPath(dir.value?.parentPath || task.cwd)}
        >
          <ArrowLeft size={14} />
          ..
        </button>
      )}
      {(dir.value?.entries || []).map((entry) => (
        <div className="file-line" key={entry.path}>
          <button
            className="file-row"
            title={entry.path}
            onClick={() =>
              entry.kind === "dir" ? setPath(entry.path) : preview(entry.path)
            }
          >
            {entry.kind === "dir" ? <Folder size={15} /> : <File size={15} />}
            <span>{entry.name}</span>
          </button>
          {host === "local" && window.glint?.revealFile && (
            <IconButton
              icon={ExternalLink}
              label={
                t("在文件管理器中定位 ", "Reveal in file manager ") + entry.name
              }
              onClick={() =>
                window.glint
                  .revealFile(host, task.id, entry.path)
                  .catch((e) => setError(errText(e)))
              }
            />
          )}
          {entry.kind === "dir" && !task.readOnly && (
            <IconButton
              icon={entry.isProtected ? LockKeyhole : Unlock}
              label={
                entry.isProtected
                  ? t("解除保护", "Remove protection")
                  : t("保护目录", "Protect directory")
              }
              onClick={() => protect(entry)}
            />
          )}
        </div>
      ))}
      {dir.value && !dir.value.entries.length && (
        <p className="pane-empty">{t("此目录为空", "This folder is empty")}</p>
      )}
      <ErrorLine>{dir.error || error}</ErrorLine>
    </>
  );
}
function Preview({ host, task, path, refreshTick }) {
  const saved = React.useMemo(
    () => previewState(host, task.id, path),
    [host, task.id, path],
  );
  const initial = React.useMemo(() => saved.read(), [saved]);
  const t = useT(),
    [offsets, setOffsets] = useState(initial.offsets || [0]),
    [page, setPage] = useState(initial.page || 0),
    [sort, setSort] = useState(initial.sort ?? null),
    [desc, setDesc] = useState(initial.desc || false),
    [zoom, setZoom] = useState(initial.zoom || 100),
    [externalError, setExternalError] = useState(""),
    [rev, setRev] = useState(0),
    view = useRef(null);
  const file = useResource(
    host,
    "fs.readFilePreview",
    {
      taskId: task.id,
      relOrAbsPath: path,
      csvOffset: offsets[page] || 0,
      csvLimit: 200,
      sortColumn: sort ?? undefined,
      sortDescending: desc,
    },
    refreshTick + rev,
    !!path,
  );
  const retained = useRef(null);
  if (file.value) retained.current = file.value;
  const data = file.value || retained.current;
  useEffect(() => {
    saved.write({ page, offsets, sort, desc, zoom });
  }, [saved, page, offsets, sort, desc, zoom]);
  const count = useResource(
    host,
    "fs.readFilePreview",
    {
      taskId: task.id,
      relOrAbsPath: path,
      csvOffset: 0,
      csvLimit: 1,
      requireTotal: true,
    },
    data?.mtimeMs,
    data?.kind === "csv" && data.totalRows == null,
  );
  const totalRows =
    data?.totalRows ??
    (count.value?.mtimeMs === data?.mtimeMs && count.value?.size === data?.size
      ? count.value?.totalRows
      : null);
  useWheelZoom(view, data?.kind === "image", setZoom);
  useEffect(() => {
    if (!path || !["image", "pdf"].includes(data?.kind)) return;
    const timer = setInterval(() => {
      if (!document.hidden) setRev((x) => x + 1);
    }, 2500);
    return () => clearInterval(timer);
  }, [path, data?.kind]);
  if (!path)
    return (
      <div className="pane-empty">
        <FileText size={24} />
        <p>{t("从文件列表选择文件以预览。", "Choose a file to preview.")}</p>
      </div>
    );
  const media = data?.kind === "image" || data?.kind === "pdf";
  return (
    <>
      <div className="pane-bar">
        <strong title={path}>{baseName(path)}</strong>
        <div className="right">
          {media && window.glint?.openFile && (
            <IconButton
              icon={ExternalLink}
              label={
                host === "local"
                  ? t("在系统查看器打开", "Open with system viewer")
                  : t("下载并打开", "Download and open")
              }
              onClick={() =>
                window.glint
                  .openFile(host, task.id, path)
                  .catch((e) => setExternalError(errText(e)))
              }
            />
          )}
          <IconButton
            icon={Copy}
            label={t("复制路径", "Copy path")}
            onClick={() => navigator.clipboard.writeText(path)}
          />
          <IconButton
            icon={RotateCw}
            label={t("刷新", "Refresh")}
            onClick={() => setRev((x) => x + 1)}
          />
        </div>
      </div>
      <ErrorLine>{file.error || count.error || externalError}</ErrorLine>
      {data && (
        <>
          <div className="file-info">
            {data.kind === "csv"
              ? (totalRows ?? "…") + " × " + data.columns.length + " · UTF-8"
              : niceSize(data.size || 0)}
            {data.truncated && " · " + t("已分片", "Partial preview")}
          </div>
          {data.kind === "csv" && (
            <>
              <CsvRows
                key={[page, sort, desc].join(":")}
                initialScroll={
                  saved.read().scroll?.[[page, sort, desc].join(":")] || 0
                }
                onScrollSave={(position) =>
                  saved.write({
                    scroll: {
                      ...saved.read().scroll,
                      [[page, sort, desc].join(":")]: position,
                    },
                  })
                }
                totalRows={totalRows}
                data={data}
                sort={sort}
                desc={desc}
                onSort={(i) => {
                  setSort(i);
                  setDesc(sort === i ? !desc : false);
                  setPage(0);
                  setOffsets([0]);
                }}
              />
              <div className="paginate">
                <IconButton
                  icon={ArrowLeft}
                  label={t("上一页", "Previous page")}
                  onClick={() => setPage((p) => p - 1)}
                  disabled={!page || file.loading}
                />
                <span>{page + 1}</span>
                <IconButton
                  icon={ArrowRight}
                  label={t("下一页", "Next page")}
                  onClick={() => {
                    setOffsets([
                      ...offsets.slice(0, page + 1),
                      (offsets[page] || 0) + data.rows.length,
                    ]);
                    setPage((p) => p + 1);
                  }}
                  disabled={!data.hasMore || !data.rows.length || file.loading}
                />
              </div>
            </>
          )}
          {data.kind === "text" && <pre className="file-text">{data.text}</pre>}
          {data.kind === "markdown" && (
            <div className="doc-preview">
              <Suspense fallback={<pre>{data.text}</pre>}>
                <Markdown text={data.text || ""} />
              </Suspense>
            </div>
          )}
          {media && (
            <>
              <div className="zoom-bar">
                <IconButton
                  icon={Minus}
                  label={t("缩小", "Zoom out")}
                  onClick={() => setZoom((v) => Math.max(50, v - 25))}
                />
                {zoom}%
                <IconButton
                  icon={Plus}
                  label={t("放大", "Zoom in")}
                  onClick={() => setZoom((v) => Math.min(400, v + 25))}
                />
              </div>
              {data.kind === "pdf" ? (
                <Suspense fallback={<p>…</p>}>
                  <PdfPreview
                    host={host}
                    taskId={task.id}
                    file={data}
                    zoom={zoom}
                    setZoom={setZoom}
                  />
                </Suspense>
              ) : (
                <div
                  className="media-view"
                  ref={view}
                  onPointerDown={dragMedia}
                >
                  <img
                    draggable="false"
                    alt={baseName(path)}
                    src={data.dataUrl}
                    style={{ width: zoom + "%" }}
                  />
                </div>
              )}
            </>
          )}
          {data.kind === "metadata" && (
            <div className="pane-empty">
              <File size={24} />
              <h4>{baseName(path)}</h4>
              <code>{path}</code>
              <p>
                {niceSize(data.size)} ·{" "}
                {new Date(data.mtimeMs).toLocaleString()}
              </p>
            </div>
          )}
        </>
      )}
    </>
  );
}
function Outputs({ host, task, artifacts, preview }) {
  const t = useT(),
    [revision, setRevision] = useState(0);
  const result = useResource(
    host,
    "fs.changedFiles",
    { taskId: task.id },
    revision,
  );
  const files = new Map(artifacts.map((path) => [path, { path }]));
  for (const file of result.value?.files || []) files.set(file.path, file);
  return (
    <>
      <div className="pane-bar">
        <strong>{t("本任务的产物", "Task outputs")}</strong>
        <IconButton
          icon={RotateCw}
          label={t("刷新产物", "Refresh outputs")}
          onClick={() => setRevision((v) => v + 1)}
        />
      </div>
      {[...files.values()].map((file) => (
        <button
          className="output-row"
          key={file.path}
          title={file.path}
          disabled={file.status === "D"}
          onClick={() => preview(file.path)}
        >
          <FileText size={16} />
          <span>
            <strong>{baseName(file.path)}</strong>
            <small>{file.path}</small>
          </span>
          {file.status && (
            <small>
              {{
                A: t("新增", "New"),
                M: t("已修改", "Modified"),
                D: t("已删除", "Deleted"),
              }[file.status] || file.status}
            </small>
          )}
        </button>
      ))}
      {!result.loading && !files.size && (
        <div className="pane-empty">
          <FileText size={25} />
          <p>
            {t(
              "暂无已记录的产物。可从文件页浏览当前项目。",
              "No outputs recorded yet. Browse the project from Files.",
            )}
          </p>
        </div>
      )}
      <ErrorLine>{result.error}</ErrorLine>
    </>
  );
}
function Diff({ host, task, tick }) {
  const t = useT(),
    [split, setSplit] = useState(false),
    d = useResource(host, "fs.gitDiff", { taskId: task.id }, tick);
  return (
    <>
      <div className="pane-bar">
        <strong>{d.value?.branch || t("文件变更", "Changes")}</strong>
        <IconButton
          icon={Columns2}
          label={t("切换并排对比", "Toggle split view")}
          active={split}
          onClick={() => setSplit(!split)}
        />
      </div>
      <ErrorLine>{d.error}</ErrorLine>
      {(d.value?.files || []).map((f) => (
        <details className="diff-file" key={f.path} open>
          <summary>
            {f.status} · {f.path}
            <span>
              +{f.additions} −{f.deletions}
            </span>
          </summary>
          {split ? (
            <div className="split-diff">
              {["-", "+"].map((prefix) => (
                <pre key={prefix}>
                  {(f.patch || "")
                    .split("\n")
                    .filter(
                      (line) => !line.startsWith(prefix === "-" ? "+" : "-"),
                    )
                    .map((line, i) => (
                      <div
                        key={i}
                        className={
                          line[0] === prefix
                            ? prefix === "-"
                              ? "del"
                              : "add"
                            : ""
                        }
                      >
                        {line || " "}
                      </div>
                    ))}
                </pre>
              ))}
            </div>
          ) : (
            <pre>
              {(f.patch || "").split("\n").map((line, i) => (
                <div
                  key={i}
                  className={
                    line[0] === "+" ? "add" : line[0] === "-" ? "del" : ""
                  }
                >
                  {line || " "}
                </div>
              ))}
            </pre>
          )}
        </details>
      ))}
      {d.value && !d.value.files?.length && (
        <p className="pane-empty">
          {t("没有已记录的文件改动", "No recorded file changes")}
        </p>
      )}
    </>
  );
}
export default function Inspector({
  host,
  task,
  tab,
  setTab,
  path,
  setPath,
  close,
  tick,
  wide,
  toggleWide,
  preferredPanels,
  artifacts = [],
}) {
  const t = useT(),
    [openFiles, setOpenFiles] = useState(() => fileTabs(host, task?.id).read()),
    [full, setFull] = useState(false);
  useEffect(() => {
    if (task?.id) fileTabs(host, task.id).write(openFiles);
  }, [host, task?.id, openFiles]);
  useEffect(() => {
    if (!full) return;
    const escape = (e) => {
      if (e.key === "Escape") setFull(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [full]);
  useEffect(() => {
    if (path)
      setOpenFiles((old) => (old.includes(path) ? old : [...old, path]));
  }, [path]);
  const tabs = [
    ["outputs", FileText, t("产物", "Outputs")],
    ["files", Folder, t("文件", "Files")],
    ["preview", Image, t("预览", "Preview")],
    ["diff", GitCompareArrows, t("改动", "Diff")],
    ["terminal", TerminalSquare, t("终端", "Terminal")],
  ];
  const order = preferredPanels || [];
  const priority = (id) =>
    order.includes(id) ? order.indexOf(id) : order.length;
  tabs.sort((a, b) => priority(a[0]) - priority(b[0]));
  return (
    <aside
      className={"inspector " + (full ? "fullscreen" : wide ? "expanded" : "")}
    >
      <div className="inspector-heading">
        <strong>{t("工作区", "Workspace")}</strong>
        <div className="right">
          <IconButton
            icon={Maximize}
            active={full}
            label={
              full
                ? t("退出全屏面板", "Exit full panel")
                : t("全屏面板", "Full panel")
            }
            onClick={() => setFull(!full)}
          />
          <IconButton
            icon={Maximize2}
            label={t("调宽面板", "Expand panel")}
            onClick={toggleWide}
          />
          <IconButton
            icon={X}
            label={t("关闭工作区", "Close workspace")}
            onClick={close}
          />
        </div>
      </div>
      <nav className="inspect-tabs">
        {tabs.map(([id, Icon, title]) => (
          <button
            key={id}
            disabled={id === "terminal" && task?.readOnly}
            onClick={() => setTab(id)}
            className={id === tab ? "selected" : ""}
          >
            <Icon size={14} />
            {title}
          </button>
        ))}
      </nav>
      {!task ? (
        <div className="pane-empty">
          <FolderOpen size={26} />
          <p>
            {t(
              "创建任务后，在这里查看文件与运行结果。",
              "Create a task to browse files and results here.",
            )}
          </p>
        </div>
      ) : (
        <div className="pane-content">
          {tab === "outputs" && (
            <Outputs
              host={host}
              task={task}
              artifacts={artifacts}
              preview={(path) => {
                setPath(path);
                setTab("preview");
              }}
            />
          )}
          {tab === "files" && (
            <Files
              key={task.id}
              host={host}
              task={task}
              tick={tick}
              preview={(p) => {
                setPath(p);
                setTab("preview");
              }}
            />
          )}
          {tab === "preview" && (
            <>
              {openFiles.length > 0 && (
                <div className="file-tabs">
                  {openFiles.map((p) => (
                    <span key={p} className="file-tab">
                      <button
                        className={p === path ? "active" : ""}
                        onClick={() => setPath(p)}
                        title={p}
                      >
                        {baseName(p)}
                      </button>
                      <button
                        aria-label={t("关闭文件 ", "Close file ") + baseName(p)}
                        onClick={() => {
                          const next = openFiles.filter((v) => v !== p);
                          setOpenFiles(next);
                          if (path === p) setPath(next.at(-1) || "");
                        }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <Preview
                key={path}
                path={path}
                host={host}
                task={task}
                refreshTick={tick}
              />
            </>
          )}
          {tab === "diff" && <Diff host={host} task={task} tick={tick} />}
          {tab === "terminal" && !task.readOnly && (
            <Suspense fallback={<p>…</p>}>
              <Terminal
                key={task.id + ":" + task.cwd}
                host={host}
                taskId={task.id}
                envKey={task.envKey}
                segmentId={task.activeSegmentId}
              />
            </Suspense>
          )}
        </div>
      )}
    </aside>
  );
}
