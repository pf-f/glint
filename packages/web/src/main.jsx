import { clearStream, receiveDelta, syncStream } from "./liveText";
import { useFileDrop } from "./useFileDrop";
import { useReadingPosition } from "./readingPosition";
import { TaskReceipts } from "./TaskReceipts";
import ComposerInput from "./ComposerInput";
import NativeHandoff from "./NativeHandoff";
import { CodexGroupingRetry } from "./CodexGrouping";
import { ResearchStart, ResearchMode } from "./ResearchEntry";
import { useTurnControls, ComposeControls, ComposeModelPicker, PresetPicker } from "./ComposeControls";
import { Sidebar, TerminalArea, WorkspaceBar, SurfaceBoundary, taskState } from "./WorkspaceShell";
import { RelayFiles, useRetainUploads } from "./RelayFiles";
import { attachmentLabel, selectLocalFiles, uploadAttachments } from "./attachmentUpload.js";
import { parseAttachmentReference } from "../../protocol/src/attachment-upload";
import { modelTarget, isCurrentTarget, lastModelSegment } from "./nextTurnModel";
import { TaskSessionNote, useTaskSessionCheck } from "./TaskSessionCheck";
import { GitBranch, History } from "lucide-react";
import { ArchiveManager, ReferenceTask } from "./WorkspaceActions";
import { useInbox, useDetail } from "./workbenchData";
import {
  draftKey,
  inspectorView,
  moveUnboundDraft,
  readDraft,
  rememberLocation,
  restored,
  saveView,
  writeDraft,
} from "./viewState";
import { bindTheme } from "./styles/theme";
import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDown,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  File,
  FileText,
  FlaskConical,
  Folder,
  FolderOpen,
  Layers3,
  MessageSquare,
  Monitor,
  PanelLeft,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Shield,
  Sparkles,
  Square,
  Table2,
  TerminalSquare,
  Upload,
  X,
} from "lucide-react";
import {
  Locale,
  ErrorLine,
  Field,
  GlintMark,
  IconButton,
  isMac,
  modifierKey,
  shortcutLabel,
  Modal,
  Select,
  baseName,
  errText,
  providerName,
  profileName,
  rpc,
  safeRead,
  safeStore,
  statusName,
  useResource,
  useT,
  defaults,
} from "./shared";
import { DirectoryPicker } from "./DirectoryPicker";
import "./style.css";
import "./styles/workspace.css";
import TaskSearch from "./TaskSearch";
import AttachBrowser from "./AttachBrowser";
const HostOverview = lazy(() => import("./HostOverview")),
  ParallelWork = lazy(() => import("./ParallelWork")),
  Inspector = lazy(() => import("./Inspector")),
  Settings = lazy(() => import("./Settings")),
  Handoff = lazy(() => import("./Handoff")),
  Timeline = lazy(() => import("./Timeline"));

document.documentElement.dataset.platform = isMac ? "mac" : "other";
const enterKey = isMac ? "↵" : "Enter";
const profileIcons = {
  general: FileText,
  "software-dev": Code2,
  "data-analysis": Table2,
};
function actionable(state) {
  return [
    "working",
    "running",
    "starting",
    "paused_approval",
    "waiting_approval",
    "waiting_input",
    "needs_approval",
    "needs_input",
    "stopping",
    "status_uncertain",
    "delivery_uncertain",
    "uncertain",
  ].includes(state);
}
// Older window snapshots saved the translated draft title.
function forkTab(item) {
  return item?.draftKind === "fork" || ["分叉会话", "Forked chat"].includes(item?.label);
}

function Shell({ prefs, changePrefs, saveError, clearSaveError }) {
  const t = useT();
  const [revisions, setRevisions] = useState({}),
    [detailTick, setDetailTick] = useState(0),
    [dataTick, setDataTick] = useState(0),
    [host, setHost] = useState(restored.host ?? "local"),
    [selected, setSelected] = useState(restored.selected ?? null),
    [settings, setSettings] = useState(null),
    [sidebar, setSidebar] = useState(restored.sidebar ?? true),
    [sidebarWidth, setSidebarWidth] = useState(() =>
      safeRead("glint.sidebarWidth", 270),
    ),
    [inspector, setInspector] = useState(restored.inspector ?? false),
    [inspectorWidth, setInspectorWidth] = useState(() =>
      safeRead("glint.inspectorWidth", 0),
    ),
    [wide, setWide] = useState(restored.wide ?? false),
    [tab, setTab] = useState(restored.tab ?? "files"),
    [file, setFile] = useState(restored.file ?? ""),
    [search, setSearch] = useState(false),
    [attentionOnly, setAttentionOnly] = useState(false);
  const [cwd, setCwd] = useState(
      () =>
        restored.cwd ??
        safeRead("glint.recent." + (restored.host || "local"), ""),
    ),
    [provider, setProvider] = useState(restored.provider ?? ""),
    [profile, setProfile] = useState(restored.profile ?? "general"),
    [model, setModel] = useState(restored.model ?? ""),
    [env, setEnv] = useState(restored.env ?? ""),
    [effort, setEffort] = useState(restored.effort ?? ""),
    [perm, setPerm] = useState(restored.perm ?? "");
  const [reconcile, setReconcile] = useState(false),
    [overview, setOverview] = useState(false),
    [parallelView, setParallelView] = useState(null);
  const approvalJump = useRef(null);
  const [openTabs, setOpenTabs] = useState(() => restored.workspaceTabs || []);
  const [draftTabId, setDraftTabId] = useState(restored.draftTabId || "");
  const [draftProjectPath, setDraftProjectPath] = useState(restored.draftProjectPath || "");
  const [terminalActive, setTerminalActive] = useState("");
  const [terminalDrawer, setTerminalDrawer] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(() => safeRead("glint.terminalHeight", 240));
  const [rename, setRename] = useState(null);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [uploads, setUploads] = useState({});
  const [addingProject, setAddingProject] = useState(false);
  const editorKey = draftKey(host, selected, cwd, draftTabId);
  const intentKey = "glint.pendingIntent." + editorKey;
  const activeUploads = Object.values(uploads).filter(entry => entry.key === editorKey);
  const uploading = activeUploads.length > 0;
  const [draftRevision, setDraftRevision] = useState(0);
  const [hasText, setHasText] = useState(false);
  const migrated = useRef(false);
  if (!migrated.current) {
    migrated.current = true;
    if (
      !Object.keys(readDraft(editorKey)).length &&
      (restored.draft || restored.attachments?.length)
    ) {
      writeDraft(editorKey, {
        text: restored.draft || "",
        attachments: restored.attachments || [],
      });
    }
    saveView({ draft: null, attachments: null });
  }
  const draftRecord = React.useMemo(
    () => readDraft(editorKey),
    [editorKey, draftRevision],
  );
  const attachments = draftRecord.attachments || [];
  const missingUploads = useRetainUploads(host, attachments);
  function editDraft(field, value, key = editorKey) {
    const record = readDraft(key);
    record[field] =
      typeof value === "function"
        ? value(record[field] || (field === "text" ? "" : []))
        : value;
    writeDraft(key, record);
    setDraftRevision((i) => i + 1);
  }
  const setDraft = (value) => editDraft("text", value),
    setAttachments = (value) => editDraft("attachments", value);
  function restoreDraft(text, files) {
    // Keep the request bound to its original editor across a slow remote RPC.
    if (text) setDraft(previous => previous ? previous + "\n\n" + text : text);
    if (files?.length) setAttachments(previous => [...new Set([...previous, ...files.map(file => file.path)])]);
    if (activeRef.current.editorKey === editorKey) {
      setReceiptsOpen(false);
      textRef.current?.focus();
    }
  }
  const [modelRefresh, setModelRefresh] = useState(0),
    [archiveOpen, setArchiveOpen] = useState(false),
    [referenceOpen, setReferenceOpen] = useState(false),
    [checkingModels, setCheckingModels] = useState(false),
    [openProjects, setOpenProjects] = useState(() => new Set(["scratch", ...(restored.openProjects || [])])),
    [openSubtasks, setOpenSubtasks] = useState(() => new Set()),
    [modelBrowse, setModelBrowse] = useState(""),
    [picker, setPicker] = useState(false),
    [menu, setMenu] = useState(null),
    [menuQuery, setMenuQuery] = useState(""),
    [refDir, setRefDir] = useState(""),
    [errorsByKey, setErrorsByKey] = useState({}),
    [busy, setBusy] = useState(false),
    [handoff, setHandoff] = useState(false),
    [receipt, setReceipt] = useState(null),
    [toast, setToast] = useState(null),
    [projectLimit, setProjectLimit] = useState(12);
  const error = errorsByKey[editorKey] || "";
  const setError = useCallback((message, key = activeRef.current.editorKey) => {
    setErrorsByKey((old) => {
      if (!message) {
        if (!(key in old)) return old;
        const { [key]: _removed, ...rest } = old;
        return rest;
      }
      return old[key] === message ? old : { ...old, [key]: message };
    });
  }, []);
  useEffect(() => {
    saveView({
      host,
      selected,
      inspector,
      wide,
      tab,
      file,
      provider,
      profile,
      model,
      env,
      effort,
      perm,
      sidebar,
      cwd,
      draftTabId,
      draftProjectPath,
      workspaceTabs: openTabs,
      openProjects: [...openProjects],
    });
  }, [
    host,
    selected,
    inspector,
    wide,
    tab,
    file,
    provider,
    profile,
    model,
    env,
    effort,
    perm,
    sidebar,
    cwd,
    draftTabId,
    draftProjectPath,
    openTabs,
    openProjects,
  ]);
  const appRef = useRef(null),
    textRef = useRef(null),
    sending = useRef(false),
    stopping = useRef(false),
    forking = useRef(false),
    notifyTimer = useRef(null),
    positions = useRef(new Map()),
    activeRef = useRef({ host, id: selected, editorKey }),
    openTaskRef = useRef(null),
    selectTabRef = useRef(null),
    shortcutRef = useRef(null);
  const menuPanel = useRef(null);
  useLayoutEffect(() => {
    const panel = menuPanel.current;
    const composer = panel?.closest(".composer");
    const column = composer?.closest(".conversation");
    if (!column) return;
    const place = () => {
      const anchor = composer.getBoundingClientRect(), bounds = column.getBoundingClientRect();
      const above = anchor.top - Math.max(0, bounds.top) - 12;
      const below = Math.min(innerHeight, bounds.bottom) - anchor.bottom - 12;
      const opensBelow = below > above;
      panel.dataset.below = String(opensBelow);
      panel.style.setProperty("--menu-room", Math.max(0, opensBelow ? below : above) + "px");
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(column);
    observer.observe(composer);
    column.addEventListener("scroll", place, { passive: true });
    return () => { observer.disconnect(); column.removeEventListener("scroll", place); };
  }, [menu]);
  useEffect(() => {
    if (!menu || !menuPanel.current) return;
    const trigger = document.querySelector('[data-menu-trigger="' + menu + '"]');
    if (menu !== "model" && document.activeElement !== textRef.current)
      (menuPanel.current.querySelector("button:not(:disabled)") || menuPanel.current).focus({ preventScroll: true });
    const closeOutside = (event) => {
      const path = event.composedPath();
      if (path.includes(menuPanel.current) || (trigger && path.includes(trigger))) return;
      if ((menu === "files" || menu === "skills") && textRef.current && path.includes(textRef.current)) return;
      setMenu(null);
    };
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setMenu(null);
        (menu === "directories" ? trigger : textRef.current)?.focus({ preventScroll: true });
        return;
      }
      if (
        menu !== "model" &&
        (event.key === "ArrowDown" || event.key === "ArrowUp") &&
        menuPanel.current?.contains(document.activeElement)
      ) {
        const buttons = Array.from(menuPanel.current.querySelectorAll("button:not(:disabled)"));
        if (!buttons.length) return;
        event.preventDefault();
        const idx = buttons.indexOf(document.activeElement);
        const next = idx < 0
          ? 0
          : (idx + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus({ preventScroll: true });
        buttons[next].scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);
  const refreshInbox = useCallback(
    (id, ids) =>
      setRevisions((old) => ({
        ...old,
        [id]: { version: (old[id]?.version || 0) + 1, ids },
      })),
    [],
  );
  const reload = useCallback(() => {
    refreshInbox(
      activeRef.current.host,
      activeRef.current.id ? [activeRef.current.id] : undefined,
    );
    setDetailTick((v) => v + 1);
    setDataTick((v) => v + 1);
  }, [refreshInbox]);
  const notify = useCallback((item, durationMs = 3500) => {
    const next = typeof item === "string" ? { text: item } : item;
    setToast(next);
    clearTimeout(notifyTimer.current);
    notifyTimer.current = setTimeout(() => setToast(null), next?.onAction ? Math.max(durationMs, 6000) : durationMs);
  }, []);
  const hostResult = useResource("local", "host.list", {}, dataTick);
  const hosts = hostResult.value?.hosts || [
      { id: "local", label: t("这台电脑", "This computer"), status: "unknown" },
    ],
    hostRecord = hosts.find((h) => h.id === host);
  const {
      tasks,
      projects: hostProjects,
      errors: inboxErrors,
    } = useInbox(hosts, revisions),
    detailResult = useDetail(host, selected, detailTick, positions),
    detail = detailResult.value;
  const { scroll, follow: followScroll, onScroll, leave, beforePrepend, scrollToBottom,
    showJumpBottom, setTimeline } = useReadingPosition(host, selected, detail, positions);
  const task =
    detail?.task || tasks.find((x) => x.hostId === host && x.id === selected);
  const replay = tasks.length === 1 && tasks[0].hostId === host && tasks[0].isReplay ? tasks[0] : null;
  useEffect(() => {
    if (replay && !selected) openTask(replay);
  }, [replay, selected]);
  const scratchLabel = t("快速聊天", "Quick chats");
  const scratchPaths = useMemo(() => {
    const paths = new Set();
    for (const [hostId, workspaces] of Object.entries(hostProjects)) {
      for (const w of workspaces) if (w.isScratch) paths.add(JSON.stringify([hostId, w.cwd]));
    }
    for (const row of tasks) {
      if (row.isScratch) paths.add(JSON.stringify([row.hostId, row.projectCwd || row.cwd]));
    }
    return paths;
  }, [hostProjects, tasks]);
  const isScratchPath = (hostId, path) => scratchPaths.has(JSON.stringify([hostId, path]));
  const recentDirs = safeRead("glint.directories." + host, []).filter(path => !isScratchPath(host, path));
  const projectFolder = isScratchPath(host, cwd) ? "" : cwd;
  const projectPath = task ? (task.isScratch ? "" : task.projectCwd || task.cwd) : draftProjectPath || projectFolder;
  const workspaceKey = JSON.stringify([host, projectPath]);
  const activeTabId = terminalActive || (selected ? "task:" + selected : draftTabId || "draft:" + workspaceKey);
  const terminalContext = { host, taskId: task?.id, cwd: task?.cwd || projectFolder, envKey: task?.envKey, segmentId: task?.activeSegmentId };
  function rememberTab(item) {
    setOpenTabs((old) => {
      const current = old.find((entry) => entry.id === item.id && entry.workspaceKey === item.workspaceKey);
      if (JSON.stringify(current) === JSON.stringify(item)) return old;
      return current ? old.map((entry) => entry === current ? item : entry) : [...old, item];
    });
  }
  useEffect(() => {
    if (!task?.id) return;
    rememberTab({
      id: "task:" + task.id, workspaceKey, hostId: host, taskId: task.id, path: task.cwd,
      label: task.title, state: taskState(task),
    });
    setOpenProjects((old) => {
      const key = projectPath ? workspaceKey : "scratch";
      return old.has(key) ? old : new Set([...old, key]);
    });
  }, [host, task?.id, task?.cwd, task?.title, task?.status, task?.attentionState, workspaceKey, projectPath]);
  const restoredTarget = useRef(restored.selected ? restored : null);
  const previousLocation = restoredTarget.current;
  const atPreviousTask = previousLocation?.selected === selected && previousLocation?.host === host;
  const targetMismatch = !!(selected && atPreviousTask && detail?.task &&
    ((previousLocation.sourceHostId && detail.task.hostId !== previousLocation.sourceHostId) ||
     (previousLocation.projectCwd && (detail.task.projectCwd || detail.task.cwd) !== previousLocation.projectCwd)));
  const targetPending = !!selected && (targetMismatch || detail?.task.id !== selected || !!detailResult.error);
  useEffect(() => {
    if (selected && (!detail?.task || detail.task.id !== selected || targetMismatch)) return;
    const location = { host, selected, cwd, sourceHostId: detail?.task?.hostId, projectCwd: detail?.task?.projectCwd || detail?.task?.cwd,
      draftTabId, draftProjectPath, workspaceTabs: openTabs, openProjects: [...openProjects],
      provider, model, profile, env, effort, perm };
    rememberLocation(location);
    saveView({ sourceHostId: location.sourceHostId, projectCwd: location.projectCwd });
  }, [host, selected, cwd, detail?.task?.id, detail?.task?.hostId, detail?.task?.cwd, detail?.task?.projectCwd, targetMismatch,
    draftTabId, draftProjectPath, openTabs, openProjects, provider, model, profile, env, effort, perm]);
  const archived = !!(task?.archived || task?.workspaceArchived);
  const taskLocked = !!(task?.readOnly || archived || detail?.externalNative);
  const canActOnTask = !taskLocked && !targetPending;
  const fileDrop = useFileDrop(editorKey, !canActOnTask || !!terminalActive, receiveAttachments);
  const shownTask = archived ? { ...task, readOnly: true } : task;
  const shownDetail =
    archived && detail ? { ...detail, task: shownTask } : detail;
  const activeSegment = detail?.segments.find((s) => s.id === task?.activeSegmentId);
  const pendingModel = selected ? draftRecord.nextModel : null;
  const staleModel = pendingModel && !isCurrentTarget(pendingModel, task, activeSegment);
  const candidates = pendingModel?.relayFiles ?? (pendingModel && !staleModel && pendingModel.providerId !== task?.providerId
    ? detail?.relayFiles : !selected && draftRecord.reference?.history ? draftRecord.reference.relayFiles : null) ?? [];
  const relayOptions = candidates.filter(f => !attachments.includes(f.path));
  const relayFiles = relayOptions.filter(f => draftRecord.relayChoices?.[f.path] ?? f.selected)
    .map(({ path, sha256 }) => ({ path, sha256 }));
  const controls = useTurnControls(editorKey);
  const research = draftRecord.research;
  const researchRequest = research ? (research.sourceSeq ? { sourceSeq: research.sourceSeq } : {}) : undefined;
  function selectResearch(value, note) {
    if (activeRef.current.editorKey !== editorKey || !canActOnTask || busy) return;
    setMenu(null);
    setMenuQuery("");
    editDraft("research", value);
    if (note) setDraft(previous => previous ? previous + "\n\n" + note : note);
    textRef.current?.focus({preventScroll: true});
  }
  const directSignature = (value) => JSON.stringify([value.trim(), attachments, pendingModel,
    ...(relayFiles.length ? [relayFiles] : []), ...(controls.options ? [controls.options] : []),
    ...(researchRequest ? [researchRequest] : [])]);
  const directRetry = useMemo(() => {
    if (!selected) return null;
    const saved = safeRead(intentKey, null);
    if (!saved?.params) return null;
    const currentInput = directSignature(draftRecord.text || "");
    return saved.directInput === currentInput ? saved.params : null;
  }, [selected, intentKey, draftRecord, candidates, controls.options]);
  activeRef.current = { host, id: selected, editorKey, taskLocked: !canActOnTask, segmentId: task?.activeSegmentId };
  function quoteAdopted(event) {
    const active = activeRef.current;
    if (
      active.taskLocked ||
      !selected ||
      detail?.task.id !== selected ||
      active.host !== host ||
      active.id !== selected ||
      active.editorKey !== editorKey ||
      event.taskId !== selected ||
      !["parallel.adopted", "parallel.worktree_delivered"].includes(event.type)
    )
      return;
    const { memberId, sourceEventId, evidenceKind, providerId, modelId, text } =
      event.payload || {};
    if (!memberId || (!sourceEventId && event.type !== "parallel.worktree_delivered") ||
        typeof text !== "string" || !text) return;
    const review = event.payload.mode === "review" && evidenceKind !== "manual_supervised";
    const source = [
      event.type === "parallel.worktree_delivered" ? t("子任务交回", "Subtask delivery") :
      evidenceKind === "manual_supervised"
        ? t("人工核对", "Manually reviewed")
        : review ? null : t("已采纳意见", "Adopted response"),
      review && providerId && modelId?.startsWith(providerId + "/") ? null :
        providerId ? providerName(providerId) : `${t("成员", "Member")} ${memberId}`,
      modelId,
      event.payload.turnIndex ? t("第 " + event.payload.turnIndex + " 轮", "Round " + event.payload.turnIndex) : null,
      event.payload.outcomeKind === "partial" ? t("部分结果", "Partial result") : null,
      event.payload.materialDigest ? t("材料 ", "Material ") + event.payload.materialDigest.slice(0, 12) : null,
    ].filter(Boolean).join(" · ");
    const citation = sourceEventId ? (review ? "\n" : " · ") + t("来源 ", "Source ") + sourceEventId : "";
    const draft = readDraft(editorKey);
    let signature = "— " + source + citation;
    if (review && providerId && event.payload.referenceDigest && !event.payload.reviewDigest && Number.isSafeInteger(event.seq)) {
      const short = [
        "— " + providerName(providerId),
        (event.payload.turnIndex ? t("第 " + event.payload.turnIndex + " 轮", "Round " + event.payload.turnIndex) + " " : "") + "[#" + event.seq + "]",
        event.payload.outcomeKind === "partial" ? t("部分结果", "Partial result") : null,
      ].filter(Boolean).join(" · ");
      const entry = {
        id: event.id, short, full: signature, seq: event.seq, taskId: selected,
        excerpt: text.trim().slice(0, 120), digest: event.payload.materialDigest, modelId,
      };
      draft.reviewSources = [...(draft.reviewSources || []).filter(item => item.id !== event.id), entry];
      signature = short;
    }
    draft.text = (draft.text ? draft.text + "\n\n" : "") + text + "\n" + signature;
    writeDraft(editorKey, draft);
    setDraftRevision(i => i + 1);
    // A review modal returns focus to its opener when it unmounts.
    const focusEditor = () => {
      if (activeRef.current.editorKey === editorKey) textRef.current?.focus();
    };
    if (parallelView) requestAnimationFrame(focusEditor);
    else focusEditor();
  }
  useEffect(() => {
    if (selected) inspectorView(host, selected).write({ file, tab });
  }, [host, selected, file, tab]);
  const providersResult = useResource(
      host,
      "provider.list",
      { cachedOnly: true },
      dataTick,
    ),
    profilesResult = useResource(host, "profile.list", {}, dataTick);
  const providers = providersResult.value?.providers || [],
    profiles = profilesResult.value?.profiles || [];
  const providerId = pendingModel?.providerId || task?.providerId || provider,
    profileId = task?.profileId || profile,
    currentProfile = profiles.find((p) => p.id === profileId),
    providerData = providers.find((p) => p.id === providerId);
  const chosenModel = selected ? pendingModel?.modelId ?? task?.modelId ?? "" : model;
  const chosenEffort = selected ? pendingModel?.reasoningEffort ?? activeSegment?.reasoningEffort ?? "" : effort;
  const hostSecurity = useResource(host, "settings.get", {}, dataTick, host !== "local" && !selected);
  const currentPermission = pendingModel?.permissionMode || task?.permissionMode || perm ||
    (host === "local" ? prefs.permissionMode : hostSecurity.value?.settings?.permissionMode || "workspace_auto");
  const browse = modelBrowse || providerId || "codex";
  const [modelCatalog, setModelCatalog] = useState({});
  const modelCwd = task?.cwd || cwd || undefined;
  const modelsResult = useResource(host, "provider.listModels", { providerId: browse, cwd: modelCwd, preferCached: true },
    modelRefresh, menu === "model" || browse === providerId);
  useEffect(() => {
    if (modelsResult.value?.models)
      setModelCatalog((old) => ({ ...old, [JSON.stringify([host, modelCwd, browse])]: modelsResult.value.models }));
  }, [modelsResult.value, host, modelCwd, browse]);
  function modelsFor(id) {
    const cached = modelCatalog[JSON.stringify([host, modelCwd, id])];
    const rows = (id === browse && modelsResult.value?.models) || cached || [];
    return id === "opencode" ? rows.filter((item) => item.verifiedFree === true) : rows;
  }
  const chosenModelRecord = modelsFor(providerId).find((item) => item.id === chosenModel);
  const modelLabel = chosenModelRecord?.label || chosenModel ||
    (providerId === "opencode" ? t("选择免费模型", "Choose free model") : t("默认模型", "Default model"));
  function chooseModel(id, level, target = providerId, permission = currentPermission) {
    if (id !== chosenModel || target !== providerId) controls.clear();
    if (!selected) {
      setProvider(target);
      setModel(id);
      setEffort(level || "");
      return;
    }
    if (!activeSegment || !canActOnTask) return;
    const prior = lastModelSegment(detail.segments, target, id, task.cwd, { ...activeSegment, permissionMode: permission });
    const nextLevel = level ?? prior?.reasoningEffort ?? "";
    const unchanged = target === activeSegment.providerId && id === (activeSegment.modelId || "") &&
      nextLevel === (activeSegment.reasoningEffort || "") && permission === activeSegment.permissionMode;
    // Freeze the displayed upload choices with this draft. Later task updates
    // must never add a file the user did not see when choosing the recipient.
    const next = modelTarget(task, activeSegment, id, nextLevel, target, permission);
    if (target !== activeSegment.providerId || id !== (activeSegment.modelId || ""))
      next.relayFiles = (!staleModel && pendingModel?.relayFiles) || detail.relayFiles || [];
    editDraft("nextModel", unchanged ? null : next);
  }
  function toggleModel() {
    setModelBrowse(providerId || "codex");
    setMenu((value) => value === "model" ? null : "model");
  }
  function selectNewModel(id) {
    chooseModel(id, browse === providerId && id === chosenModel ? chosenEffort : undefined, browse);
    setMenu(null);
    textRef.current?.focus({ preventScroll: true });
  }
  function choosePermission(permission) {
    if (selected) chooseModel(chosenModel, chosenEffort, providerId, permission);
    else setPerm(permission);
  }
  const sessionCheck = useTaskSessionCheck(host, modelCwd, browse, browse === providerId ? chosenModel : "", currentPermission, !!task?.parallelGroupId);
  const environmentResult = useResource(host, "env.scan", { cwd: projectFolder }, dataTick,
    !selected && !!projectFolder);
  const skillHelp = useResource(
    host,
    "profile.getDetail",
    { profileId },
    dataTick,
    menu === "skills" && !!profileId,
  );
  const effectiveBehavior = (choice) =>
    !researchRequest && !controls.options && choice === "steer" && providerData?.capabilities?.steer ? "steer" : "queue";
  useEffect(() => {
    document.title =
      (hostRecord?.label || host) +
      " : " +
      ((task?.isScratch ? scratchLabel : task?.cwd) || projectFolder || scratchLabel);
  }, [hostRecord?.label, host, task?.cwd, task?.isScratch, projectFolder, scratchLabel]);
  const needs = tasks.filter((v) => v.attentionState === "needs_you");
  const offline =
    hostResult.error ||
    inboxErrors[host] ||
    (host !== "local" && hostRecord?.status !== "connected"
      ? statusName(hostRecord?.status || "disconnected", t)
      : "");
  const referenceFiles = useResource(
    host,
    "fs.listDir",
    { taskId: selected || undefined, dirPath: refDir || task?.cwd || cwd },
    dataTick,
    menu === "files" && !!(task?.cwd || cwd),
  );
  useEffect(() => {
    if (!selected && !provider && providers.length)
      setProvider(
        (
          providers.find((x) => x.installed === true) ||
          providers.find((x) => x.installed !== false) ||
          providers[0]
        ).id,
      );
  }, [providers, selected, provider]);
  useEffect(() => {
    if (!selected && profiles.length && !profiles.some((p) => p.id === profile))
      setProfile(profiles[0].id);
  }, [profiles, profile, selected]);
  useEffect(() => {
    window.glint?.badge?.(needs.length);
  }, [needs.length]);
  useEffect(() => () => clearTimeout(notifyTimer.current), []);
  useEffect(() => {
    const pending = new Map();
    const unsubscribe = window.glint?.onEvent(
      ({ hostId, method, params = {} }) => {
        if (method === "terminal.data" || method === "terminal.exit") return;
        const event = params.event || params;
        if (method === "desktop.openTask") {
          openTaskRef.current?.({ id: params.taskId, hostId }, !!params.focusApproval);
          return;
        }
        if (method === "task.groupingChanged") {
          if (hostId === activeRef.current.host && params.taskId === activeRef.current.id)
            setDetailTick(i => i + 1);
          return;
        }
        if (method === "stream.delta") {
          const d = params.payload || params;
          if (
            hostId === activeRef.current.host &&
            params.taskId === activeRef.current.id &&
            receiveDelta(d)
          ) setDetailTick(i => i + 1);
          return;
        }
        if (method === "provider.catalogChanged") {
          if (hostId === activeRef.current.host) {
            setDataTick((x) => x + 1);
            setModelRefresh((x) => x + 1);
          }
          return;
        }
        if (method === "host.connectionState") {
          if (params.state === "connected" && hostId === activeRef.current.host && activeRef.current.id)
            setDetailTick(i => i + 1);
          setDataTick((x) => x + 1);
          refreshInbox(hostId);
          return;
        }
        if (method !== "events.push") return;
        if (event.type === "task.seen" || event.type === "task.markSeen") {
          if (event.taskId) refreshInbox(hostId, [event.taskId]);
          return;
        }
        // Leave streamed content in place until the committed reply is rendered.
        let group = pending.get(hostId);
        if (!group) {
          group = {
            ids: new Set(),
            timer: setTimeout(() => {
              pending.delete(hostId);
              const ids = [...group.ids];
              refreshInbox(hostId, ids);
              if (
                hostId === activeRef.current.host &&
                ids.includes(activeRef.current.id)
              )
                setDetailTick((i) => i + 1);
            }, 120),
          };
          pending.set(hostId, group);
        }
        if (event.taskId) group.ids.add(event.taskId);
      },
    );
    const refocus = () => {
      if (!document.hidden) {
        refreshInbox(activeRef.current.host);
        setDetailTick((i) => i + 1);
      }
    };
    document.addEventListener("visibilitychange", refocus);
    return () => {
      unsubscribe?.();
      pending.forEach((group) => clearTimeout(group.timer));
      document.removeEventListener("visibilitychange", refocus);
    };
  }, []);
  useLayoutEffect(() => {
    if (selected && detail) syncStream(detail, detailResult.requestedAt);
  }, [selected, detail, detailResult.requestedAt]);
  function clearContext() {
    restoredTarget.current = null;
    leave();
    setSelected(null);
    setReconcile(false);
    setError("");
    clearStream();
    setFile("");
    setTab("files");
    setHandoff(false);
    setReceipt(null);
    setReferenceOpen(false);
    setReceiptsOpen(false);
    setRename(null);
    setTerminalActive("");
    setTerminalDrawer(false);
    setMenu(null);
    setMenuQuery("");
    setEnv("");
    setEffort("");
  }
  function newTask() {
    newInProject(host, task && !task.isScratch ? task.cwd : projectFolder, projectPath);
  }
  function switchHost(id) {
    clearContext();
    setDraftTabId("");
    setDraftProjectPath("");
    setPerm("");
    setHost(id);
    setProvider("");
    setModel("");
    setCwd(safeRead("glint.recent." + id, ""));
  }
  useEffect(() => {
    const jump = approvalJump.current;
    if (!jump || jump.host !== host || jump.id !== detail?.task?.id) return;
    const id = detail.pendingApprovals?.[0]?.id;
    if (!id) return;
    const frame = requestAnimationFrame(() => {
      const card = scroll.current?.querySelector(
        '[data-approval-id="' + CSS.escape(id) + '"]',
      );
      if (!card) return;
      followScroll.current = false;
      card.scrollIntoView({ block: "center" });
      card.querySelector("input,button")?.focus({ preventScroll: true });
      approvalJump.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [detail, host]);
  function openTask(row, focusApproval = false) {
    if (row.hostId === activeRef.current.host && row.id === activeRef.current.id) {
      setDetailTick((v) => v + 1);
      if (!focusApproval) {
        setTerminalActive("");
        setSearch(false);
        setAttentionOnly(false);
        setOverview(false);
        setParallelView(null);
        return;
      }
    }
    restoredTarget.current = null;
    clearContext();
    setOverview(false);
    setParallelView(null);
    approvalJump.current = focusApproval
      ? { host: row.hostId, id: row.id }
      : null;
    setHost(row.hostId);
    setSelected(row.id);
    setDraftTabId("");
    setDraftProjectPath("");
    const view = inspectorView(row.hostId, row.id).read();
    if (view) {
      setFile(view.file || "");
      setTab(view.tab || "files");
    }
    setSearch(false);
    setAttentionOnly(false);
    followScroll.current = true;
  }
  openTaskRef.current = openTask;
  const anyModalOpen = !!(
    settings ||
    handoff ||
    search ||
    picker ||
    overview ||
    parallelView ||
    archiveOpen ||
    referenceOpen ||
    rename !== null ||
    reconcile ||
    receiptsOpen
  );
  shortcutRef.current = (e) => {
    if ((!e.metaKey && !e.ctrlKey) || e.isComposing || e.defaultPrevented) return;
    if (document.querySelector('[role="dialog"] .research-check-body, [role="dialog"] .research-paste-body')) return;
    const key = e.key.toLowerCase();
    if (key === "j" && !taskLocked && !settings && !search && !picker && !overview && !parallelView && !archiveOpen && !referenceOpen && rename === null && !reconcile && !receiptsOpen) {
      e.preventDefault();
      if (terminalActive) setTerminalActive("");
      else setTerminalDrawer((v) => !v);
      return;
    }
    if (anyModalOpen) {
      if (key === "k" && search && !settings && !handoff && !picker && !overview && !parallelView && !archiveOpen && !referenceOpen && rename === null && !reconcile && !receiptsOpen) {
        e.preventDefault();
        setSearch(false);
      }
      return;
    }
    if (key === "e") {
      e.preventDefault();
      setInspector((v) => !v);
    }
    if (e.target.closest?.(".terminal-area")) return;
    if (e.key === "/" && !taskLocked && !terminalActive) {
      e.preventDefault();
      toggleModel();
    }
    if (key === "k") {
      e.preventDefault();
      setSearch((v) => !v);
    }
    if (key === "n") {
      e.preventDefault();
      newTask();
    }
    if (key === "b") {
      e.preventDefault();
      setSidebar((v) => !v);
    }
    if (e.key === ",") {
      e.preventDefault();
      setSettings("general");
    }
  };
  useEffect(() => {
    const handler = (e) => shortcutRef.current?.(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
  function newInProject(projectHost, path, rootPath = path, initialReference, restoreTab, workspaceSourceTaskId) {
    if (replay) return;
    const info = (hostProjects[projectHost] || []).find((w) => w.cwd === rootPath);
    const id = restoreTab?.id || "draft:" + crypto.randomUUID();
    const nextKey = draftKey(projectHost, null, path, id);
    const defaults = restoreTab ? readDraft(nextKey).launch : null;
    const targetProvider = defaults?.provider || info?.defaultProviderId || (projectHost === host ? providerId : "");
    const inheritModel = projectHost === host && targetProvider === providerId && !staleModel;
    clearContext();
    setHost(projectHost);
    setCwd(path);
    setDraftTabId(id);
    setDraftProjectPath(rootPath);
    setProfile(defaults?.profile || info?.defaultProfileId || "general");
    setProvider(targetProvider);
    setModel(defaults?.model ?? (inheritModel ? chosenModel : ""));
    setEffort(defaults?.effort ?? (inheritModel ? chosenEffort : ""));
    setPerm(defaults?.perm || "");
    setEnv(defaults?.env || info?.defaultEnvKey || "");
    if (initialReference || workspaceSourceTaskId) writeDraft(nextKey, { reference: initialReference, workspaceSourceTaskId });
    rememberTab({
      id, workspaceKey: JSON.stringify([projectHost, rootPath]), hostId: projectHost, path,
      draftKind: initialReference || forkTab(restoreTab) ? "fork" : "draft",
    });
    setOpenProjects((old) => new Set([...old, rootPath ? JSON.stringify([projectHost, rootPath]) : "scratch"]));
    if (path) {
      safeStore("glint.recent." + projectHost, path);
      const directories = safeRead("glint.directories." + projectHost, []);
      if (path === rootPath) safeStore("glint.directories." + projectHost,
        [path, ...directories.filter((v) => v !== path)].slice(0, 8));
    }
    setAttentionOnly(false);
    setSearch(false);
    setTimeout(() => textRef.current?.focus(), 0);
  }
  useEffect(() => {
    if (selected || !draftTabId) return;
    const next = { provider, profile, model, effort, env, perm };
    const record = readDraft(editorKey);
    if (JSON.stringify(record.launch) !== JSON.stringify(next)) writeDraft(editorKey, { ...record, launch: next });
  }, [selected, draftTabId, editorKey, provider, profile, model, effort, env, perm]);
  useEffect(() => {
    if (selected || draftTabId || replay || addingProject) return;
    const id = "draft:" + crypto.randomUUID();
    const stored = readDraft(editorKey);
    writeDraft(draftKey(host, null, cwd, id), {
      ...stored, launch: { provider, profile, model, effort, env, perm },
    });
    if (Object.keys(stored).length) writeDraft(editorKey, {});
    setDraftTabId(id);
    rememberTab({
      id, workspaceKey, hostId: host, path: projectFolder,
      draftKind: stored.reference ? "fork" : "draft",
    });
  }, [selected, draftTabId, host, cwd, workspaceKey, replay, addingProject]);
  function selectWorkspaceTab(item) {
    if (item.terminal) return setTerminalActive(item.id);
    if (item.taskId === selected && item.hostId === host && selected) {
      setTerminalActive("");
      return;
    }
    if (item.taskId) return openTask({ hostId: item.hostId, id: item.taskId });
    newInProject(item.hostId, item.path, JSON.parse(item.workspaceKey)[1], undefined, item);
  }
  selectTabRef.current = selectWorkspaceTab;
  function closeWorkspaceTab(item) {
    if (!item.taskId && !item.terminal) {
      const key = draftKey(item.hostId, null, item.path, item.id);
      if (Object.values(uploads).some(entry => entry.key === key) || sending.current === key) {
        notify(t("请等待发送或上传结束，或先取消上传。", "Wait for sending or uploading to finish, or cancel the upload."));
        return;
      }
      const saved = readDraft(key);
      if (saved.text || saved.attachments?.length || saved.reference || saved.workspaceSourceTaskId) {
        notify({
          text: t("已关闭未发送的草稿", "Unsent draft closed"),
          actionLabel: t("撤销", "Undo"),
          onAction: () => {
            writeDraft(key, saved);
            selectTabRef.current(item);
          },
        });
      }
      writeDraft(key, {});
    }
    setOpenTabs((old) => old.filter((entry) => entry.id !== item.id || entry.workspaceKey !== item.workspaceKey));
    if (item.id !== activeTabId) return;
    if (item.terminal) return setTerminalActive("");
    const neighbor = openTabs.findLast((entry) => entry.workspaceKey === workspaceKey && entry.id !== item.id && !entry.terminal);
    if (neighbor) return selectWorkspaceTab(neighbor);
    clearContext();
    setDraftTabId("");
    setDraftProjectPath(projectPath);
    setCwd(projectPath);
  }
  function openTerminalTab() {
    const id = "terminal:" + JSON.stringify([host, terminalContext.taskId, terminalContext.cwd]);
    rememberTab({
      id, workspaceKey, terminal: true, context: terminalContext,
    });
    setTerminalActive(id);
    setTerminalDrawer(false);
  }
  async function newWorktree(sourceEvent) {
    if (!task || !canActOnTask || busy || actionable(task.status) || task.isScratch) return;
    const source = { host, id: task.id, editorKey, cwd: task.cwd, projectPath };
    setBusy(true);
    setError("");
    try {
      const { preview } = await rpc(host, "workspace.prepareWorktree", { taskId: task.id, requestId: crypto.randomUUID() });
      const { worktree } = await rpc(host, "workspace.confirmWorktree", {
        taskId: task.id, previewId: preview.id, digest: preview.digest, requestId: "create-" + preview.id,
      });
      if (sourceEvent) {
        await forkHistory(sourceEvent, worktree.cwd);
      } else if (activeRef.current.editorKey === source.editorKey) {
        newInProject(source.host, worktree.cwd, source.projectPath, undefined, undefined, source.id);
      }
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  }
  async function forkHistory(event, worktreeCwd) {
    if (forking.current) return;
    forking.current = true;
    const sourceKey = editorKey;
    try {
      const { reference } = await rpc(host, "task.prepareReference", {
        sourceTaskId: task.id, sourceSeq: event.seq, throughHistory: true,
        ...(event.live && { includeLive: true, expectedSegmentId: task.activeSegmentId }),
        worktreeCwd, requestId: crypto.randomUUID(),
      });
      if (activeRef.current.editorKey === sourceKey)
        newInProject(host, worktreeCwd || (task.isScratch ? "" : task.cwd), projectPath,
          { id: reference.id, digest: reference.digest, summary: reference.compiledPrompt, history: true, worktree: !!reference.worktree, relayFiles: reference.relayFiles });
    } catch (e) { setError(errText(e), sourceKey); }
    finally { forking.current = false; }
  }
  async function updateTitle(event) {
    event.preventDefault();
    if (!rename?.trim() || busy) return;
    const targetKey = editorKey;
    setBusy(true);
    setError("", targetKey);
    try {
      await rpc(host, "task.update", { taskId: task.id, title: rename.trim() });
      setRename(null);
      reload();
    } catch (e) { setError(errText(e), targetKey); }
    finally { setBusy(false); }
  }
  async function archiveTask() {
    if (!task || !canActOnTask || busy) return;
    const targetKey = editorKey;
    const archivedTask = { id: task.id, hostId: host, title: task.title };
    setBusy(true);
    setError("", targetKey);
    try {
      await rpc(host, "task.update", { taskId: task.id, archived: true });
      setOpenTabs((old) => old.filter((entry) => entry.taskId !== task.id || entry.hostId !== host));
      newInProject(host, task.isScratch ? "" : task.cwd, projectPath);
      refreshInbox(host);
      notify({
        text: t("会话已归档", "Chat archived"),
        actionLabel: t("撤销", "Undo"),
        onAction: async () => {
          try {
            await rpc(archivedTask.hostId, "task.update", { taskId: archivedTask.id, archived: false });
            refreshInbox(archivedTask.hostId);
            openTask({ hostId: archivedTask.hostId, id: archivedTask.id });
            notify(t("已恢复会话", "Chat restored"));
          } catch (e) { notify(errText(e)); }
        },
      });
    } catch (e) {
      setError(errText(e), targetKey);
    } finally {
      setBusy(false);
    }
  }
  async function diagnoseModel() {
    if (checkingModels || !browse) return;
    setCheckingModels(true);
    setError("");
    try {
      await sessionCheck.check();
    } catch (e) {
      setError(errText(e));
    } finally {
      setModelRefresh((v) => v + 1);
      setCheckingModels(false);
    }
  }
  async function pickDirectory() {
    try {
      if (host === "local" && window.glint?.pickDirectory) {
        const value = await window.glint.pickDirectory();
        const path = typeof value === "string" ? value : value?.filePaths?.[0];
        if (path) updateCwd(path);
      } else setPicker(true);
    } catch (e) {
      setError(errText(e));
    }
  }
  function updateCwd(path) {
    if (addingProject && path) {
      setAddingProject(false);
      setPicker(false);
      newInProject(host, path);
      rpc(host, "workspace.update", { cwd: path }).then(() => refreshInbox(host)).catch((e) => setError(errText(e)));
      return;
    }
    if (!selected && path !== cwd && !draftTabId)
      moveUnboundDraft(editorKey, draftKey(host, null, path));
    if (!selected) {
      if (path !== cwd && draftRecord.workspaceSourceTaskId) editDraft("workspaceSourceTaskId", null);
      setDraftProjectPath(path);
      if (draftTabId) {
        setOpenTabs((old) => old.map((entry) => entry.id === draftTabId
          ? { ...entry, workspaceKey: JSON.stringify([host, path]), path } : entry));
      }
    }
    setCwd(path);
    safeStore("glint.recent." + host, path);
    if (path)
      safeStore(
        "glint.directories." + host,
        [path, ...recentDirs.filter((v) => v !== path)].slice(0, 8),
      );
    setMenu(null);
    setPicker(false);
    setRefDir("");
  }
  async function receiveAttachments(files) {
    const key = editorKey;
    const chosen = files ? Array.from(files) : await selectLocalFiles();
    if (!chosen.length) return;
    const id = crypto.randomUUID(), controller = new AbortController();
    const progress = (state) => setUploads(old => ({ ...old, [id]: { key, controller, ...state } }));
    progress({ name: chosen[0].name, sent: 0, total: chosen.reduce((n, f) => n + f.size, 0) });
    try {
      const paths = await uploadAttachments(host, chosen, { signal: controller.signal, progress });
      if (paths.length) editDraft("attachments", (old) => [...new Set([...old, ...paths])], key);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (activeRef.current.editorKey === key) setError(errText(e), key);
      else notify(errText(e));
    } finally {
      setUploads(({ [id]: done, ...old }) => old);
    }
  }
  async function send(override) {
    const draft = textRef.current?.value ?? readDraft(editorKey).text ?? "";
    const persistedText = readDraft(editorKey).text || "";
    if (taskLocked || targetPending || offline || uploading || missingUploads.length) return;
    if (sending.current || !draft.trim()) return;
    const previous = safeRead(intentKey, null);
    const directInput = directSignature(draft);
    const retry = selected && previous?.directInput === directInput ? previous.params : null;
    if (pendingModel && !retry && (staleModel || actionable(task?.status))) {
      setError(staleModel
        ? t("任务或工作段已变化，请重新选择模型。", "The task or segment changed. Select the model again.")
        : t("当前回合结束后可使用待选模型发送。", "Wait for the current turn to finish before sending with the next model."));
      return;
    }
    if (selected && ["/handoff", "/review"].includes(draft.trim())) {
      if (draft.trim() === "/handoff") setHandoff(true);
      else if (canReview) setParallelView({ host, mode: "review" });
      else {
        setError(running ? t("请等当前回复结束后再复核。", "Wait for the current reply before requesting a review.")
          : t("请回到主会话发起复核。", "Request a review from the main chat."));
        return;
      }
      setMenu(null);
      setDraft("");
      return;
    }

    if (!selected && (!providerId || (providerId === "opencode" && !model))) {
      setError(
        t(
          "请选择可用助理及明确的免费模型。",
          "Choose an available agent and a verified free model.",
        ),
      );
      return;
    }
    setBusy(true);
    sending.current = editorKey;
    setError("");
    try {
      const signature = [
        host,
        selected || "",
        task?.activeSegmentId || "",
        providerId,
        model,
        profileId,
        env,
        currentPermission,
        effort,
        cwd,
        draft,
        attachments,
        relayFiles,
        draftRecord.reference?.digest,
        draftRecord.workspaceSourceTaskId,
        pendingModel,
        override || prefs.activeBehavior,
        ...(controls.options ? [controls.options] : []),
        ...(researchRequest ? [researchRequest] : []),
      ];
      const fingerprint = Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(JSON.stringify(signature)),
          ),
        ),
      )
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
      const requestId = retry?.requestId ?? (previous?.fingerprint === fingerprint ? previous.id : crypto.randomUUID());
      if (selected) {
        const params = retry || {
          taskId: selected,
          hostId: detail.task.hostId,
          expectedSegmentId: task?.activeSegmentId,
          prompt: draft.trim(),
          research: researchRequest,
          turnOptions: controls.options,
          attachments,
          relayFiles: relayFiles.length ? relayFiles : undefined,
          target: pendingModel ? {
            providerId: pendingModel.providerId,
            modelId: pendingModel.modelId || undefined,
            reasoningEffort: pendingModel.reasoningEffort,
            permissionMode: currentPermission,
          } : undefined,
          activeBehavior: effectiveBehavior(override || prefs.activeBehavior),
          requestId,
        };
        safeStore(intentKey, { id: requestId, fingerprint, directInput, params });
        await rpc(host, "task.sendPrompt", params);
      } else {
        safeStore(intentKey, { id: requestId, fingerprint });
        const result = await rpc(host, "task.create", {
          cwd: projectFolder,
          providerId,
          profileId,
          initialPrompt: draft.trim(),
          research: researchRequest,
          turnOptions: controls.options,
          referenceId: draftRecord.reference?.id,
          referenceDigest: draftRecord.reference?.digest,
          workspaceSourceTaskId: draftRecord.workspaceSourceTaskId,
          modelId: model || undefined,
          envKey: env || undefined,
          reasoningEffort: effort || undefined,
          permissionMode: currentPermission,
          attachments,
          relayFiles: relayFiles.length ? relayFiles : undefined,
          requestId,
        });
        if (researchRequest) {
          const key = draftKey(host, result.task.id);
          const next = readDraft(key);
          if (!next.research) writeDraft(key, { ...next, research: {} });
        }
        setOpenTabs((old) => old.filter((entry) => entry.id !== draftTabId));
        if (activeRef.current.editorKey === editorKey) {
          setDraftTabId("");
          setSelected(result.task.id);
        }
      }
      controls.clear();
      safeStore(intentKey, null);
      const currentDraft = readDraft(editorKey);
      if (
        (currentDraft.text || "") === persistedText &&
        JSON.stringify(currentDraft.research) === JSON.stringify(research) &&
        JSON.stringify(currentDraft.nextModel || null) === JSON.stringify(pendingModel || null) &&
        JSON.stringify(currentDraft.attachments || []) ===
          JSON.stringify(attachments)
      )
        writeDraft(editorKey, selected && researchRequest ? { research: {} } : {});
      else if (pendingModel && JSON.stringify(currentDraft.nextModel) === JSON.stringify(pendingModel))
        writeDraft(editorKey, { ...currentDraft, nextModel: null });
      setDraftRevision((i) => i + 1);
      if (activeRef.current.editorKey === editorKey) {
        setMenu(null);
        scrollToBottom();
        setDetailTick((v) => v + 1);
      }
      refreshInbox(host);
    } catch (e) {
      const message = errText(e);
      if (/ERR_(HANDOFF_STALE|REQUEST_CONFLICT|DELIVERY_REJECTED)/.test(message))
        safeStore(intentKey, null);
      setError(message, editorKey);
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }
  async function stop() {
    if (!task || stopping.current) return;
    const targetKey = editorKey;
    stopping.current = true;
    try {
      await rpc(host, "task.stop", {
        taskId: task.id,
        expectedSegmentId: task.activeSegmentId,
      });
      reload();
    } catch (e) {
      setError(errText(e), targetKey);
    } finally {
      stopping.current = false;
    }
  }
  function viewFile(p) {
    setFile(p);
    setTab("preview");
    setInspector(true);
  }
  function startResize(e) {
    const from = e.clientX,
      initial = sidebarWidth;
    let latest = initial;
    e.currentTarget.setPointerCapture(e.pointerId);
    const el = e.currentTarget;
    const move = (event) => {
      latest = Math.round(Math.max(200, Math.min(340, initial + event.clientX - from)));
      appRef.current?.style.setProperty("--side-width", latest + "px");
    };
    const end = () => {
      el.onpointermove = null;
      el.onpointerup = null;
      el.onpointercancel = null;
      el.onlostpointercapture = null;
      setSidebarWidth(latest);
      safeStore("glint.sidebarWidth", latest);
    };
    el.onpointermove = move;
    el.onpointerup = end;
    el.onpointercancel = end;
    el.onlostpointercapture = end;
  }
  const childrenByParent = useMemo(() => {
    const index = new Map();
    for (const row of tasks) {
      if (!row.parentTaskId) continue;
      const key = JSON.stringify([row.hostId, row.parentTaskId]);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
    return index;
  }, [tasks]);
  function sideRows(rows, displayChildren = false) {
    return rows.map((row) => {
      const children = displayChildren && childrenByParent.get(JSON.stringify([row.hostId, row.id]));
      return (
      <div key={row.hostId + row.id}>
      <button
        onClick={() => openTask(row)}
        className={
          "task-row " +
          (row.id === selected && row.hostId === host ? "selected" : "")
        }
      >
        <span className={"state-dot " + taskState(row)} />
        <span><strong title={row.attentionReason || row.title || baseName(row.cwd)}>{row.title || baseName(row.cwd)}</strong></span>
      </button>
      {!!children?.length && (
        <details
          className="subtask-tree"
          open={openSubtasks.has(row.hostId + ":" + row.id) || children.some((child) => child.id === selected && child.hostId === host)}
          onToggle={(event) => {
            const treeKey = row.hostId + ":" + row.id;
            const isOpen = event.currentTarget.open;
            setOpenSubtasks((old) => {
              const has = old.has(treeKey);
              if (has === isOpen) return old;
              const next = new Set(old);
              if (isOpen) next.add(treeKey);
              else next.delete(treeKey);
              return next;
            });
          }}
        >
          <summary>{t("子任务", "Subtasks")} · {children.length}</summary>
          {sideRows(children)}
        </details>
      )}
      </div>
      );
    });
  }
  const projects = new Map();
  const projectsByFolder = useMemo(() => {
    const index = new Map();
    for (const [id, workspaces] of Object.entries(hostProjects)) {
      const byFolder = new Map();
      for (const w of workspaces)
        if (!byFolder.has(w.cwd)) byFolder.set(w.cwd, w);
      index.set(id, byFolder);
    }
    return index;
  }, [hostProjects]);
  function includeProject(hostId, path, row) {
    const info = projectsByFolder.get(hostId)?.get(path);
    if (info?.archived || info?.isParallelMember || row?.parallelGroupId)
      return;
    if (!path || row?.isScratch || isScratchPath(hostId, path)) return;
    const key = JSON.stringify([hostId, path]);
    if (!projects.has(key))
      projects.set(key, { key, hostId, path, tasks: [], info });
    if (row) projects.get(key).tasks.push(row);
  }
  for (const h of hosts)
    for (const w of hostProjects[h.id] || []) includeProject(h.id, w.cwd);
  for (const row of tasks) includeProject(row.hostId, row.projectCwd || row.cwd, row);
  for (const h of hosts)
    for (const path of safeRead("glint.directories." + h.id, []))
      includeProject(h.id, path);
  if (cwd) includeProject(host, cwd);
  const scratchTasks = tasks.filter(row => row.isScratch && !row.parallelGroupId && !row.parentTaskId);
  const currentProject = projects.get(workspaceKey);
  const projectLabel = currentProject?.info?.displayName || baseName(projectPath) || scratchLabel;
  const projectRows = [...projects.values()].slice(0, projectLimit).map((item, i) => ({
    ...item, label: item.info?.displayName || baseName(item.path) || item.path, color: i % 5,
    statusTasks: item.tasks,
    tasks: item.tasks.filter((row) => !row.parentTaskId),
  }));
  const tabs = openTabs.filter((item) => item.workspaceKey === workspaceKey).map((item) => {
    if (item.terminal) return { ...item, label: t("终端", "Terminal") };
    if (!item.taskId) return { ...item, label: forkTab(item) ? t("分叉会话", "Forked chat") : t("新建会话", "New chat") };
    const row = tasks.find((row) => row.id === item.taskId && row.hostId === item.hostId);
    return row ? { ...item, label: row.title, state: taskState(row) } : item;
  });
  if (!terminalActive && !tabs.some((item) => item.id === activeTabId))
    tabs.push({ id: activeTabId, workspaceKey, hostId: host, path: projectFolder,
      taskId: selected, label: task?.title || (selected ? t("打开会话…", "Opening chat…") : t("新建会话", "New chat")) });
  const terminalTab = tabs.find((item) => item.id === terminalActive);
  function startAddProject() {
    setAddingProject(true);
    setPicker(true);
  }
  async function archiveProject(project) {
    try {
      await rpc(project.hostId, "workspace.update", { workspaceId: project.info.id, archived: true });
      refreshInbox(project.hostId);
      setOpenProjects((old) => new Set([...old].filter((key) => key !== project.key)));
      notify({
        text: t("已归档项目：", "Project archived: ") + project.label,
        actionLabel: t("撤销", "Undo"),
        onAction: async () => {
          try {
            await rpc(project.hostId, "workspace.update", { workspaceId: project.info.id, archived: false });
            refreshInbox(project.hostId);
            setOpenProjects((old) => new Set([...old, project.key]));
            notify(t("已恢复项目", "Project restored"));
          } catch (e) { notify(errText(e)); }
        },
      });
    } catch (e) { notify(errText(e)); }
  }
  function choosePreset(id) {
    controls.clear();
    const preset = profiles.find((item) => item.id === id);
    setProfile(id);
    setEnv("");
    setTab("files");
    if (preset?.providerId) {
      setProvider(preset.providerId);
      setModel(preset.modelId || "");
      setEffort(preset.reasoningEffort || "");
    }
    if (preset?.permissionMode) setPerm(preset.permissionMode);
  }
  const artifacts = useMemo(() => [
    ...new Set(
      (detail?.events || []).flatMap((e) =>
        [
          ...(e.payload?.changedFiles || [])
            .filter((f) => f.change !== "deleted")
            .map((f) => f.path),
          ...(e.payload?.touchedFiles || []),
          ...(e.payload?.attachments || []).map((a) =>
            typeof a === "string" ? a : a.path,
          ),
        ].filter((f) => typeof f === "string" && !!f && !parseAttachmentReference(f)),
      ),
    ),
  ], [detail?.events]);
  function replaceMenuToken(prefix, insert) {
    const input = textRef.current;
    if (!input) return;
    const before = input.value.slice(0, input.selectionStart);
    const after = input.value.slice(input.selectionEnd);
    const token = prefix === "@" ? /(^|\s)@[^\s]*$/ : /(^|\s)\/[^\s]*$/;
    // Filenames may contain literal JS replacement tokens such as $&.
    const lead = token.test(before) ? before.replace(token, (_, space) => space) :
      before + (before && !/\s$/.test(before) ? " " : "");
    const next = insert ? lead + insert : after ? lead : lead.trimEnd();
    setDraft(next + after);
    setMenuQuery("");
    setMenu(null);
    if (insert) {
      input.focus({ preventScroll: true });
      requestAnimationFrame(() => {
        if (input === textRef.current && input.value === next + after)
          input.setSelectionRange(next.length, next.length);
      });
    }
  }
  const normalizedQuery = menuQuery.trim().toLowerCase();
  const filteredSkills = (skillHelp.value?.skillFiles || [])
    .map((skill) => (typeof skill === "string" ? skill : skill.name || skill.id))
    .filter((name) => name && (!normalizedQuery || name.toLowerCase().includes(normalizedQuery)));
  const filteredRefEntries = (referenceFiles.value?.entries || []).filter(
    (entry) => !normalizedQuery || entry.name.toLowerCase().includes(normalizedQuery),
  );
  const starters = (currentProfile?.starters || []).slice(0, 3);
  const running = !!task && actionable(task.status);
  const canReview = !!task && canActOnTask && !running && !task.parallelGroupId && !task.parentTaskId;
  return (
    <div
      ref={appRef}
      className={
        "app " +
        (sidebar ? "with-side " : "") +
        (inspector ? "with-inspector " : "")
      }
      style={{ "--side-width": sidebarWidth + "px" }}
    >
      {sidebar && <Sidebar collapse={() => setSidebar(false)} create={newTask}
        search={() => { setAttentionOnly(false); setSearch(true); }}
        projectRows={projectRows} scratch={{ key: "scratch", scratch: true, hostId: host, path: "", label: scratchLabel, tasks: scratchTasks }}
        openProjects={openProjects} toggleProject={(key) => setOpenProjects((old) =>
          old.has(key) ? new Set([...old].filter((item) => item !== key)) : new Set([...old, key]))}
        newInProject={newInProject} renderRows={sideRows} archiveProject={archiveProject}
        more={projects.size > projectLimit ? () => setProjectLimit((value) => value + 12) : null}
        addProject={startAddProject} archive={() => setArchiveOpen(true)} settings={setSettings}
        providers={providers} hosts={hosts} host={host} onSwitchHost={switchHost}
        hostLabel={hostRecord?.label || host} connected={hostRecord?.status === "connected"}
        replay={replay} resize={startResize} />}
      <main className="workspace">
        <WorkspaceBar hostLabel={hostRecord?.label || host} projectLabel={projectLabel} path={projectPath}
          before={!sidebar && <IconButton icon={PanelLeft} label={t("显示侧栏", "Show sidebar")} onClick={() => setSidebar(true)} />}
          hostControl={!selected && <label className="workspace-host-control workspace-host-pill" title={hostRecord?.label || host}>
            <Monitor size={13} aria-hidden />
            <span className="workspace-host-label">{hostRecord?.label || host}</span>
            <ChevronDown size={11} className="select-chevron" aria-hidden />
            <Select label={t("执行主机", "Execution host")} value={host} onChange={switchHost}>
              {hosts.map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
            </Select>
          </label>}
          tabs={tabs} activeTab={activeTabId} selectTab={selectWorkspaceTab} closeTab={closeWorkspaceTab}
          panelOpen={inspector} togglePanel={() => setInspector((value) => !value)}
          terminalOpen={terminalDrawer && !terminalTab}
          toggleTerminal={() => {
            if (terminalTab) setTerminalActive("");
            setTerminalDrawer((value) => !value);
          }}
          canCreate={!replay} newChat={newTask}
          newWorktree={task && !task.isScratch && canActOnTask && !running ? () => newWorktree() : null}
          canTerminal={!taskLocked} terminalTab={openTerminalTab}
          onRename={selected && task && canActOnTask ? () => setRename(task.title) : null}
          actions={(run) => <>
            {!selected && <PresetPicker profiles={profiles} profile={profileId} onChange={choosePreset} />}
            {activeSegment?.vendorSessionId && !archived && !task.readOnly && !targetPending &&
              <NativeHandoff key={JSON.stringify([host, task.id, activeSegment.id])} host={host} task={task}
                segment={activeSegment} external={detail.externalNative} reload={reload} />}
            {detail?.groupingStatus?.failed && !targetPending &&
              <CodexGroupingRetry host={host} taskId={selected} reload={() => setDetailTick((value) => value + 1)} />}
            {detail && <button onClick={run(() => setReceiptsOpen(true))}>{t("会话记录", "Chat records")}</button>}
            {task?.isScratch && host === "local" && window.glint?.revealFile && <button onClick={run(() =>
              window.glint.revealFile(host, task.id, ".").catch((e) => notify(errText(e))))}>
              {t("查看聊天文件夹", "Show chat folder")}</button>}
            {canActOnTask && selected && <>
              <button onClick={run(() => { setReceipt(null); setHandoff(true); })}>{t("高级交接", "Advanced handoff")}</button>
              {detail?.handoffs.filter((item) => item.state === "draft_preview" && !item.silent).map((item) =>
                <button key={item.id} onClick={run(() => { setReceipt(null); setHandoff({ resumeDraftId: item.id }); })}>
                  {t("继续交接草稿", "Reopen handoff draft")}</button>)}
              {task?.parentTaskId && <button onClick={run(() => openTask({ id: task.parentTaskId, hostId: host }))}>
                {t("回到主任务", "Back to parent task")}</button>}
              {canReview &&
                <button onClick={run(() => setParallelView({ host, mode: "review" }))}>{t("请另一位复核", "Request a second opinion")}</button>}
              <button onClick={run(() => setReferenceOpen({}))}>{t("自选引用材料", "Choose reference material")}</button>
              <button disabled={busy || running} onClick={run(archiveTask)}>{t("归档会话", "Archive chat")}</button>
            </>}
            <button disabled={!!replay} onClick={run(() => setOverview(true))}>{t("任务总览", "Task overview")}</button>
            {!taskLocked && <button onClick={run(() => setTerminalDrawer((value) => !value))}>
              {t("切换终端抽屉", "Toggle terminal drawer")} <kbd>{shortcutLabel("J")}</kbd></button>}
          </>}
        />
        <div className="center-row">
          {terminalTab ? <TerminalArea context={terminalTab.context.taskId === task?.id && task ? terminalContext : terminalTab.context} /> :
          <section
            className={"conversation " + (!selected ? "empty " : "") + (fileDrop.active ? "drop-active" : "")}
            {...fileDrop.handlers}
          >
            {fileDrop.active && (
              <div className="drop-overlay" aria-hidden="true">
                <Upload size={22} />
                <span>{t("松开以上传附件到当前会话", "Drop files to attach to this chat")}</span>
              </div>
            )}
            {detail?.externalNative && activeSegment && <div className="native-return">
              <NativeHandoff host={host} task={task} segment={activeSegment} external={detail.externalNative} reload={reload} />
            </div>}
            <div
              className="conversation-scroll"
              ref={scroll}
              onScroll={onScroll}
            >
              {!selected ? (
                <div className="welcome">
                  <div className="welcome-symbol"><GlintMark /></div>
                  <h1>{draftRecord.reference?.history ? t("继续分叉会话", "Continue the fork") : research ? t("想从数据里了解什么？", "What would you like to explore?") : t("开始新的会话", "Start a new chat")}</h1>
                  {draftRecord.reference?.history && <p className="fork-location">
                    {draftRecord.reference.worktree
                      ? t("已创建独立 Git 工作树，修改不会写入原目录。", "Edits stay in a separate Git worktree.")
                      : projectFolder
                        ? t("新会话与原会话共用工作目录，文件改动会同步可见。", "Both chats share the same working folder and file changes.")
                        : t("将使用新的聊天目录，原目录中的文件不会复制。", "This chat gets a new folder. Files in the original folder stay there.")}
                  </p>}
                  {draftRecord.reference ? (
                    <div className="fork-folder" title={projectFolder || scratchLabel}>
                      <FolderOpen size={16} />
                      <span>{projectFolder || scratchLabel}</span>
                    </div>
                  ) : <button
                    title={t(
                      "选择此任务的工作目录",
                      "Choose the working folder for this task",
                    )}
                    className="folder-choice"
                    data-menu-trigger="directories" aria-expanded={menu === "directories"}
                    onClick={() => setMenu(menu === "directories" ? null : "directories")}
                  >
                    <FolderOpen size={17} />
                    <span title={projectFolder}>
                      {projectFolder || scratchLabel}
                    </span>
                    <ChevronDown size={14} />
                  </button>}
                  {!draftRecord.reference && !taskLocked && !busy && <ResearchStart active={!!research}
                    select={selectResearch} attach={() => void receiveAttachments()}
                    canExample={!hasText && !attachments.length && !uploading}
                    example={(sample) => {
                      if (readDraft(editorKey).text?.trim()) return;
                      setDraft(sample);
                      textRef.current?.focus();
                    }} />}
                  {!draftRecord.reference && menu === "directories" && (
                    <div className="folder-recents" ref={menuPanel}>
                      {recentDirs.map((p) => (
                        <button key={p} onClick={() => updateCwd(p)} title={p}>
                          {p}
                        </button>
                      ))}
                      <button
                        onClick={() => {
                          setMenu(null);
                          pickDirectory();
                        }}
                      >
                        {t("选择工作目录…", "Choose a folder…")}
                      </button>
                      {host === "local" && <button onClick={() => { setMenu(null); setPicker(true); }}>
                        {t("输入目录路径…", "Enter folder path…")}</button>}
                      <button onClick={() => updateCwd("")}>
                        {scratchLabel}
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {canActOnTask && task?.status === "status_uncertain" && (
                    <article className="reconcile">
                      <strong>
                        {t(
                          "原执行状态待核实",
                          "Original execution is uncertain",
                        )}
                      </strong>
                      <p>
                        {t(
                          "在助理会话与执行机核实原回合及其写入进程均已停止，再允许下一位接手。",
                          "Verify in the provider session and on the host that the previous turn and its writers have stopped.",
                        )}
                      </p>
                      <button onClick={() => setReconcile(true)}>
                        {t("核实原执行", "Reconcile execution")}
                      </button>
                    </article>
                  )}
                  {detail?.hasOlder && (
                    <button
                      className="older-events"
                      aria-busy={detailResult.loadingOlder}
                      disabled={detailResult.loadingOlder}
                      onClick={() => detailResult.loadOlder(beforePrepend)}
                    >
                      <History size={14} />
                      {detailResult.loadingOlder
                        ? t("正在载入更早的消息…", "Loading earlier messages…")
                        : t("载入更早的时间线", "Load earlier timeline")}
                    </button>
                  )}
                  {targetPending && !detail && <p className="timeline timeline-note" role="status">{t("正在打开会话…", "Opening chat…")}</p>}
                  {detail && (
                    <SurfaceBoundary key={editorKey} retry={reload}>
                    <Suspense fallback={<p>…</p>}>
                      <Timeline
                        timelineRef={setTimeline}
                        detail={shownDetail}
                        host={host}
                        refresh={reload}
                        onReceipt={(id) => {
                          setReceipt(id);
                          setHandoff(true);
                        }}
                        onFile={viewFile}
                        onResearch={canActOnTask && !busy && detail.task.id === selected ? selectResearch : undefined}
                        onRestoreDraft={canActOnTask && detail.task.id === selected ? restoreDraft : undefined}
                        onGroup={(id, dispatchId) => setParallelView({ host, groupId: id, dispatchId })}
                        onQuoteAdopted={
                          canActOnTask && detail.task.id === selected
                            ? quoteAdopted
                            : undefined
                        }
                        onReview={canReview
                          ? (event) => setParallelView({ host, mode: "review", sourceEventId: event.id }) : undefined}
                        onFork={canActOnTask ? forkHistory : undefined}
                        onForkWorktree={canActOnTask && !running && !task?.isScratch ? newWorktree : undefined}
                      />
                    </Suspense>
                    </SurfaceBoundary>
                  )}
                  <ErrorLine>{detailResult.error}</ErrorLine>
                </>
              )}
            </div>
            {showJumpBottom && selected && (
              <div className="jump-anchor">
                <button
                  type="button"
                  className="jump-bottom"
                  aria-label={t("回到底部", "Jump to bottom")}
                  title={t("回到底部", "Jump to bottom")}
                  onClick={() => scrollToBottom(true)}
                >
                  <ArrowDown size={14} />
                  <span>{t("回到底部", "Latest")}</span>
                </button>
              </div>
            )}
            {taskLocked ? (
              <div className="replay-note">
                <Shield size={15} />
                <strong>
                  {archived
                    ? t("已归档 · 只读", "Archived · read only")
                    : task?.isReplay ? t("只读演示", "Read-only replay") : t("只读", "Read only")}
                </strong>
                <span>
                  {archived
                    ? t(
                        "从已归档任务中还原后继续。",
                        "Restore from the archive to continue.",
                      )
                    : task?.isReplay
                      ? t("示例对话和文件均为模拟数据。可点开交接单查看详情。", "This example uses synthetic messages and files. Open a handoff receipt for details.")
                      : t("可查看对话、交接回执和文件。", "Explore the conversation, handoff receipts and files.")}
                </span>
              </div>
            ) : (
              <div className="compose-area">
                <div className="composer">
                  {draftRecord.reference && (
                    <div className="draft-reference">
                      <details>
                        <summary><GitBranch size={14} />{t("对话历史摘要", "Chat history summary")}</summary>
                        {draftRecord.reference.summary && <pre>{draftRecord.reference.summary}</pre>}
                      </details>
                      <IconButton icon={X} label={t("移除引用", "Remove reference")} onClick={() => editDraft("reference", null)} />
                    </div>
                  )}
                  {targetPending && <small role="status">{targetMismatch
                    ? t("执行机或项目身份已变化。草稿已保留，请在左栏重新选择目标。", "Host or project identity changed. Your draft is saved; select the destination again.")
                    : t("可继续编辑草稿，连回原任务后即可发送。", "You can edit the draft while the task reconnects.")}</small>}
                  {activeSegment?.previousSessionRetired && canActOnTask && (
                    <p role="status">
                      {t("旧 Codex 会话已清理，任务记录仍可查看。", "The previous Codex session was removed. Your task history is available.")}
                      {" "}<button type="button" className="link" onClick={() => {
                        setReceipt(null);
                        setHandoff({sameAgent:true, target:"codex", branchMode:"new"});
                      }}>{t("用当前 Codex 登录继续", "Continue with your current Codex account")}</button>
                    </p>
                  )}
                  {research && <ResearchMode key={"research:" + editorKey} value={research} select={selectResearch} disabled={busy || !canActOnTask} />}
                  <ComposerInput
                    key={editorKey}
                    research={research}
                    editorKey={editorKey}
                    textRef={textRef}
                    host={host}
                    taskId={selected}
                    cwd={cwd}
                    revision={draftRevision}
                    menu={menu}
                    focusMenu={() => {
                      const panel = menuPanel.current;
                      (panel?.querySelector("button:not(:disabled)") || panel)?.focus({ preventScroll: true });
                    }}
                    onMenu={(next) => {
                      if (next === "files") setRefDir("");
                      if (!next) setMenuQuery("");
                      setMenu(next);
                    }}
                    onMenuQuery={setMenuQuery}
                    onFilled={setHasText}
                    onError={setError}
                    onFiles={receiveAttachments}
                    sendKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        (prefs.sendKey === "enter" || e.metaKey || e.ctrlKey)
                      ) {
                        e.preventDefault();
                        send(
                          (e.metaKey || e.ctrlKey) && prefs.sendKey === "enter"
                            ? prefs.activeBehavior === "queue"
                              ? "steer"
                              : "queue"
                            : undefined,
                        );
                      }
                    }}
                  />
                  <RelayFiles files={relayOptions} selected={relayFiles} agent={providerId} disabled={busy}
                    onChange={(path, include) => editDraft("relayChoices", path
                      ? { ...draftRecord.relayChoices, [path]: include }
                      : Object.fromEntries(relayOptions.map(f => [f.path, false])))} />
                  {activeUploads.map(({ name, sent, total, controller }, index) =>
                    <div className="attachment-uploading" key={index}>
                      <span role="status">{t("正在上传", "Uploading")} {name}</span>
                      <progress value={sent} max={total || 1} />
                      <small>{total ? Math.floor(sent * 100 / total) : 0}%</small>
                      <button className="link" onClick={() => controller.abort()}>{t("取消上传", "Cancel upload")}</button>
                    </div>)}
                  {!!missingUploads.length && <small className="missing-upload" role="alert">
                    {t("标红的附件已失效，请移除或重新添加。", "Remove or reattach the unavailable files.")}
                  </small>}
                  {!!attachments.length && (
                    <div className="attachments">
                      {attachments.map((a) => (
                        <button
                          key={a}
                          className={missingUploads.includes(a) ? "missing-upload" : undefined}
                          title={attachmentLabel(a)}
                          onClick={() =>
                            setAttachments((v) => v.filter((x) => x !== a))
                          }
                        >
                          <File size={12} />
                          <span>{baseName(attachmentLabel(a))}</span>
                          <X size={12} />
                        </button>
                      ))}
                    </div>
                  )}
                  <ComposeControls controls={controls} running={running}
                    modelRecord={chosenModelRecord || (!chosenModel && modelsFor(providerId).find(item => item.isDefault))}
                    menu={menu} agentId={providerId} modelLabel={modelLabel}
                    reasoning={chosenEffort} reasoningLevels={chosenModelRecord?.reasoningEfforts?.length > 1 ? chosenModelRecord.reasoningEfforts : []}
                    onReasoning={(value) => chooseModel(chosenModel, value)}
                    permission={currentPermission} onPermission={choosePermission}
                    env={env} environments={!selected ? environmentResult.value?.environments || [] : []} onEnv={setEnv}
                    disabled={busy || (!!selected && !canActOnTask)}
                    onModelOpen={toggleModel} onAttachMenu={() => setMenu(menu === "attachment" ? null : "attachment")}>
                      <div className="send-group">
                        {running && (
                          <button
                            type="button"
                            className="send stop"
                            aria-label={t("停止当前回合", "Stop turn")}
                            title={t("停止当前回合", "Stop turn")}
                            onClick={stop}
                            disabled={busy}
                          >
                            <Square size={12} />
                          </button>
                        )}
                        {(!running || (hasText && !(pendingModel && !directRetry))) && (
                          <button
                            type="button"
                            className="send"
                            aria-label={t("发送消息", "Send message")}
                            disabled={busy || uploading || !!missingUploads.length || !hasText || !!offline || targetPending || (!directRetry && (staleModel || (pendingModel && running)))}
                            title={
                              running && !researchRequest && !controls.options
                                ? t(
                                    `按住 ${modifierKey} 临时切换排队与引导`,
                                    `Hold ${modifierKey} to switch between queue and steer`,
                                  )
                                : undefined
                            }
                            onClick={(e) =>
                              send(
                                e.metaKey || e.ctrlKey
                                  ? prefs.activeBehavior === "queue"
                                    ? "steer"
                                    : "queue"
                                  : undefined,
                              )
                            }
                          >
                            <ArrowUp size={18} />
                          </button>
                        )}
                      </div>
                  </ComposeControls>
                  {menu === "attachment" && (
                    <div className="compose-menu" ref={menuPanel} tabIndex={-1}>
                      <button onClick={() => { setMenu(null); void receiveAttachments(); }}>
                        <Paperclip size={14} />{t("上传本地文件", "Upload local files")}
                      </button>
                      <button type="button" onClick={() => selectResearch(research ? null : {})}>
                        <FlaskConical size={14}/>{research ? t("退出科研分析", "Exit research mode") : t("科研分析", "Research")}
                      </button>
                      <button onClick={() => setMenu("workspace-attachment")}>
                        <FolderOpen size={14} />{t("附上工作区文件", "Attach a workspace file")}
                      </button>
                      <button onClick={() => { setRefDir(""); setMenu("files"); }}>
                        <AtSign size={14} />{t("引用文件", "Reference file")}
                      </button>
                    </div>
                  )}
                  {menu === "workspace-attachment" && (
                    <div className="compose-menu" ref={menuPanel} tabIndex={-1}>
                      <AttachBrowser
                        host={host}
                        taskId={selected}
                        cwd={task?.cwd || cwd}
                        close={() => { setMenu(null); textRef.current?.focus({ preventScroll: true }); }}
                        onSelect={(p) => {
                          setAttachments((a) => [...new Set([...a, p])]);
                          setMenu(null);
                          textRef.current?.focus({ preventScroll: true });
                        }}
                      />
                    </div>
                  )}
                  {menu === "skills" && (
                    <div className="compose-menu" ref={menuPanel} tabIndex={-1}>
                      <strong>{t("场景与命令", "Profile and commands")}</strong>
                      {(!normalizedQuery || "research".includes(normalizedQuery)) && <button onClick={() => {
                        replaceMenuToken("/", "");
                        selectResearch({});
                      }}><FlaskConical size={14}/>/research</button>}
                      {filteredSkills.map((name) => (
                        <button
                          key={name}
                          onClick={() => replaceMenuToken("/", name + " ")}
                        >
                          <Sparkles size={14} />
                          {name}
                        </button>
                      ))}
                      {selected && canActOnTask && (!normalizedQuery || "handoff".includes(normalizedQuery)) && (
                        <button
                          onClick={() => {
                            setReceipt(null);
                            setHandoff(true);
                            setMenu(null);
                            setMenuQuery("");
                            replaceMenuToken("/", "");
                          }}
                        >
                          <ArrowRightLeft size={14} />
                          /handoff
                        </button>
                      )}
                      {canReview && (!normalizedQuery || "review".includes(normalizedQuery)) && <button onClick={() => {
                        setParallelView({ host, mode: "review" });
                        setMenu(null);
                        setMenuQuery("");
                        replaceMenuToken("/", "");
                      }}><GitBranch size={14} />/review</button>}
                      <button
                        onClick={() => {
                          setSettings("profiles");
                          setMenu(null);
                          setMenuQuery("");
                        }}
                      >
                        <Layers3 size={14} />
                        {t(
                          "查看当前场景说明与技能",
                          "View instructions and skills",
                        )}
                      </button>
                      <button onClick={() => { setMenu(null); setMenuQuery(""); textRef.current?.focus({ preventScroll: true }); }}>
                        {t("关闭", "Close")}
                      </button>
                    </div>
                  )}
                  {menu === "model" && (
                    <div className="compose-menu model-panel" ref={menuPanel}>
                      <ComposeModelPicker providers={providers} browse={browse} chooseProvider={setModelBrowse}
                        models={modelsFor(browse)} model={browse === providerId ? chosenModel : undefined}
                        allowDefault={!selected || browse !== providerId || !chosenModel}
                        onChange={selectNewModel}
                        loading={modelsResult.loading && !modelsFor(browse).length} error={modelsResult.error} />
                      <div className="diagnostics-inline">
                        <small>
                          {modelsResult.value?.status === "error"
                            ? t("刷新失败，显示上次列表", "Refresh failed. Showing previous models.")
                            : modelsResult.value?.status === "checking" && modelsFor(browse).length
                              ? t("正在更新上次的模型列表…", "Refreshing the last model list…")
                              : t("模型目录来自当前执行主机", "Catalog from the selected host")}
                        </small>
                        <button
                          disabled={checkingModels}
                          onClick={diagnoseModel}
                        >
                          {checkingModels
                            ? t("正在核验…", "Checking…")
                            : t("检查模型", "Check models")}
                        </button>
                      </div>
                      <TaskSessionNote sample={sessionCheck.sample} />
                    </div>
                  )}
                  {menu === "files" && (
                    <div className="compose-menu" ref={menuPanel} tabIndex={-1}>
                      <strong>{t("工作区文件", "Workspace files")}</strong>
                      {!referenceFiles.value && !referenceFiles.error && (
                        <p role="status">{referenceFiles.loading
                          ? t("正在读取文件…", "Loading files…")
                          : t("请先选择目录", "Choose a directory first")}</p>
                      )}
                      {referenceFiles.value?.parentPath && refDir && (
                        <button
                          onClick={() =>
                            setRefDir(referenceFiles.value.parentPath)
                          }
                        >
                          <Folder size={13} />
                          ..
                        </button>
                      )}
                      {filteredRefEntries.map((e) => (
                        <button
                          key={e.path}
                          onClick={() => {
                            if (e.kind === "dir") {
                              setRefDir(e.path);
                              setMenuQuery("");
                              return;
                            }
                            replaceMenuToken("@", "@" + e.path + " ");
                          }}
                        >
                          {e.kind === "dir" ? (
                            <Folder size={13} />
                          ) : (
                            <File size={13} />
                          )}{" "}
                          {e.name}
                        </button>
                      ))}
                      {referenceFiles.value && !filteredRefEntries.length && (
                        <small className="search-note">{t("没有匹配的文件", "No matching files")}</small>
                      )}
                      <ErrorLine>{referenceFiles.error}</ErrorLine>
                    </div>
                  )}
                </div>
                <div className="composer-info">
                  {pendingModel ? <span role="status">
                    {staleModel
                      ? t("会话已变化，请重选模型", "Chat changed. Choose a model again.")
                      : running
                        ? t("当前回复结束后可切换", "Switch after the current response finishes.")
                        : activeSegment && (pendingModel.providerId !== activeSegment.providerId || (pendingModel.modelId || "") !== (activeSegment.modelId || ""))
                          ? pendingModel.providerId !== activeSegment.providerId
                            ? t("发送时带上对话历史", "Chat history will carry over")
                            : t("下轮切换模型", "Switching model next turn")
                          : t("下轮更新设置", "Applying settings next turn")}
                    <button type="button" className="link" disabled={busy} onClick={() => { controls.clear(); editDraft("nextModel", null); }}>
                      {t("取消切换", "Discard switch")}
                    </button>
                  </span> : <span />}
                  <span>{prefs.sendKey === "enter" ? enterKey : shortcutLabel(enterKey)}{" "}
                    {running ? effectiveBehavior(prefs.activeBehavior) === "steer" ? t("引导", "steer") : t("排队", "queue") : t("发送", "send")}
                  </span>
                </div>
                <ErrorLine>
                  {error ||
                    offline ||
                    profilesResult.error ||
                    providersResult.error}
                </ErrorLine>
                {(offline || providersResult.error) && (
                  <button className="link" onClick={reload}>
                    <RefreshCw size={13} />
                    {t("重新连接", "Retry connection")}
                  </button>
                )}
                {!selected && !research && !hasText && !draftRecord.reference && starters.length > 0 && (
                  <section className="starters">
                    <h3>{t("从示例开始", "Start with a prompt")}</h3>
                    {starters.map((s, i) => {
                      const I = profileIcons[profileId] || Sparkles;
                      const prompt =
                        typeof s === "string"
                          ? s
                          : t(
                              s.prompt || s.text || s.title,
                              s.promptEn || s.prompt || s.text || s.title,
                            );
                      return (
                        <button
                          key={i}
                          onClick={() => {
                            setDraft(prompt);
                            textRef.current?.focus();
                          }}
                        >
                          <I size={16} />
                          <span>
                            {t(
                              s.title || s.label || prompt,
                              s.titleEn || s.title || s.label || prompt,
                            )}
                          </span>
                          <ArrowRight size={14} />
                        </button>
                      );
                    })}
                  </section>
                )}
              </div>
            )}
          </section>}
          {inspector && (
            <SurfaceBoundary key={"inspector:" + editorKey} retry={reload}>
            <Suspense fallback={null}>
              <Inspector
                key={host + ":" + (task?.id || "pending")}
                host={host}
                task={shownTask}
                artifacts={artifacts}
                tab={tab}
                setTab={setTab}
                path={file}
                setPath={setFile}
                close={() => setInspector(false)}
                tick={dataTick}
                wide={wide}
                toggleWide={() => setWide(!wide)}
                width={inspectorWidth}
                onResize={(value) => {
                  setWide(false);
                  setInspectorWidth(value);
                  safeStore("glint.inspectorWidth", value);
                }}
              />
            </Suspense>
            </SurfaceBoundary>
          )}
        </div>
        {terminalDrawer && !terminalTab && <TerminalArea context={terminalContext} drawer height={terminalHeight}
          onResize={(value) => { setTerminalHeight(value); safeStore("glint.terminalHeight", value); }}
          onClose={() => setTerminalDrawer(false)} />}
      </main>
      {rename !== null && <Modal title={t("重命名会话", "Rename chat")} close={() => setRename(null)}>
        <form className="modal-body form-stack" onSubmit={updateTitle}>
          <Field label={t("会话名称", "Chat name")}><input aria-label={t("会话名称", "Chat name")} autoFocus
            value={rename} onChange={(event) => setRename(event.target.value)} /></Field>
          <ErrorLine>{error}</ErrorLine>
          <button className="primary" disabled={!rename.trim() || busy}>{t("保存", "Save")}</button>
        </form>
      </Modal>}
      {receiptsOpen && detail && <Modal title={t("会话记录", "Chat records")} close={() => setReceiptsOpen(false)}>
        <div className="modal-body">
          <TaskReceipts host={host} detail={detail} readOnly={!canActOnTask} reload={reload}
            recoverDraft={restoreDraft} />
        </div>
      </Modal>}
      {archiveOpen && (
        <ArchiveManager
          hosts={hosts}
          initial={host}
          close={() => setArchiveOpen(false)}
          onChange={(h) => {
            refreshInbox(h);
            if (h === host) setDetailTick((v) => v + 1);
          }}
          openTask={(row) => {
            setArchiveOpen(false);
            openTask(row);
          }}
        />
      )}
      {referenceOpen && detail && (
        <ReferenceTask
          host={host}
          detail={detail}
          initialEvent={referenceOpen.eventId}
          close={() => setReferenceOpen(false)}
          loadOlder={detailResult.loadOlder}
          accept={(r) => {
            const path = detail.task.isScratch ? "" : detail.task.cwd;
            newInProject(host, path, projectPath, { id: r.id, digest: r.digest, summary: r.compiledPrompt });
          }}
        />
      )}
      {overview && (
        <Suspense fallback={null}>
          <HostOverview
            hosts={hosts}
            initial={host}
            initialTasks={tasks}
            close={() => setOverview(false)}
            openTask={openTask}
            openGroup={(h, id) => {
              setOverview(false);
              setParallelView({ host: h, groupId: id });
            }}
          />
        </Suspense>
      )}
      {parallelView && (parallelView.groupId || canActOnTask) && (
        <Suspense fallback={null}>
          <ParallelWork
            key={[parallelView.host, parallelView.groupId || task?.id, parallelView.sourceEventId].join("/")}
            host={parallelView.host}
            detail={parallelView.groupId ? null : detail}
            providers={providers}
            initialMode={parallelView.mode}
            sourceEventId={parallelView.sourceEventId}
            groupId={parallelView.groupId}
            initialDispatchId={parallelView.dispatchId}
            quoteTaskId={parallelView.host === host ? selected : undefined}
            onQuoteAdopted={canActOnTask && detail?.task.id === selected && parallelView.host === host
              ? quoteAdopted : undefined}
            close={() => setParallelView(null)}
            changed={() => refreshInbox(parallelView.host)}
            openTask={openTask}
          />
        </Suspense>
      )}
      {reconcile && task && (
        <Modal
          title={t("核实执行状态", "Reconcile execution")}
          close={() => setReconcile(false)}
        >
          <div className="modal-body">
            <p>
              {t(
                "只有你已亲自核实原助理和子进程停止写入才应继续。这次操作会记录人工裁定，不能证明之前的消息是否送达。",
                "Continue only after verifying that the agent and its subprocesses stopped writing. This records your decision. Earlier delivery remains uncertain.",
              )}
            </p>
            <code>{task.cwd}</code>
            <ErrorLine>{error}</ErrorLine>
          </div>
          <footer className="modal-foot">
            <button onClick={() => setReconcile(false)}>
              {t("取消", "Cancel")}
            </button>
            <button
              onClick={async () => {
                try {
                  await rpc(host, "task.reconcile", {
                    taskId: task.id,
                    expectedSegmentId: task.activeSegmentId,
                    confirmedStopped: true,
                  });
                  setReconcile(false);
                  reload();
                } catch (e) {
                  setError(errText(e));
                }
              }}
            >
              {t("我已核实停止", "I verified it stopped")}
            </button>
          </footer>
        </Modal>
      )}
      {picker && (
        <Modal
          title={addingProject ? t("添加项目", "Add project") : t("选择工作目录", "Choose a folder")}
          close={() => { setPicker(false); setAddingProject(false); }}
        >
          <DirectoryPicker
            host={host}
            start={cwd}
            choose={updateCwd}
            close={() => { setPicker(false); setAddingProject(false); }}
          />
        </Modal>
      )}
      {search && (
        <TaskSearch
          tasks={attentionOnly ? needs : tasks}
          host={host}
          taskId={selected}
          attentionOnly={attentionOnly}
          close={() => {
            setSearch(false);
            setAttentionOnly(false);
          }}
          openTask={openTask}
          openFile={viewFile}
        />
      )}
      {settings && (
        <Suspense fallback={null}>
          <Settings
            initial={settings}
            close={() => setSettings(null)}
            prefs={prefs}
            change={changePrefs}
            hosts={hosts}
            host={host}
            providers={providers}
            profiles={profiles}
            cwd={task?.cwd || cwd}
            task={task}
            onReload={reload}
            notify={notify}
          />
        </Suspense>
      )}
      {handoff && detail && (canActOnTask || (!targetPending && receipt)) && (
        <Suspense fallback={null}>
          <Handoff
            host={host}
            detail={detail}
            providers={providers}
            profiles={profiles}
            initialTarget={handoff?.target}
            initialModel={handoff?.modelId}
            initialEffort={handoff?.reasoningEffort}
            initialBranchMode={handoff?.branchMode}
            resumeDraftId={handoff?.resumeDraftId}
            sameAgent={handoff === "profile" || !!handoff?.sameAgent}
            receiptId={receipt}
            close={() => {
              setHandoff(false);
              setReceipt(null);
            }}
            committed={() => {
              if (pendingModel) editDraft("nextModel", null);
              setHandoff(false);
              setReceipt(null);
              reload();
            }}
          />
        </Suspense>
      )}
      {(toast || saveError) && (
        <div className="toast-stack">
          {toast && (
            <div role="status" className="toast">
              <Check size={15} />
              <span>{toast.text}</span>
              {toast.onAction && (
                <button
                  type="button"
                  className="link toast-action"
                  onClick={() => {
                    const action = toast.onAction;
                    setToast(null);
                    clearTimeout(notifyTimer.current);
                    void action();
                  }}
                >
                  {toast.actionLabel}
                </button>
              )}
            </div>
          )}
          {saveError && (
            <div className="toast toast-error" role="alert">
              <span>{saveError}</span>
              <button type="button" className="icon-button" aria-label={t("关闭", "Close")} onClick={clearSaveError}>
                <X size={14} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
function Root() {
  const [prefs, setPrefs] = useState(() => {
      // Grouping belongs to the execution host. An older window cache must not
      // send its copy back when a user changes an unrelated appearance setting.
      const cached = safeRead("glint.device", {});
      const { nativeGrouping, ...device } = cached || {};
      return { ...defaults, ...device };
    }),
    [saveError, setSaveError] = useState("");
  const userEdited = useRef(false);
  useEffect(() => {
    let live = true;
    rpc("local", "settings.get")
      .then((result) => {
        if (live && !userEdited.current && result.settings)
          setPrefs((p) => ({
            ...p,
            ...Object.fromEntries(
              Object.entries(result.settings).filter(([k]) => k in defaults),
            ),
          }));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    document.documentElement.lang = prefs.language === "en" ? "en" : "zh-CN";
    document.documentElement.dataset.theme = prefs.theme;
    document.documentElement.style.setProperty(
      "--reading-size",
      prefs.fontSize + "px",
    );
  }, [prefs]);
  useEffect(() => bindTheme(prefs.theme), [prefs.theme]);
  function change(value) {
    userEdited.current = true;
    setPrefs(value);
    safeStore("glint.device", value);
    rpc("local", "settings.update", { values: value }).catch((e) =>
      setSaveError(errText(e)),
    );
  }
  return (
    <Locale.Provider value={prefs.language}>
      <Shell prefs={prefs} changePrefs={change} saveError={saveError} clearSaveError={() => setSaveError("")} />
    </Locale.Provider>
  );
}
createRoot(document.getElementById("root")).render(<Root />);
