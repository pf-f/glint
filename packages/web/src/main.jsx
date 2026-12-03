import { subscribeLive, setLive } from "./liveText";
import { TaskReceipts } from "./TaskReceipts";
import ComposerInput from "./ComposerInput";
import NativeHandoff from "./NativeHandoff";
import { CodexGroupingRetry } from "./CodexGrouping";
import TaskTitle from "./TaskTitle";
import ModelPicker, { ReasoningPicker } from "./ModelPicker";
import { modelTarget, isCurrentTarget, canSendModelChange, lastModelSegment } from "./nextTurnModel";
import { TaskSessionNote, useTaskSessionCheck } from "./TaskSessionCheck";
import { Archive, FolderPlus, GitBranch, History } from "lucide-react";
import { ArchiveManager, ReferenceTask } from "./WorkspaceActions";
import { useInbox, useDetail } from "./workbenchData";
import {
  draftKey,
  inspectorView,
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
  Activity,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  File,
  FileText,
  Folder,
  FolderOpen,
  Inbox,
  Layers3,
  MessageSquare,
  Monitor,
  PanelLeft,
  PanelRight,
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
  permissionName,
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
function Shell({ prefs, changePrefs }) {
  const t = useT();
  const [revisions, setRevisions] = useState({}),
    [detailTick, setDetailTick] = useState(0),
    [dataTick, setDataTick] = useState(0),
    [host, setHost] = useState(restored.host ?? "local"),
    [selected, setSelected] = useState(restored.selected ?? null),
    [settings, setSettings] = useState(null),
    [sidebar, setSidebar] = useState(restored.sidebar ?? true),
    [sidebarWidth, setSidebarWidth] = useState(() =>
      safeRead("glint.sidebarWidth", 248),
    ),
    [inspector, setInspector] = useState(restored.inspector ?? false),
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
  const editorKey = draftKey(host, selected, cwd);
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
  const [modelRefresh, setModelRefresh] = useState(0),
    [archiveOpen, setArchiveOpen] = useState(false),
    [referenceOpen, setReferenceOpen] = useState(false),
    [modelQuery, setModelQuery] = useState(""),
    [checkingModels, setCheckingModels] = useState(false),
    [projectOpen, setProjectOpen] = useState(""),
    [picker, setPicker] = useState(false),
    [menu, setMenu] = useState(null),
    [refDir, setRefDir] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [handoff, setHandoff] = useState(false),
    [receipt, setReceipt] = useState(null),
    [toast, setToast] = useState(""),
    [workingOpen, setWorkingOpen] = useState(false),
    [projectLimit, setProjectLimit] = useState(12);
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
  ]);
  const textRef = useRef(null),
    sending = useRef(false),
    notifyTimer = useRef(null),
    scroll = useRef(null),
    followScroll = useRef(true),
    prependAnchor = useRef(null),
    activeRef = useRef({ host, id: selected });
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
    if (menu !== "model" && trigger && document.activeElement === trigger)
      (menuPanel.current.querySelector("button:not(:disabled)") || menuPanel.current).focus({ preventScroll: true });
    const closeOutside = (event) => {
      const path = event.composedPath();
      if (path.includes(menuPanel.current) || (trigger && path.includes(trigger))) return;
      setMenu(null);
    };
    const escape = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      setMenu(null);
      (menu === "directories" ? trigger : textRef.current)?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", escape);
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
  }, []);
  const notify = useCallback((text) => {
    setToast(text);
    clearTimeout(notifyTimer.current);
    notifyTimer.current = setTimeout(() => setToast(""), 3500);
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
    detailResult = useDetail(host, selected, detailTick),
    detail = detailResult.value;
  const task =
    detail?.task || tasks.find((x) => x.hostId === host && x.id === selected);
  const replay = tasks.length === 1 && tasks[0].hostId === host && tasks[0].isReplay ? tasks[0] : null;
  useEffect(() => {
    if (replay && !selected) openTask(replay);
  }, [replay, selected]);
  const scratchLabel = t("无项目聊天", "Chats without a project");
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
  const restoredTarget = useRef(restored.selected ? restored : null);
  const previousLocation = restoredTarget.current;
  const atPreviousTask = previousLocation?.selected === selected && previousLocation?.host === host;
  const targetMismatch = !!(selected && atPreviousTask && detail?.task &&
    ((previousLocation.sourceHostId && detail.task.hostId !== previousLocation.sourceHostId) ||
     (previousLocation.projectCwd && (detail.task.projectCwd || detail.task.cwd) !== previousLocation.projectCwd)));
  const targetPending = !!selected && (targetMismatch || detail?.task.id !== selected || !!detailResult.error);
  useEffect(() => {
    if (selected && (!detail?.task || detail.task.id !== selected || targetMismatch)) return;
    const location = { host, selected, cwd, sourceHostId: detail?.task?.hostId, projectCwd: detail?.task?.projectCwd || detail?.task?.cwd };
    rememberLocation(location);
    saveView({ sourceHostId: location.sourceHostId, projectCwd: location.projectCwd });
  }, [host, selected, cwd, detail?.task?.id, detail?.task?.hostId, detail?.task?.cwd, detail?.task?.projectCwd, targetMismatch]);
  const archived = !!(task?.archived || task?.workspaceArchived);
  const taskLocked = !!(task?.readOnly || archived || detail?.externalNative);
  const canActOnTask = !taskLocked && !targetPending;
  const shownTask = archived ? { ...task, readOnly: true } : task;
  const shownDetail =
    archived && detail ? { ...detail, task: shownTask } : detail;
  const activeSegment = detail?.segments.find((s) => s.id === task?.activeSegmentId);
  const pendingModel = selected ? draftRecord.nextModel : null;
  const staleModel = pendingModel && !isCurrentTarget(pendingModel, task, activeSegment);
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
    const source = [
      event.type === "parallel.worktree_delivered" ? t("子任务交回", "Subtask delivery") :
      evidenceKind === "manual_supervised"
        ? t("人工核对", "Manually reviewed")
        : t("已采纳意见", "Adopted response"),
      providerId ? providerName(providerId) : `${t("成员", "Member")} ${memberId}`,
      modelId,
      event.payload.turnIndex ? t("第 " + event.payload.turnIndex + " 轮", "Round " + event.payload.turnIndex) : null,
      event.payload.outcomeKind === "partial" ? t("部分结果", "Partial result") : null,
      event.payload.materialDigest ? t("材料 ", "Material ") + event.payload.materialDigest.slice(0, 12) : null,
      sourceEventId ? t("来源 ", "Source ") + sourceEventId : null,
    ].filter(Boolean).join(" · ");
    editDraft(
      "text",
      (draft) => `${draft ? draft + "\n\n" : ""}${source}\n${text}`,
      editorKey,
    );
    textRef.current?.focus();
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
  const providerId = task?.providerId || provider,
    profileId = task?.profileId || profile,
    currentProfile = profiles.find((p) => p.id === profileId),
    providerData = providers.find((p) => p.id === providerId);
  const chosenModel = selected ? pendingModel?.modelId || task?.modelId || "" : model;
  const chosenEffort = selected ? pendingModel?.reasoningEffort ?? activeSegment?.reasoningEffort ?? "" : effort;
  function chooseModel(id, level) {
    if (!selected) {
      setModel(id);
      setEffort(level || "");
      return;
    }
    if (!activeSegment || !canActOnTask) return;
    const prior = lastModelSegment(detail.segments, providerId, id, task.cwd, activeSegment);
    const nextLevel = level ?? prior?.reasoningEffort ?? "";
    const unchanged = id === activeSegment.modelId && nextLevel === (activeSegment.reasoningEffort || "");
    editDraft("nextModel", unchanged ? null : modelTarget(task, activeSegment, id, nextLevel));
  }
  const modelsResult = useResource(
    host,
    "provider.listModels",
    { providerId, cwd: task?.cwd || cwd || undefined, cachedOnly: providerId !== "opencode" },
    modelRefresh,
    !!providerId && menu === "model",
  );
  const models = (modelsResult.value?.models || []).filter(
    (m) => providerId !== "opencode" || m.verifiedFree === true,
  );
  const hostSecurity = useResource(
    host,
    "settings.get",
    {},
    dataTick,
    host !== "local" && !selected,
  );
  const currentPermission =
    perm ||
    (host === "local"
      ? prefs.permissionMode
      : hostSecurity.value?.settings?.permissionMode || "workspace_auto");
  const sessionCheck = useTaskSessionCheck(host, task?.cwd || cwd, providerId, chosenModel, task?.permissionMode || currentPermission, !!task?.parallelGroupId);
  const environmentResult = useResource(
    host,
    "env.scan",
    { cwd: task?.cwd || cwd || undefined },
    dataTick,
    !!currentProfile?.environment?.showPicker &&
      !selected &&
      menu === "environments",
  );
  const skillHelp = useResource(
    host,
    "profile.getDetail",
    { profileId },
    dataTick,
    menu === "skills" && !!profileId,
  );
  const effectiveBehavior = (choice) =>
    choice === "steer" && providerData?.capabilities?.steer ? "steer" : "queue";
  useEffect(() => {
    document.title =
      (hostRecord?.label || host) +
      " : " +
      ((task?.isScratch ? scratchLabel : task?.cwd) || projectFolder || scratchLabel);
  }, [hostRecord?.label, host, task?.cwd, task?.isScratch, projectFolder, scratchLabel]);
  const needs = tasks.filter((v) => v.attentionState === "needs_you"),
    working = tasks.filter(
      (v) => v.attentionState === "working" || v.status === "running",
    ),
    attentionTasks = new Set([...needs, ...working]),
    recent = tasks.filter((v) => !v.parallelGroupId && !attentionTasks.has(v));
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
  useEffect(() => {
    if (!toast) return;
    return () => clearTimeout(notifyTimer.current);
  }, [toast]);
  useEffect(() => {
    const pending = new Map();
    const unsubscribe = window.glint?.onEvent(
      ({ hostId, method, params = {} }) => {
        if (method === "terminal.data" || method === "terminal.exit") return;
        const event = params.event || params;
        if (method === "desktop.openTask") {
          openTask({ id: params.taskId, hostId });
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
            (!d.channel || d.channel === "text")
          )
            setLive((s) =>
              Number.isInteger(d.offset)
                ? s.slice(0, d.offset) + (d.delta || d.text || "")
                : s + (d.delta || d.text || ""),
            );
          return;
        }
        if (method === "host.connectionState") {
          setDataTick((x) => x + 1);
          refreshInbox(hostId);
          return;
        }
        if (method !== "events.push") return;
        if (event.type === "task.seen" || event.type === "task.markSeen") {
          if (event.taskId) refreshInbox(hostId, [event.taskId]);
          return;
        }
        if (
          hostId === activeRef.current.host &&
          event.taskId === activeRef.current.id &&
          (event.type === "agent.message" || event.type?.startsWith("segment."))
        )
          setLive("");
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
  useEffect(() => {
    if (detail?.liveDraftText) setLive(detail.liveDraftText);
  }, [detail?.liveDraftText]);
  useEffect(() => {
    if (followScroll.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [detail?.events.length]);
  useEffect(() => {
    let frame;
    const off = subscribeLive(() => {
      if (frame || !followScroll.current) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (followScroll.current && scroll.current)
          scroll.current.scrollTop = scroll.current.scrollHeight;
      });
    });
    return () => {
      off();
      cancelAnimationFrame(frame);
    };
  }, []);
  React.useLayoutEffect(() => {
    const previous = prependAnchor.current,
      el = scroll.current;
    if (
      previous &&
      el &&
      previous.key === editorKey &&
      detail?.events[0]?.seq !== previous.seq
    ) {
      el.scrollTop = previous.top + el.scrollHeight - previous.height;
      prependAnchor.current = null;
    }
  }, [detail?.events, editorKey]);
  function clearContext() {
    restoredTarget.current = null;
    prependAnchor.current = null;
    setSelected(null);
    setReconcile(false);
    setError("");
    setLive("");
    setFile("");
    setTab("files");
    setHandoff(false);
    setReceipt(null);
    setReferenceOpen(false);
    setMenu(null);
    setEnv("");
    setEffort("");
    setModelQuery("");
  }
  function newTask() {
    if (replay) return;
    clearContext();
    if (task?.isScratch) setCwd("");
    setPerm("");
    setAttentionOnly(false);
    setSearch(false);
    setTimeout(() => textRef.current?.focus(), 0);
  }
  function switchHost(id) {
    clearContext();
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
    if (row.hostId === host && row.id === selected) setDetailTick(v => v + 1);
    restoredTarget.current = null;
    clearContext();
    setOverview(false);
    setParallelView(null);
    approvalJump.current = focusApproval
      ? { host: row.hostId, id: row.id }
      : null;
    setHost(row.hostId);
    setSelected(row.id);
    const view = inspectorView(row.hostId, row.id).read();
    if (view) {
      setFile(view.file || "");
      setTab(view.tab || "files");
    }
    setSearch(false);
    setAttentionOnly(false);
    followScroll.current = true;
  }
  useEffect(() => {
    const handler = (e) => {
      if (!e.metaKey && !e.ctrlKey) return;
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch((v) => !v);
      }
      if (e.key.toLowerCase() === "n") {
        e.preventDefault();
        newTask();
      }
      if (e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebar((v) => !v);
      }
      if (e.key === ",") {
        e.preventDefault();
        setSettings("general");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });
  function newInProject(projectHost, path) {
    if (replay) return;
    const info = (hostProjects[projectHost] || []).find((w) => w.cwd === path);
    newTask();
    setHost(projectHost);
    setCwd(path);
    if (info?.defaultProfileId) setProfile(info.defaultProfileId);
    if (info?.defaultProviderId) {
      setProvider(info.defaultProviderId);
      setModel("");
    } else if (projectHost !== host) {
      setProvider("");
      setModel("");
    }
    setEnv(info?.defaultEnvKey || "");
    safeStore("glint.recent." + projectHost, path);
    const directories = safeRead("glint.directories." + projectHost, []);
    if (path)
      safeStore(
        "glint.directories." + projectHost,
        [path, ...directories.filter((v) => v !== path)].slice(0, 8),
      );
  }
  async function archiveTask() {
    if (!task || !canActOnTask || busy) return;
    setBusy(true);
    setError("");
    try {
      await rpc(host, "task.update", { taskId: task.id, archived: true });
      newInProject(host, task.isScratch ? "" : task.cwd);
      refreshInbox(host);
      notify(t("任务已归档", "Task archived"));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  async function diagnoseModel() {
    if (checkingModels || !providerId) return;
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
    if (
      !selected &&
      path !== cwd &&
      !Object.keys(readDraft(draftKey(host, null, path))).length &&
      !draftRecord.reference
    ) {
      writeDraft(draftKey(host, null, path), draftRecord);
      writeDraft(editorKey, {});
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
  async function attach() {
    try {
      if (host !== "local") {
        setMenu(menu === "attachment" ? null : "attachment");
        return;
      }
      const value = await window.glint.pickFile();
      const files =
        typeof value === "string"
          ? [value]
          : Array.isArray(value)
            ? value
            : value?.filePaths || [];
      setAttachments((a) => [...new Set([...a, ...files])]);
    } catch (e) {
      setError(errText(e));
    }
  }
  async function send(override) {
    const draft = textRef.current?.value ?? readDraft(editorKey).text ?? "";
    const persistedText = readDraft(editorKey).text || "";
    if (taskLocked || targetPending || offline) return;
    if (sending.current || !draft.trim()) return;
    if (pendingModel && (staleModel || actionable(task?.status))) {
      setError(staleModel
        ? t("任务或工作段已变化，请重新选择模型。", "The task or segment changed. Select the model again.")
        : t("当前回合结束后可使用待选模型发送。", "Wait for the current turn to finish before sending with the next model."));
      return;
    }
    if (draft.trim() === "/handoff" && selected) {
      setHandoff(true);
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
    sending.current = true;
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
        draftRecord.reference?.digest,
        pendingModel,
        override || prefs.activeBehavior,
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
      const intentKey = "glint.pendingIntent." + editorKey;
      const previous = safeRead(intentKey, null);
      const requestId =
        previous?.fingerprint === fingerprint
          ? previous.id
          : crypto.randomUUID();
      safeStore(intentKey, { id: requestId, fingerprint });
      if (pendingModel) {
        const { handoffDraft: preview } = await rpc(host, "handoff.preparePreview", {
          taskId: selected, expectedSegmentId: activeSegment.id, toProviderId: providerId,
          toModelId: pendingModel.modelId, toReasoningEffort: pendingModel.reasoningEffort,
          branchMode: "auto", userExtraNote: draft.trim(), attachments, requestId,
        });
        if (activeRef.current.editorKey !== editorKey || activeRef.current.taskLocked ||
            activeRef.current.segmentId !== activeSegment.id) return;
        if (["stale", "cancelled"].includes(preview.state)) {
          safeStore(intentKey, null);
          throw Error(t("原预览已失效，请核对选择后重新发送。", "The previous preview expired. Review your choice and send again."));
        }
        if (!canSendModelChange(preview, pendingModel, activeSegment) || attachments.length) {
          setMenu(null);
          setReceipt(null);
          setHandoff({ resumeDraftId: preview.id, quick: { editorKey, persistedText, attachments, pendingModel, intentKey } });
          return;
        }
        await rpc(host, "handoff.confirm", { handoffId: preview.id, digest: preview.digest,
          requestId: "confirm-" + preview.id + "-" + preview.digest });
      } else if (selected) {
        await rpc(host, "task.sendPrompt", {
          taskId: selected,
          hostId: detail.task.hostId,
          expectedSegmentId: task?.activeSegmentId,
          prompt: draft.trim(),
          attachments,
          activeBehavior: effectiveBehavior(override || prefs.activeBehavior),
          requestId,
        });
      } else {
        const result = await rpc(host, "task.create", {
          cwd: projectFolder,
          providerId,
          profileId,
          initialPrompt: draft.trim(),
          referenceId: draftRecord.reference?.id,
          referenceDigest: draftRecord.reference?.digest,
          modelId: model || undefined,
          envKey: env || undefined,
          reasoningEffort: effort || undefined,
          permissionMode: currentPermission,
          attachments,
          requestId,
        });
        if (activeRef.current.editorKey === editorKey)
          setSelected(result.task.id);
      }
      safeStore(intentKey, null);
      const currentDraft = readDraft(editorKey);
      if (
        (currentDraft.text || "") === persistedText &&
        JSON.stringify(currentDraft.nextModel || null) === JSON.stringify(pendingModel || null) &&
        JSON.stringify(currentDraft.attachments || []) ===
          JSON.stringify(attachments)
      )
        writeDraft(editorKey, {});
      else if (pendingModel && JSON.stringify(currentDraft.nextModel) === JSON.stringify(pendingModel))
        writeDraft(editorKey, { ...currentDraft, nextModel: null });
      setDraftRevision((i) => i + 1);
      if (activeRef.current.editorKey === editorKey) {
        setMenu(null);
        setLive("");
        followScroll.current = true;
        setDetailTick((v) => v + 1);
      }
      refreshInbox(host);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }
  async function stop() {
    if (!task || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      await rpc(host, "task.stop", {
        taskId: task.id,
        expectedSegmentId: task.activeSegmentId,
      });
      reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      sending.current = false;
      setBusy(false);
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
    e.currentTarget.setPointerCapture(e.pointerId);
    const el = e.currentTarget;
    el.onpointermove = (event) => {
      const n = Math.max(200, Math.min(340, initial + event.clientX - from));
      setSidebarWidth(n);
      safeStore("glint.sidebarWidth", n);
    };
    el.onpointerup = () => (el.onpointermove = null);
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
        <span className={"state-dot " + (row.attentionState || row.status)} />
        <span>
          <strong>{row.title || baseName(row.cwd)}</strong>
          <small>
            {hosts.find((h) => h.id === row.hostId)?.label || row.hostId} ·{" "}
            {row.attentionReason || providerName(row.providerId)}
            {row.parentTaskId && " · " + baseName(row.cwd)}
          </small>
        </span>
      </button>
      {!!children?.length && (
        <details className="subtask-tree" open={children.some((child) => child.id === selected && child.hostId === host) || undefined}>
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
  const scratchTasks = tasks.filter(row => row.isScratch && !row.parallelGroupId);
  const artifacts = [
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
        ].filter((f) => typeof f === "string" && !!f),
      ),
    ),
  ];
  const starters = (currentProfile?.starters || []).slice(0, 3);
  const running = !!task && actionable(task.status);
  return (
    <div
      className={
        "app " +
        (sidebar ? "with-side " : "") +
        (inspector ? "with-inspector " : "")
      }
      style={{ "--side-width": sidebarWidth + "px" }}
    >
      {sidebar && (
        <aside className="sidebar">
          <div className="brand">
            <GlintMark />
            <span>Glint</span>
            <IconButton
              label={t("收起侧栏", "Hide sidebar")}
              icon={PanelLeft}
              onClick={() => setSidebar(false)}
            />
          </div>
          <button className="new-task" disabled={!!replay} onClick={newTask}>
            <Plus size={17} />
            {t("新建任务", "New task")}
            <kbd>{shortcutLabel("N")}</kbd>
          </button>
          <button
            className="search-link"
            onClick={() => {
              setSearch(true);
            }}
          >
            <Search size={16} />
            {t("搜索任务", "Search tasks")}
            <kbd>{shortcutLabel("K")}</kbd>
          </button>
          <button className="search-link" disabled={!!replay} onClick={() => setOverview(true)}>
            <Activity size={16} />
            {t("任务总览", "Task overview")}
          </button>
          <div className="inbox-title">
            <Inbox size={15} />
            {t("任务收件箱", "Task inbox")}
            <span>{tasks.length}</span>
          </div>
          <div className="inbox-body">
            <div className="project-group" data-scratch-group>
              <div className="project-line">
                <button aria-expanded={projectOpen === "scratch"} onClick={() => setProjectOpen(projectOpen === "scratch" ? "" : "scratch")}>
                  {projectOpen === "scratch" ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <MessageSquare size={14} /><span>{scratchLabel}</span>
                </button>
                {!replay && <IconButton icon={Plus} label={t("新建无项目聊天", "New chat without a project")} onClick={() => newInProject(host, "")} />}
              </div>
              {projectOpen === "scratch" && <div className="project-tasks">
                {sideRows(scratchTasks.filter(row => !row.parentTaskId), true)}
                {!scratchTasks.length && <small>{t("暂无聊天", "No chats yet")}</small>}
              </div>}
            </div>
            {projects.size > 0 && (
              <section className="projects-group">
                <h4 className="group-label">
                  {t("项目目录", "Project folders")}
                </h4>
                {[...projects.values()]
                  .slice(0, projectLimit)
                  .map((project) => (
                    <div className="project-group" key={project.key}>
                      <div className="project-line">
                        <button
                          title={project.hostId + " · " + project.path}
                          aria-expanded={projectOpen === project.key}
                          onClick={() =>
                            setProjectOpen(
                              projectOpen === project.key ? "" : project.key,
                            )
                          }
                        >
                          {projectOpen === project.key ? (
                            <ChevronDown size={12} />
                          ) : (
                            <ChevronRight size={12} />
                          )}
                          <Folder size={14} />
                          <span>
                            {project.info?.displayName ||
                              baseName(project.path) ||
                              project.path}
                            <small>
                              {hosts.find((h) => h.id === project.hostId)
                                ?.label || project.hostId}
                            </small>
                          </span>
                        </button>
                        {!replay && <IconButton
                          icon={Plus}
                          label={
                            t("在此目录新建任务", "New task in folder") +
                            " · " +
                            project.path
                          }
                          onClick={() =>
                            newInProject(project.hostId, project.path)
                          }
                        />}
                      </div>
                      {projectOpen === project.key && (
                        <div className="project-tasks">
                          {sideRows(project.tasks, true)}
                          {!replay && project.info && (
                            <button
                              className="link project-archive"
                              onClick={async () => {
                                try {
                                  await rpc(
                                    project.hostId,
                                    "workspace.update",
                                    {
                                      workspaceId: project.info.id,
                                      archived: true,
                                    },
                                  );
                                  refreshInbox(project.hostId);
                                  setProjectOpen("");
                                } catch (e) {
                                  notify(errText(e));
                                }
                              }}
                            >
                              <Archive size={12} />
                              {t("归档项目", "Archive project")}
                            </button>
                          )}
                          {!project.tasks.length && (
                            <small>
                              {t("此目录尚无任务", "No tasks in this folder")}
                            </small>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                {projects.size > projectLimit && (
                  <button
                    className="link"
                    onClick={() => setProjectLimit((n) => n + 12)}
                  >
                    {t("更多目录", "More folders")}
                  </button>
                )}
              </section>
            )}
            {needs.length > 0 && (
              <>
                <h4 className="group-label">
                  {t("需要你处理", "Needs attention")}
                </h4>
                {sideRows(needs)}
              </>
            )}
            {working.length > 0 && (
              <>
                <button
                  className="group-label"
                  onClick={() => setWorkingOpen(!workingOpen)}
                >
                  {workingOpen ? (
                    <ChevronDown size={13} />
                  ) : (
                    <ChevronRight size={13} />
                  )}{" "}
                  {t("运行中", "Running")} · {working.length}
                </button>
                {workingOpen && sideRows(working)}
              </>
            )}
            {recent.length > 0 && (
              <>
                <h4 className="group-label">{t("最近任务", "Recent tasks")}</h4>
                {sideRows(recent.slice(0, 30), true)}
                {recent.length > 30 && (
                  <button className="link" onClick={() => setSearch(true)}>
                    {t("查看全部任务", "Browse all tasks")}
                  </button>
                )}
              </>
            )}
            {!tasks.length && (
              <div className="empty-inbox">
                <span className="empty-rule" />
                <p>{t("新任务会显示在这里", "New tasks will appear here")}</p>
              </div>
            )}
          </div>
          <div className="sidebar-foot">
            <button onClick={() => setArchiveOpen(true)}>
              <Archive size={16} />
              <span>{t("已归档任务", "Archived tasks")}</span>
            </button>
            <div className="sidebar-shortcuts">
              <button onClick={() => setSettings("profiles")}>
                <Layers3 size={16} />
                {t("场景", "Profiles")}
              </button>
              <button onClick={() => setSettings("providers")}>
                <Bot size={16} />
                {t("助理", "Agents")}
              </button>
            </div>
            <button onClick={() => setSettings("hosts")}>
              <Monitor size={16} />
              <span>{t("工作主机", "Hosts")}</span>
              <i
                className={
                  "state-dot " +
                  (hostRecord?.status === "connected" ? "connected" : "")
                }
              />
            </button>
            <button onClick={() => setSettings("general")}>
              <Settings2 size={16} />
              <span>{t("设置", "Settings")}</span>
              <kbd>{shortcutLabel(",")}</kbd>
            </button>
          </div>
          <div
            className="side-grip"
            role="separator"
            aria-label={t("调整侧栏宽度", "Resize sidebar")}
            onPointerDown={startResize}
          />
        </aside>
      )}
      <main className="workspace">
        <div className="topbar">
          {!sidebar && (
            <IconButton
              icon={PanelLeft}
              label={t("显示侧栏", "Show sidebar")}
              onClick={() => setSidebar(true)}
            />
          )}
          <div className="breadcrumbs">
            <Monitor size={15} />
            <span>{hostRecord?.label || host}</span>
            <ChevronRight size={13} />
            <b title={task?.cwd || cwd}>
              {task?.isScratch ? scratchLabel : baseName(task?.cwd || projectFolder) || scratchLabel}
            </b>
            {selected && (
              <span className="top-provider">
                / {task?.title || providerName(task?.providerId)}
              </span>
            )}
          </div>
          <div className="right">
            {working.length > 0 && (
              <button
                className="attention-count"
                aria-label={t("显示运行中任务", "Show running tasks")}
                onClick={() => {
                  setWorkingOpen(true);
                  setSidebar(true);
                }}
              >
                <span className="state-dot working" />
                {working.length}
              </button>
            )}
            {needs.length > 0 && (
              <button
                className="attention-count"
                onClick={() => {
                  setSearch(true);
                  setAttentionOnly(true);
                }}
              >
                <Activity size={13} />
                {needs.length}
              </button>
            )}
            <IconButton
              icon={PanelRight}
              active={inspector}
              label={t("切换工作区面板", "Toggle workspace panel")}
              onClick={() => setInspector(!inspector)}
            />
          </div>
        </div>
        <div className="center-row">
          <section className={"conversation " + (!selected ? "empty" : "")}>
            {selected && (
              <div className="task-heading">
                <div>
                  <span
                    className={
                      "state-dot " + (task?.attentionState || task?.status)
                    }
                  />
                  {statusName(task?.status, t)}
                  {task?.providerId && (
                    <>
                      <span aria-hidden="true">/</span>
                      {providerName(task.providerId)}
                    </>
                  )}
                </div>
                <TaskTitle key={JSON.stringify([host, selected])} host={host} task={task}
                  editable={canActOnTask && detail?.task.id === selected && !task?.readOnly} reload={reload} />
                {task?.isScratch && host === "local" && window.glint?.revealFile ? (
                  <button className="link" title={task.cwd} onClick={() =>
                    window.glint.revealFile(host, task.id, ".").catch(e => notify(errText(e)))}>
                    <FolderOpen size={14} /> {t("查看聊天文件夹", "Show chat folder")}
                  </button>
                ) : <code title={task?.cwd}>{task?.isScratch ? scratchLabel : baseName(task?.cwd)}</code>}
                {detail && (
                  <div className="task-overview">
                    {!targetPending && detail.groupingStatus?.failed && (
                      <CodexGroupingRetry key={JSON.stringify([host, selected])} host={host} taskId={selected}
                        reload={() => setDetailTick(i => i + 1)} />
                    )}
                    {activeSegment?.vendorSessionId && !archived && !task.readOnly && !targetPending &&
                      <NativeHandoff key={JSON.stringify([host,task.id,activeSegment.id])} host={host} task={task}
                        segment={activeSegment} external={detail.externalNative} reload={reload} />}
                    <span className="overview-stat">
                      <History size={14} />
                      {t("任务时间线", "Task timeline")} ·{" "}
                      {detail.segments.length} {t("段", "segments")}
                    </span>
                    {canActOnTask && (
                      <>
                        {task.parentTaskId && (
                          <button onClick={() => openTask({ id: task.parentTaskId, hostId: host })}>
                            <GitBranch size={14} />
                            {t("回到主任务", "Back to parent task")}
                          </button>
                        )}
                        {!task.parallelGroupId && !task.parentTaskId && <>
                        <button
                          onClick={() =>
                            setParallelView({ host, mode: "review" })
                          }
                        >
                          <GitBranch size={14} />
                          {t("一起评审", "Review together")}
                        </button>
                        <button onClick={() => setParallelView({ host, mode: "worktree" })}>
                          <GitBranch size={14} />
                          {t("分派子任务", "Delegate subtasks")}
                        </button>
                        <button
                          onClick={() =>
                            setParallelView({ host, mode: "write" })
                          }
                        >
                          {t("各自修改", "Make independent changes")}
                        </button>
                        </>}
                      </>
                    )}
                    <button
                      onClick={() => {
                        setInspector(true);
                        setTab("outputs");
                      }}
                    >
                      <FileText size={14} />
                      {t("产物与改动", "Outputs and changes")}
                    </button>
                    {canActOnTask && (
                      <>
                        <button onClick={() => setReferenceOpen({})}>
                          <GitBranch size={14} />
                          {t("引用到新任务", "Reference in new task")}
                        </button>
                        <IconButton
                          icon={Archive}
                          label={t("归档此任务", "Archive this task")}
                          disabled={busy || actionable(task.status)}
                          onClick={archiveTask}
                        />
                      </>
                    )}
                  </div>
                )}
                {canActOnTask &&
                  detail?.handoffs
                    .filter((h) => h.state === "draft_preview")
                    .map((h) => (
                      <button
                        className="resume-preview"
                        key={h.id}
                        onClick={() => {
                          setReceipt(null);
                          setHandoff({ resumeDraftId: h.id });
                        }}
                      >
                        <ArrowRightLeft size={13} />
                        {t("继续交接草稿", "Reopen handoff draft")} ·{" "}
                        {h.digest.slice(0, 8)}
                      </button>
                    ))}
                {artifacts.length > 0 && (
                  <div
                    className="artifact-strip"
                    aria-label={t("相关产物", "Related files")}
                  >
                    {artifacts.slice(0, 4).map((path) => (
                      <button
                        key={path}
                        onClick={() => viewFile(path)}
                        title={path}
                      >
                        <File size={13} />
                        {baseName(path)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div
              className="conversation-scroll"
              ref={scroll}
              onScroll={(e) => {
                const n = e.currentTarget;
                followScroll.current =
                  n.scrollHeight - n.scrollTop - n.clientHeight < 100;
              }}
            >
              {!selected ? (
                <div className="welcome">
                  <div className="welcome-symbol">
                    <GlintMark />
                  </div>
                  <span className="welcome-context">
                    {t("多助理分析台", "Multi-agent workbench")}
                  </span>
                  <h1>{t("开始新的任务", "Start a new task")}</h1>
                  <p>
                    {t(
                      "选择项目目录，或直接开始无项目聊天。每条无项目聊天都有独立的文件夹。",
                      "Choose a project folder or start chatting. Each chat without a project has its own folder.",
                    )}
                  </p>
                  <button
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
                  </button>
                  {host === "local" && <button className="link" onClick={() => { setMenu(null); setPicker(true); }}>
                    {t("输入目录路径…", "Enter folder path…")}
                  </button>}
                  {menu === "directories" && (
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
                  {detail && (
                    <TaskReceipts
                      key={editorKey}
                      host={host}
                      detail={detail}
                      readOnly={!canActOnTask}
                      reload={reload}
                      recoverDraft={(text, files) => {
                        if (text)
                          setDraft((previous) =>
                            previous ? previous + "\n\n" + text : text,
                          );
                        if (files?.length)
                          setAttachments(previous => [...new Set([...previous, ...files.map(file => file.path)])]);
                        textRef.current?.focus();
                      }}
                    />
                  )}
                  {detail?.hasOlder && (
                    <button
                      className="older-events"
                      onClick={() => {
                        followScroll.current = false;
                        const el = scroll.current;
                        if (el)
                          prependAnchor.current = {
                            key: editorKey,
                            height: el.scrollHeight,
                            top: el.scrollTop,
                            seq: detail.events[0]?.seq,
                          };
                        detailResult.loadOlder();
                      }}
                    >
                      <History size={14} />
                      {t("载入更早的时间线", "Load earlier timeline")}
                    </button>
                  )}
                  {detail && (
                    <Suspense fallback={<p>…</p>}>
                      <Timeline
                        detail={shownDetail}
                        host={host}
                        refresh={reload}
                        onReceipt={(id) => {
                          setReceipt(id);
                          setHandoff(true);
                        }}
                        onFile={viewFile}
                        onGroup={(id, dispatchId) => setParallelView({ host, groupId: id, dispatchId })}
                        onQuoteAdopted={
                          canActOnTask && detail.task.id === selected
                            ? quoteAdopted
                            : undefined
                        }
                        onReference={(eventId) => setReferenceOpen({ eventId })}
                        profiles={profiles}
                        onSwitch={(target, modelId, reasoningEffort) => {
                          setReceipt(null);
                          setHandoff({ target, modelId, reasoningEffort });
                        }}
                      />
                    </Suspense>
                  )}
                  <ErrorLine>{detailResult.error}</ErrorLine>
                </>
              )}
            </div>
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
                      <GitBranch size={15} />
                      <span>
                        {t(
                          "已冻结的来源任务引用",
                          "Frozen source-task reference",
                        )}{" "}
                        · {draftRecord.reference.digest.slice(0, 12)}
                      </span>
                      <IconButton
                        icon={X}
                        label={t("移除引用", "Remove reference")}
                        onClick={() => editDraft("reference", null)}
                      />
                    </div>
                  )}
                  <div className="composer-context">
                    {!selected ? (
                      <>
                        <span className="select-pill">
                          <Monitor size={13} />
                          <Select
                            label={t("执行主机", "Execution host")}
                            value={host}
                            onChange={switchHost}
                          >
                            {hosts.map((h) => (
                              <option key={h.id} value={h.id}>
                                {h.label || h.id}
                              </option>
                            ))}
                          </Select>
                        </span>
                        <span className="select-pill">
                          <Layers3 size={13} />
                          <Select
                            label={t("场景", "Profile")}
                            value={profileId}
                            onChange={(v) => {
                              setProfile(v);
                              setTab(
                                profiles.find((p) => p.id === v)
                                  ?.workspaceDefaults?.defaultPanels?.[0] ||
                                  "files",
                              );
                              setEnv("");
                            }}
                          >
                            {profiles.map((p) => (
                              <option value={p.id} key={p.id}>
                                {profileName(p, t)}
                              </option>
                            ))}
                            {!profiles.length && (
                              <option value={profileId}>
                                {t("加载场景", "Loading profiles")}
                              </option>
                            )}
                          </Select>
                        </span>
                      </>
                    ) : (
                      <button
                        className="context-label link"
                        onClick={() => {
                          setReceipt(null);
                          setHandoff("profile");
                        }}
                        title={t(
                          "调整下个工作段的场景与权限",
                          "Configure profile and permissions for the next segment",
                        )}
                      >
                        <Layers3 size={13} />
                        {profileName(currentProfile || { id: profileId }, t)}
                      </button>
                    )}
                    {currentProfile?.environment?.showPicker && !selected && (
                      <span className="select-pill">
                        <TerminalSquare size={13} />
                        <Select
                          onFocus={() => setMenu("environments")}
                          label={t("脚本环境", "Environment")}
                          value={env}
                          onChange={setEnv}
                        >
                          <option value="">
                            {t("环境（可选）", "Environment (optional)")}
                          </option>
                          {(environmentResult.value?.environments || []).map(
                            (e) => (
                              <option key={e.key} value={e.key}>
                                {e.label}
                                {[e.hasPython && "Python", e.hasR && "R"]
                                  .filter(Boolean)
                                  .map((x) => " · " + x)
                                  .join("")}
                              </option>
                            ),
                          )}
                        </Select>
                      </span>
                    )}
                  </div>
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
                  <ComposerInput
                    key={editorKey}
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
                      setMenu(next);
                    }}
                    onFilled={setHasText}
                    onError={setError}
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
                  {!!attachments.length && (
                    <div className="attachments">
                      {attachments.map((a) => (
                        <button
                          key={a}
                          onClick={() =>
                            setAttachments((v) => v.filter((x) => x !== a))
                          }
                        >
                          <File size={12} />
                          {baseName(a)}
                          <X size={12} />
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="compose-bottom">
                    <IconButton
                      icon={Paperclip}
                      data-menu-trigger="attachment" aria-expanded={host === "local" ? undefined : menu === "attachment"}
                      label={t("添加附件", "Attach file")}
                      onClick={attach}
                    />
                    <IconButton
                      icon={AtSign}
                      data-menu-trigger="files" aria-expanded={menu === "files"}
                      label={t("引用文件", "Reference file")}
                      onClick={() => {
                        setRefDir("");
                        setMenu(menu === "files" ? null : "files");
                      }}
                    />
                    <div className="right">
                      {selected && detail && canActOnTask && (
                        <IconButton
                          icon={ArrowRightLeft}
                          label={t("交给另一位", "Handoff to another agent")}
                          onClick={() => {
                            setReceipt(null);
                            setHandoff(true);
                          }}
                        />
                      )}
                      <span className="model-control">
                        <Bot size={15} />
                        {selected ? (
                          <span>{providerName(providerId)}</span>
                        ) : (
                          <Select
                            label={t("选择助理", "Choose agent")}
                            value={providerId}
                            onChange={(v) => {
                              setProvider(v);
                              setModelQuery("");
                              if (v === "opencode") setMenu("model");
                              setModel("");
                              setEffort("");
                            }}
                          >
                            {providers.map((p) => (
                              <option
                                disabled={p.installed === false}
                                key={p.id}
                                value={p.id}
                              >
                                {p.displayName || providerName(p.id)}
                              </option>
                            ))}
                            {!providers.length && (
                              <option value="">
                                {t("选择助理", "Choose agent")}
                              </option>
                            )}
                          </Select>
                        )}
                      </span>
                      <button type="button" className="model-capsule"
                        data-menu-trigger="model"
                        disabled={busy || (!!selected && !canActOnTask)}
                        aria-label={t("模型与思考强度", "Model and reasoning effort")}
                        title={t("选择下一条消息的模型和强度", "Choose the model and effort for your next message")}
                        aria-expanded={menu === "model"}
                        onClick={() => setMenu(menu === "model" ? null : "model")}>
                        {chosenModel || (providerId === "opencode" ? t("选择免费模型", "Choose free model") : t("默认模型", "Provider default"))}
                        {chosenEffort && " · " + chosenEffort}
                      </button>
                      {running && !hasText ? (
                        <button
                          className="send stop"
                          aria-label={t("停止当前回合", "Stop turn")}
                          onClick={stop}
                          disabled={busy}
                        >
                          <Square size={14} />
                        </button>
                      ) : (
                        <button
                          className="send"
                          aria-label={t("发送消息", "Send message")}
                          disabled={busy || !hasText || !!offline || targetPending || !!staleModel || !!(pendingModel && running)}
                          title={
                            running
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
                  </div>
                  {menu === "attachment" && (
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
                      {(skillHelp.value?.skillFiles || []).map((skill) => {
                        const name =
                          typeof skill === "string"
                            ? skill
                            : skill.name || skill.id;
                        return (
                          name && (
                            <button
                              key={name}
                              onClick={() => {
                                setDraft(
                                  (d) =>
                                    d.replace(/\/$/, "") + " " + name + " ",
                                );
                                setMenu(null);
                                textRef.current?.focus();
                              }}
                            >
                              <Sparkles size={14} />
                              {name}
                            </button>
                          )
                        );
                      })}
                      {selected && canActOnTask && (
                        <button
                          onClick={() => {
                            setReceipt(null);
                            setHandoff(true);
                            setMenu(null);
                            setDraft((d) => d.replace(/\/$/, ""));
                          }}
                        >
                          <ArrowRightLeft size={14} />
                          /handoff
                        </button>
                      )}
                      <button
                        onClick={() => {
                          setSettings("profiles");
                          setMenu(null);
                        }}
                      >
                        <Layers3 size={14} />
                        {t(
                          "查看当前场景说明与技能",
                          "View instructions and skills",
                        )}
                      </button>
                      <button onClick={() => { setMenu(null); textRef.current?.focus({ preventScroll: true }); }}>
                        {t("关闭", "Close")}
                      </button>
                    </div>
                  )}
                  {menu === "model" && (
                    <div className="compose-menu model-panel" ref={menuPanel}>
                      <ModelPicker key={providerId} models={models} value={chosenModel}
                        onChange={(id) => chooseModel(id, id === chosenModel ? chosenEffort : undefined)}
                        query={modelQuery} setQuery={setModelQuery}
                        allowDefault={!selected && providerId !== "opencode"} loading={modelsResult.loading} error={modelsResult.error}
                        focusOnMount />
                      <ReasoningPicker modelId={chosenModel} model={models.find((m) => m.id === chosenModel)}
                        value={chosenEffort} onChange={(level) => chooseModel(chosenModel, level)} />
                      {!selected && <Field label={t("权限", "Permissions")}>
                        <Select label={t("权限", "Permissions")} value={currentPermission} onChange={setPerm}>
                          {["read_only", "workspace_auto", "full_access"].map((p) => (
                            <option value={p} key={p}>{permissionName(p, t)}</option>
                          ))}
                        </Select>
                      </Field>}
                      <div className="diagnostics-inline">
                        <small>
                          {modelsResult.value?.sourceNote ||
                            t(
                              "模型目录来自当前执行主机",
                              "Catalog from the selected host",
                            )}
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
                      {selected && <button onClick={() => { setMenu(null); setReceipt(null);
                        setHandoff({ sameAgent: true, modelId: chosenModel, reasoningEffort: chosenEffort }); }}>
                        {t("完整交接设置…", "Full handoff settings…")}
                      </button>}
                    </div>
                  )}
                  {menu === "files" && (
                    <div className="compose-menu" ref={menuPanel} tabIndex={-1}>
                      <strong>{t("工作区文件", "Workspace files")}</strong>
                      {!referenceFiles.value && (
                        <p>{t("请先选择目录", "Choose a directory first")}</p>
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
                      {referenceFiles.value?.entries.map((e) => (
                        <button
                          key={e.path}
                          onClick={() => {
                            if (e.kind === "dir") {
                              setRefDir(e.path);
                              return;
                            }
                            setDraft(
                              (d) =>
                                d.replace(/\s*@$/, "") + " @" + e.path + " ",
                            );
                            setMenu(null);
                            textRef.current?.focus();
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
                      <ErrorLine>{referenceFiles.error}</ErrorLine>
                    </div>
                  )}
                </div>
                {pendingModel && <div className="pending-model" role="status">
                  <span>{staleModel ? t("工作段已变化，请重选", "Segment changed; choose again") :
                    t("下一条将使用", "Next message uses")}</span>
                  <strong>{pendingModel.modelId}{pendingModel.reasoningEffort && " · " + pendingModel.reasoningEffort}</strong>
                  {!staleModel && <span>{running ? t("请等待当前回合结束", "Wait for the current turn") :
                    t("优先续接兼容会话", "Resume a compatible session when available")}</span>}
                  <button className="link" disabled={busy} onClick={() => editDraft("nextModel", null)}>{t("取消切换", "Discard switch")}</button>
                </div>}
                <div className="composer-info">
                  <button
                    className="link"
                    onClick={() => {
                      if (selected) {
                        setReceipt(null);
                        setHandoff("profile");
                      } else setMenu("model");
                    }}
                  >
                    <Shield size={12} />
                    {
                      {
                        workspace_auto: t("工作区权限", "Workspace access"),
                        read_only: t("只读权限", "Read only"),
                        full_access: t("完全权限", "Full access"),
                      }[task?.permissionMode || currentPermission]
                    }
                  </button>
                  <span>
                    {prefs.sendKey === "enter"
                      ? enterKey
                      : shortcutLabel(enterKey)}{" "}
                    {running
                      ? effectiveBehavior(prefs.activeBehavior) === "steer"
                        ? t("引导当前回合", "steer current turn")
                        : t("排队发送", "queue message")
                      : t("发送", "send")}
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
                {!selected && starters.length > 0 && (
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
          </section>
          {inspector && (
            <Suspense fallback={null}>
              <Inspector
                key={host + ":" + (task?.id || "pending")}
                host={host}
                task={shownTask}
                artifacts={artifacts}
                preferredPanels={
                  currentProfile?.workspaceDefaults?.defaultPanels
                }
                tab={tab}
                setTab={setTab}
                path={file}
                setPath={setFile}
                close={() => setInspector(false)}
                tick={dataTick}
                wide={wide}
                toggleWide={() => setWide(!wide)}
              />
            </Suspense>
          )}
        </div>
      </main>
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
            const targetKey = draftKey(host, null, path);
            editDraft("reference", { id: r.id, digest: r.digest }, targetKey);
            newInProject(host, path);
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
            host={parallelView.host}
            detail={parallelView.groupId ? null : detail}
            providers={providers}
            initialMode={parallelView.mode}
            groupId={parallelView.groupId}
            initialDispatchId={parallelView.dispatchId}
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
          title={t("选择工作目录", "Choose a folder")}
          close={() => setPicker(false)}
        >
          <DirectoryPicker
            host={host}
            start={cwd}
            choose={updateCwd}
            close={() => setPicker(false)}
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
            sameAgent={handoff === "profile" || !!handoff?.sameAgent || !!handoff?.quick}
            receiptId={receipt}
            close={() => {
              if (handoff.quick) safeStore(handoff.quick.intentKey, null);
              setHandoff(false);
              setReceipt(null);
            }}
            committed={() => {
              const quick = handoff.quick;
              if (quick) {
                const record = readDraft(quick.editorKey);
                if (JSON.stringify(record.nextModel) === JSON.stringify(quick.pendingModel)) {
                  if ((record.text || "") === quick.persistedText &&
                      JSON.stringify(record.attachments || []) === JSON.stringify(quick.attachments))
                    writeDraft(quick.editorKey, {});
                  else writeDraft(quick.editorKey, { ...record, nextModel: null });
                  setDraftRevision((v) => v + 1);
                }
                safeStore(quick.intentKey, null);
              } else if (pendingModel) editDraft("nextModel", null);
              setHandoff(false);
              setReceipt(null);
              reload();
            }}
          />
        </Suspense>
      )}
      {toast && (
        <div role="status" className="toast">
          <Check size={15} />
          {toast}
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
  useEffect(() => {
    let live = true;
    rpc("local", "settings.get")
      .then((result) => {
        if (live && result.settings)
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
    setPrefs(value);
    safeStore("glint.device", value);
    rpc("local", "settings.update", { values: value }).catch((e) =>
      setSaveError(errText(e)),
    );
  }
  return (
    <Locale.Provider value={prefs.language}>
      <Shell prefs={prefs} changePrefs={change} />
      {saveError && (
        <div className="toast" role="alert">
          {saveError}
          <button onClick={() => setSaveError("")}>×</button>
        </div>
      )}
    </Locale.Provider>
  );
}
createRoot(document.getElementById("root")).render(<Root />);
