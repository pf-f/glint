import { fileTabs, previewState } from "./viewState";
import { useWheelZoom, dragMedia } from "./MediaControls";
import CsvRows from "./CsvRows";
import "./styles/inspector.css";
import React, { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Columns2,
  Copy,
  ExternalLink,
  File,
  FileText,
  FoldHorizontal,
  Folder,
  FolderOpen,
  GitCompareArrows,
  LockKeyhole,
  Maximize2,
  Minus,
  Plus,
  RotateCw,
  UnfoldHorizontal,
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
const PdfPreview = lazy(() => import("./PdfPreview")),
  Markdown = lazy(() => import("./Markdown"));
function normalizePathKey(cwd, target) {
  if (!target) return "";
  const clean = target.replaceAll("\\", "/");
  if (/^([a-zA-Z]:\/|\/)/.test(clean)) return clean;
  const base = (cwd || "").replaceAll("\\", "/").replace(/\/+$/, "");
  return base ? base + "/" + clean.replace(/^\.\//, "") : clean;
}
function Files({ host, task, preview, tick, activePath }) {
  const t = useT(),
    [path, setPath] = useState(task.cwd),
    [showHidden, setHidden] = useState(false),
    [counter, reload] = useState(0),
    [protecting, setProtecting] = useState(""),
    [error, setError] = useState("");
  const activeKey = normalizePathKey(task.cwd, activePath);
  const dir = useResource(
    host,
    "fs.listDir",
    { taskId: task.id, dirPath: path, showHidden },
    tick + counter,
  );
  async function protect(entry) {
    if (protecting) return;
    setProtecting(entry.path);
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
    } finally {
      setProtecting("");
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
      {(dir.value?.entries || []).map((entry) => {
        const entryActive = Boolean(activeKey && entry.path.replaceAll("\\", "/") === activeKey);
        return (
        <div className="file-line" data-active={entryActive || undefined} key={entry.path}>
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
              disabled={protecting === entry.path}
              label={
                entry.isProtected
                  ? t("解除保护", "Remove protection")
                  : t("保护目录", "Protect directory")
              }
              onClick={() => protect(entry)}
            />
          )}
        </div>
        );
      })}
      {dir.loading && !dir.value && (
        <p className="pane-empty" role="status">{t("正在读取目录…", "Loading folder…")}</p>
      )}
      {dir.value && !dir.value.entries.length && (
        <p className="pane-empty">{t("此目录为空", "This folder is empty")}</p>
      )}
      <ErrorLine>{dir.error || error}</ErrorLine>
    </>
  );
}
function Preview({ host, task, path, refreshTick, onFile, hasTabs = false }) {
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
    [copied, setCopied] = useState(false),
    [externalError, setExternalError] = useState(""),
    [rev, setRev] = useState(0),
    view = useRef(null),
    copyTimer = useRef(null);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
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
  const fileMeta = data
    ? (data.kind === "csv"
        ? (totalRows ?? "…") + " × " + data.columns.length + " · UTF-8"
        : niceSize(data.size || 0)) +
      (data.truncated ? " · " + t("已分片", "Partial preview") : "")
    : "";
  return (
    <>
      <div className="pane-bar preview-bar">
        {hasTabs && fileMeta ? (
          <span className="file-info" title={path}>{fileMeta}</span>
        ) : (
          <strong title={path}>{baseName(path)}</strong>
        )}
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
            icon={copied ? Check : Copy}
            label={copied ? t("已复制路径", "Path copied") : t("复制路径", "Copy path")}
            onClick={() => {
              navigator.clipboard?.writeText(path).then(() => {
                setCopied(true);
                clearTimeout(copyTimer.current);
                copyTimer.current = setTimeout(() => setCopied(false), 1500);
              }).catch(() => {});
            }}
          />
          <IconButton
            icon={RotateCw}
            label={t("刷新", "Refresh")}
            onClick={() => setRev((x) => x + 1)}
          />
        </div>
      </div>
      <ErrorLine>{file.error || count.error || externalError}</ErrorLine>
      {file.loading && !data && (
        <div className="pane-empty" role="status">
          <p>{t("正在读取文件…", "Loading file…")}</p>
        </div>
      )}
      {data && (
        <>
          {!hasTabs && <div className="file-info">{fileMeta}</div>}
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
              {(page > 0 || data.hasMore) && (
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
              )}
            </>
          )}
          {data.kind === "text" && <pre className="file-text">{data.text}</pre>}
          {data.kind === "markdown" && (
            <div className="doc-preview">
              <Suspense fallback={<pre>{data.text}</pre>}>
                <Markdown text={data.text || ""} cwd={task.cwd} onFile={onFile} />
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
function Outputs({ host, task, artifacts, preview, tick }) {
  const t = useT(),
    [revision, setRevision] = useState(0);
  const result = useResource(
    host,
    "fs.changedFiles",
    { taskId: task.id },
    tick + revision,
  );
  const files = new Map(artifacts.map((path) => [path, { path }]));
  for (const file of result.value?.files || []) files.set(file.path, file);
  const empty = !result.loading && !files.size;
  return (
    <>
      <div className={"pane-bar" + (empty ? " pane-bar-muted" : "")}>
        <strong>{t("本任务的产物", "Task outputs")}</strong>
        {empty && <span className="pane-bar-note">· {t("暂无", "None yet")}</span>}
        <div className="right">
          <IconButton
            icon={RotateCw}
            label={t("刷新产物", "Refresh outputs")}
            onClick={() => setRevision((v) => v + 1)}
          />
        </div>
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
      <ErrorLine>{result.error}</ErrorLine>
    </>
  );
}
function patchLines(patch) {
  const lines = (patch || "").split("\n");
  if (!lines.some((line) => line.startsWith("@@"))) return lines;
  return lines.filter(
    (line) =>
      !line.startsWith("diff --git ") &&
      !line.startsWith("index ") &&
      !line.startsWith("--- ") &&
      !line.startsWith("+++ "),
  );
}
function diffLineClass(line) {
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("+++") ||
    line.startsWith("---")
  )
    return "diff-meta";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line[0] === "+") return "add";
  if (line[0] === "-") return "del";
  return "";
}
function DiffLine({ line }) {
  const cls = diffLineClass(line);
  if (
    !cls.startsWith("diff-") &&
    (line[0] === "+" || line[0] === "-" || line[0] === " ")
  ) {
    return (
      <div className={"diff-line " + cls}>
        <span className="diff-sign">{line[0]}</span>
        <span className="diff-code">{line.slice(1) || " "}</span>
      </div>
    );
  }
  return <div className={"diff-line diff-line-plain " + cls}>{line || " "}</div>;
}
function Diff({ host, task, tick, preview }) {
  const t = useT(),
    [split, setSplit] = useState(false),
    [rev, setRev] = useState(0),
    d = useResource(host, "fs.gitDiff", { taskId: task.id }, tick + rev);
  return (
    <>
      <div className="pane-bar">
        <strong>{d.value?.branch || t("文件变更", "Changes")}</strong>
        <div className="right">
          <IconButton
            icon={Columns2}
            label={t("切换并排对比", "Toggle split view")}
            active={split}
            onClick={() => setSplit(!split)}
          />
          <IconButton
            icon={RotateCw}
            label={t("刷新变更", "Refresh changes")}
            onClick={() => setRev((v) => v + 1)}
          />
        </div>
      </div>
      <ErrorLine>{d.error}</ErrorLine>
      {d.loading && !d.value && (
        <p className="pane-empty" role="status">{t("正在检查变更…", "Checking changes…")}</p>
      )}
      {(d.value?.files || []).map((f) => (
        <details className="diff-file" key={f.path} open>
          <summary>
            <ChevronRight size={14} className="diff-chevron" aria-hidden="true" />
            <span className="diff-head">
              <span className={"diff-badge diff-status-" + (f.status?.[0] || "M")}>{f.status}</span>
              <span className="diff-path">{f.path}</span>
              <span className="diff-stats">
                <b className="stat-add">+{f.additions}</b>{" "}
                <b className="stat-del">−{f.deletions}</b>
              </span>
              {preview && f.status !== "D" && (
                <button
                  type="button"
                  className="link diff-open"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    preview(f.path);
                  }}
                >
                  {t("查看", "View")}
                </button>
              )}
            </span>
          </summary>
          {split ? (
            <div className="split-diff">
              {["-", "+"].map((prefix) => (
                <div className="diff-pre-wrap" key={prefix}>
                  <pre>
                    {patchLines(f.patch)
                      .filter(
                        (line) =>
                          line.startsWith("@@") ||
                          line.startsWith("+++") ||
                          line.startsWith("---") ||
                          !line.startsWith(prefix === "-" ? "+" : "-"),
                      )
                      .map((line, i) => (
                        <DiffLine key={i} line={line} />
                      ))}
                  </pre>
                </div>
              ))}
            </div>
          ) : (
            <div className="diff-pre-wrap">
              <pre>
                {patchLines(f.patch).map((line, i) => (
                  <DiffLine key={i} line={line} />
                ))}
              </pre>
            </div>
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
const Inspector = memo(function Inspector({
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
  width,
  onResize,
  artifacts = [],
}) {
  const t = useT(),
    [openFiles, setOpenFiles] = useState(() => fileTabs(host, task?.id).read()),
    [full, setFull] = useState(false),
    asideRef = useRef(null);
  const loadedFor = useRef(host + ":" + (task?.id || ""));
  useEffect(() => {
    const key = host + ":" + (task?.id || "");
    if (loadedFor.current !== key) {
      loadedFor.current = key;
      setOpenFiles(fileTabs(host, task?.id).read());
    }
  }, [host, task?.id]);
  useEffect(() => {
    const key = host + ":" + (task?.id || "");
    if (task?.id && loadedFor.current === key) fileTabs(host, task.id).write(openFiles);
  }, [host, task?.id, openFiles]);
  useEffect(() => {
    if (!full) return;
    const escape = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229)
        setFull(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [full]);
  useEffect(() => {
    if (path)
      setOpenFiles((old) => (old.includes(path) ? old : [...old, path]));
  }, [path]);
  const panel = tab === "diff" || tab === "outputs" ? "diff" : "files";
  const tabs = [
    ["files", Folder, t("文件", "Files")],
    ["diff", GitCompareArrows, t("改动", "Changes")],
  ];
  function openPreview(p) {
    setPath(p);
    setTab("files");
  }
  function startResize(event) {
    if (!onResize || full) return;
    const target = event.currentTarget;
    const startX = event.clientX;
    const startW = asideRef.current?.getBoundingClientRect().width || width || 340;
    let latest = startW;
    target.setPointerCapture(event.pointerId);
    const move = (e) => {
      latest = Math.round(Math.max(260, Math.min(window.innerWidth * 0.62, startW + startX - e.clientX)));
      if (asideRef.current) asideRef.current.style.width = latest + "px";
    };
    const end = () => {
      target.onpointermove = null;
      target.onpointerup = null;
      target.onpointercancel = null;
      target.onlostpointercapture = null;
      if (asideRef.current) asideRef.current.style.width = "";
      onResize(latest);
    };
    target.onpointermove = move;
    target.onpointerup = end;
    target.onpointercancel = end;
    target.onlostpointercapture = end;
  }
  const style = !full && !wide && width ? { width: width + "px" } : undefined;
  return (
    <aside
      ref={asideRef}
      style={style}
      className={"inspector " + (full ? "fullscreen" : wide ? "expanded" : "")}
    >
      {!full && onResize && (
        <div
          className="inspector-grip"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("调整工作区宽度", "Resize workspace panel")}
          onPointerDown={startResize}
        />
      )}
      <div className="inspector-heading">
        <strong>{t("工作区", "Workspace")}</strong>
        <div className="right">
          <IconButton
            icon={Maximize2}
            active={full}
            label={
              full
                ? t("退出全屏面板", "Exit full panel")
                : t("全屏面板", "Full panel")
            }
            onClick={() => setFull(!full)}
          />
          <IconButton
            icon={wide ? FoldHorizontal : UnfoldHorizontal}
            active={!full && wide}
            label={t("调宽面板", "Expand panel")}
            onClick={() => {
              if (full) setFull(false);
              else toggleWide();
            }}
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
            onClick={() => setTab(id)}
            className={id === panel ? "selected" : ""}
            aria-pressed={id === panel}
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
        <div className={"pane-content" + (panel === "files" && path ? " inspector-files" : "")}>
          {panel === "diff" ? (
            <>
              <Outputs host={host} task={task} artifacts={artifacts} preview={openPreview} tick={tick} />
              <Diff host={host} task={task} tick={tick} preview={openPreview} />
            </>
          ) : (
            <>
              <div className="inspector-tree">
                <Files key={task.id} host={host} task={task} tick={tick} activePath={path} preview={openPreview} />
              </div>
              {!!path && <div className="inspector-preview">
                {openFiles.length > 0 && (
                  <div className="file-tabs">
                    {openFiles.map((p) => (
                      <span key={p} className="file-tab" data-active={p === path}>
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
                  key={host + ":" + task.id + ":" + path}
                  path={path}
                  host={host}
                  task={task}
                  refreshTick={tick}
                  onFile={openPreview}
                  hasTabs={openFiles.length > 0}
                />
              </div>}
            </>
          )}
        </div>
      )}
    </aside>
  );
});

export default Inspector;
