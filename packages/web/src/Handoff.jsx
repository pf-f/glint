import React, { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  FileText,
  Link as LinkIcon,
  RotateCcw,
  Paperclip,
  X,
} from "lucide-react";
import {
  ErrorLine,
  Field,
  Modal,
  Select,
  errText,
  providerName,
  profileName,
  permissionName,
  rpc,
  useResource,
  useT,
} from "./shared";
import AttachBrowser from "./AttachBrowser";
import ModelPicker, { ReasoningPicker } from "./ModelPicker";
import { lastModelSegment } from "./nextTurnModel";
import { TaskSessionNote, useTaskSessionCheck } from "./TaskSessionCheck";
export default function Handoff({
  host,
  detail,
  providers,
  profiles,
  close,
  committed,
  receiptId,
  resumeDraftId,
  sameAgent,
  initialTarget,
  initialModel,
  initialEffort,
  initialBranchMode,
}) {
  const t = useT(),
    task = detail.task;
  const sourceSegment = detail.segments.find((s) => s.id === task.activeSegmentId);
  function lastModel(provider, wanted) {
    return lastModelSegment(detail.segments, provider, wanted, worktreeCwd || task.cwd,
      { profileId:profile, permissionMode:permission, envKey:env });
  }
  const candidates = providers.filter(
    (p) =>
      resumeDraftId ||
      (sameAgent ? p.id === task.providerId : p.id !== task.providerId),
  );
  const available = candidates.filter((p) => p.installed !== false);
  const [refresh, setRefresh] = useState(0),
    [diagnosing, setDiagnosing] = useState(""),
    [modelQuery, setModelQuery] = useState("");
  const [target, setTarget] = useState(""),
    [profile, setProfile] = useState(task.profileId || profiles[0]?.id || ""),
    [model, setModel] = useState(initialModel ?? (sameAgent ? task.modelId || "" : "")),
    [effort, setEffort] = useState(initialEffort ?? (sameAgent ? sourceSegment?.reasoningEffort : undefined)),
    [note, setNote] = useState(() =>
      t(
        "继续完成任务的下一步，沿用已确认的决定并核对结果。",
        "Continue the next step of this task, follow the agreed decisions and verify the result.",
      ),
    ),
    [draft, setDraft] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [attach, setAttach] = useState([]),
    [references, setReferences] = useState([]),
    [pick, setPick] = useState(null),
    [permission, setPermission] = useState(
      task.permissionMode || "workspace_auto",
    ),
    [env, setEnv] = useState(task.envKey || "");
  const [pickEnvironment, setPickEnvironment] = useState(false);
  const envs = useResource(
    host,
    "env.scan",
    { cwd: task.cwd },
    0,
    !!profiles.find((p) => p.id === profile)?.environment?.showPicker &&
      !draft &&
      !receiptId &&
      !!pickEnvironment,
  );
  useEffect(() => {
    if ((resumeDraftId && !hydrated.current) || target || !candidates.length) return;
    const first = candidates.find((p) => p.id === initialTarget)?.id || available[0]?.id || candidates[0].id;
    setTarget(first);
    if (!sameAgent && !initialModel) {
      const last = lastModel(first);
      setModel(last?.modelId || "");
      setEffort(last?.reasoningEffort);
    }
  }, [available, candidates, target, initialTarget, initialModel, sameAgent, resumeDraftId]);
  const cache = useResource(
    host,
    "provider.listModels",
    { providerId: target, cwd: task.cwd },
    refresh,
    !!target && !receiptId,
  );
  const catalog = cache.value;
  const eligible = (catalog?.models || []).filter(
    (m) => target !== "opencode" || m.verifiedFree === true,
  );
  const [branchMode, setBranchMode] = useState(initialBranchMode || "auto"),
    [branchId, setBranchId] = useState("");
  const [worktreeCwd, setWorktreeCwd] = useState(""),
    [creatingWorktree, setCreatingWorktree] = useState(false),
    [carryPaths, setCarryPaths] = useState([]),
    [worktreePreview, setWorktreePreview] = useState(null);
  const worktrees = useResource(host, "workspace.listWorktrees", { taskId: task.id }, refresh,
    !receiptId && !task.parentTaskId);
  const branches = useResource(
    host,
    "task.branches",
    {
      taskId: task.id,
      toWorktreeCwd: worktreeCwd || undefined,
      providerId: target,
      permissionMode: permission,
      profileId: profile,
      envKey: env,
    },
    refresh,
    !!target && !receiptId,
  );
  const compatibleBranches = (branches.value?.branches || []).filter((b) => {
    const previous = detail.segments.find((seg) => seg.id === b.lastSegmentId);
    if (!previous) return true;
    return (
      (!permission ||
        !previous.permissionMode ||
        previous.permissionMode === permission) &&
      (!profile || !previous.profileId || previous.profileId === profile) &&
      (previous.envKey || "") === (env || "")
    );
  });
  const healthy = compatibleBranches.filter((b) => b.health === "healthy");
  const [stale, setStale] = useState(false);
  const requestIds = useRef(new Map());
  function intent(input) {
    const key = JSON.stringify(input);
    if (!requestIds.current.has(key))
      requestIds.current.set(key, crypto.randomUUID());
    return requestIds.current.get(key);
  }
  function failure(e) {
    const message = errText(e);
    setError(message);
    if (/STALE|重新预览|指纹已失效|原预览.*失效|preview.*stale/i.test(message))
      setStale(true);
  }
  const [previousDraft, setPreviousDraft] = useState(null),
    [editing, setEditing] = useState(false),
    [edited, setEdited] = useState("");
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const sessionCheck = useTaskSessionCheck(host, worktreeCwd || task.cwd, target, model, permission, !!task.parentTaskId || !!task.parallelGroupId);
  async function checkModels() {
    if (diagnosing) return;
    const checking = target;
    setDiagnosing(checking);
    setError("");
    try {
      await sessionCheck.check();
    } catch (e) {
      if (currentTarget.current === checking) setError(errText(e));
    } finally {
      setRefresh((v) => v + 1);
      setDiagnosing("");
    }
  }
  const saved = useResource(
    host,
    "handoff.get",
    { handoffId: resumeDraftId },
    0,
    !!resumeDraftId,
  );
  const hydrated = useRef(false);
  useEffect(() => {
    const item = saved.value?.handoff;
    if (!item || hydrated.current) return;
    hydrated.current = true;
    setTarget(item.toProviderId);
    setModel(item.toModelId || "");
    setEffort(item.launch?.reasoningEffort || "");
    setProfile(item.toProfileId || task.profileId);
    setPermission(item.permissionMode || "workspace_auto");
    setEnv(item.launch?.envKey || "");
    setNote(item.userExtraNote || "");
    setReferences(item.references || []);
    setAttach((item.attachments || []).map((a) => a.path || a.name));
    setBranchMode(item.branch?.mode || "auto");
    setBranchId(item.branch?.id || "");
    setWorktreeCwd(item.worktree?.targetCwd || "");
    setDraft(item);
    if (
      item.state !== "draft_preview" ||
      (task.contentSeq !== undefined && task.contentSeq !== item.sourceSeq)
    ) {
      setStale(true);
      setError(
        t(
          "任务状态或交接单已更新，请重新预览。",
          "The task or handoff has changed. Prepare a fresh preview.",
        ),
      );
    }
  }, [saved.value, task]);
  const receipt = useResource(
    host,
    "handoff.get",
    { handoffId: receiptId },
    0,
    !!receiptId,
  );
  const alive = useRef(true),
    pending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [cancelFailed, setCancelFailed] = useState(false);
  async function cancel() {
    if (pending.current) return;
    const active = draft || previousDraft;
    if (active && !receiptId && !cancelFailed) {
      pending.current = true;
      setBusy(true);
      try {
        await rpc(host, "handoff.cancel", { handoffId: active.id });
      } catch (e) {
        const msg = errText(e);
        if (/ERR_(HOST_DISCONNECTED|HANDOFF_STALE|NOT_FOUND)/.test(msg)) {
          close();
          return;
        }
        setCancelFailed(true);
        failure(e);
        return;
      } finally {
        pending.current = false;
        setBusy(false);
      }
    }
    close();
  }
  async function prepare() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const params = {
        ...(previousDraft
          ? {
              handoffId: previousDraft.id,
              expectedDigest: previousDraft.digest,
            }
          : {}),
        taskId: task.id,
        expectedSegmentId: task.activeSegmentId,
        toWorktreeCwd: worktreeCwd || undefined,
        branchMode,
        branchId: branchMode === "resume" ? branchId : undefined,
        toProviderId: target,
        toProfileId: profile,
        toModelId: model || undefined,
        toReasoningEffort: effort,
        userExtraNote: note || undefined,
        attachments: attach,
        references,
        permissionMode: permission,
        envKey: env || (task.envKey ? "" : undefined),
      };
      const method = previousDraft
        ? "handoff.updatePreview"
        : "handoff.preparePreview";
      const { handoffDraft, digest } = await rpc(host, method, {
        ...params,
        requestId: intent([method, params]),
      });
      setPreviousDraft(null);
      setStale(false);
      if (alive.current)
        setDraft({ ...handoffDraft, digest: digest || handoffDraft.digest });
    } catch (e) {
      failure(e);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function change() {
    if (!draft || pending.current) return;
    setPreviousDraft(draft);
    setDraft(null);
    setError("");
    setEditing(false);
  }
  async function restartPreview() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const old = draft || previousDraft;
      if (old) {
        const { handoff } = await rpc(host, "handoff.get", {
          handoffId: old.id,
        });
        if (handoff.state === "draft_preview")
          await rpc(host, "handoff.cancel", { handoffId: old.id });
      }
      setDraft(null);
      setPreviousDraft(null);
      setStale(false);
      setEditing(false);
      requestIds.current.clear();
    } catch (e) {
      failure(e);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function signEdits() {
    if (!draft || pending.current || !edited.trim()) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await rpc(host, "handoff.updatePreview", {
        handoffId: draft.id,
        expectedDigest: draft.digest,
        editedPrompt: edited,
        requestId: intent([draft.id, draft.digest, edited]),
      });
      setDraft({
        ...r.handoffDraft,
        digest: r.digest || r.handoffDraft.digest,
      });
      setPreviousDraft(null);
      setEditing(false);
    } catch (e) {
      failure(e);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function confirm() {
    if (pending.current || !draft || stale) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await rpc(host, "handoff.confirm", {
        handoffId: draft.id,
        digest: draft.digest,
        requestId: "confirm-" + draft.id + "-" + draft.digest,
      });
      committed();
    } catch (e) {
      failure(e);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function prepareWorktree() {
    const params = { taskId: task.id, carryPaths };
    setBusy(true);
    setError("");
    try {
      const { preview } = await rpc(host, "workspace.prepareWorktree", {
        ...params, requestId: intent(["worktree-preview", params]),
      });
      setWorktreePreview(preview);
    } catch (e) {
      failure(e);
    } finally {
      setBusy(false);
    }
  }
  async function confirmWorktree() {
    setBusy(true);
    setError("");
    try {
      const { worktree } = await rpc(host, "workspace.confirmWorktree", {
        taskId: task.id, previewId: worktreePreview.id, digest: worktreePreview.digest,
        requestId: "worktree-confirm-" + worktreePreview.id,
      });
      setWorktreeCwd(worktree.cwd);
      setBranchId("");
      setBranchMode("auto");
      setWorktreePreview(null);
      setCreatingWorktree(false);
      setRefresh((v) => v + 1);
    } catch (e) {
      failure(e);
    } finally {
      setBusy(false);
    }
  }
  const item = receiptId ? receipt.value?.handoff || receipt.value : draft;
  const origin = detail.segments.find((segment) => segment.id === item?.sourceSegmentId) || sourceSegment;
  const previewText = editing
    ? edited
    : item?.compiledPrompt || item?.prompt || item?.summaryMarkdown || "";
  const contextEstimate = React.useMemo(
    () => ({
      characters: Array.from(previewText).length,
      bytes: new TextEncoder().encode(previewText).length,
      attachmentBytes: (item?.attachments || []).reduce(
        (sum, file) => sum + (file.size || 0),
        0,
      ),
    }),
    [previewText, item?.attachments],
  );

  return (
    <Modal
      title={
        receiptId
          ? t("已记录的交接单", "Recorded handoff")
          : sameAgent
            ? t("调整下个工作段", "Configure next segment")
            : t("助理交接", "Agent handoff")
      }
      close={cancel}
    >
      <div className="modal-body form-stack">
        <div className="transfer-line">
          <span>
            {providerName(
              item?.sourceSegmentId
                ? detail.segments.find((seg) => seg.id === item.sourceSegmentId)
                    ?.providerId
                : task.providerId,
            )}
          </span>
          <ArrowRight size={17} />
          <strong>{providerName(item?.toProviderId || target)}</strong>
        </div>
        <div className="context-path">
          {host} · {task.cwd}
        </div>
        {resumeDraftId && !hydrated.current && !error && (
          <p className="search-note" role="status">{t("正在读取交接草稿…", "Loading handoff draft…")}</p>
        )}
        {!item && !receiptId && (!resumeDraftId || hydrated.current) && (
          <>
            {(worktrees.value?.canSwitch || worktreeCwd) && (
              <Field label={t("在哪个目录继续", "Where to continue")}>
                <Select label={t("在哪个目录继续", "Where to continue")} value={worktreeCwd} onChange={(cwd) => {
                  setWorktreeCwd(cwd);
                  setBranchMode("auto");
                  setBranchId("");
                }}>
                  <option value="">{t("继续使用当前目录", "Keep the current folder")}</option>
                  {worktrees.value.worktrees.filter((tree) => !tree.current && !tree.prunable).map((tree) => (
                    <option key={tree.cwd} value={tree.cwd}>{tree.branch || "HEAD"} · {tree.cwd}</option>
                  ))}
                </Select>
              </Field>
            )}
            {worktrees.value?.canCreate && (
              <details open={creatingWorktree} onToggle={(event) => {
                setCreatingWorktree(event.currentTarget.open);
                if (!event.currentTarget.open) setWorktreePreview(null);
              }}>
                <summary>{t("在新工作树继续", "Continue in a new worktree")}</summary>
                <p>{t("从当前提交新建，可勾选要带走的未提交文件。", "Start from the current commit and choose which uncommitted files to carry.")}</p>
                {worktrees.value.changes?.map((item) => (
                  <label key={item.path} className="reference-option">
                    <input type="checkbox" disabled={!!item.excluded || busy} checked={carryPaths.includes(item.path)}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setCarryPaths((paths) => checked ? [...paths, item.path] : paths.filter((path) => path !== item.path));
                        setWorktreePreview(null);
                      }} />
                    <code>{item.status} · {item.path}</code>
                    {item.excluded && <small>{t("已排除", "Excluded")}</small>}
                  </label>
                ))}
                {worktreePreview ? (
                  <div className="route-summary">
                    <code>{worktreePreview.branch} · {worktreePreview.head}</code>
                    <code>{worktreePreview.targetCwd}</code>
                    <button disabled={busy} onClick={confirmWorktree}>{t("确认创建并选为接手目录", "Create and select this worktree")}</button>
                  </div>
                ) : <button disabled={busy} onClick={prepareWorktree}>{t("预览新工作树", "Preview new worktree")}</button>}
              </details>
            )}
            <div className="form-grid">
              <Field label={t("接手助理", "Receiving agent")}>
                <Select
                  label="Agent"
                  value={target}
                  onChange={(v) => {
                    setTarget(v);
                    const last = lastModel(v);
                    setModel(last?.modelId || "");
                    setEffort(last?.reasoningEffort);
                    setBranchId("");
                    setBranchMode("auto");
                    setModelQuery("");
                    setError("");
                  }}
                >
                  {!candidates.length && (
                    <option value="">
                      {catalog
                        ? t(
                            "当前没有已验证可用的目标",
                            "No verified target available",
                          )
                        : t("读取已有诊断…", "Reading cached diagnostics…")}
                    </option>
                  )}
                  {candidates.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.displayName || providerName(p.id)}
                      {p.installed === false
                        ? " · " + t("未发现", "Not found")
                        : ""}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t("接手场景", "Next profile")}>
                <Select
                  label="Profile"
                  value={profile}
                  onChange={(v) => {
                    setProfile(v);
                    setEnv("");
                  }}
                >
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {profileName(p, t)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <ModelPicker key={target} models={eligible} value={model} query={modelQuery}
              setQuery={setModelQuery} allowDefault={target !== "opencode"} loading={cache.loading} error={cache.error}
              onChange={(id) => {
                if (id === model) return;
                setModel(id);
                setEffort(id ? lastModel(target, id)?.reasoningEffort : undefined);
                setBranchMode("auto");
                setBranchId("");
              }} />
            <ReasoningPicker modelId={model} model={eligible.find((m) => m.id === model)} value={effort}
              onChange={(level) => { setEffort(level); setBranchMode("auto"); setBranchId(""); }} />
            <div className="diagnostics-inline">
              <span role="status">
                {diagnosing === target
                  ? t("正在向助理核验…", "Checking with provider…")
                  : cache.error ? (eligible.length ? t("显示上次加载的模型", "Showing the previous model list") : "")
                  : target === "opencode" && catalog?.status === "stale"
                    ? t(
                        "上次的免费清单已过期，发送前将重新核价。",
                        "Previous free prices expired. The host checks current pricing before sending.",
                      )
                    : catalog?.status === "ready" || eligible.length
                      ? t("已加载官方模型列表", "Provider catalog loaded")
                      : t("尚未核验可用模型", "No verified model list yet")}
              </span>
              <button
                onClick={checkModels}
                disabled={!target || !!diagnosing || busy}
              >
                {t("检查模型", "Check models")}
              </button>
            </div>
            <TaskSessionNote sample={sessionCheck.sample} />
            <Field label={t("接手会话", "Provider session")}>
              <Select
                label={t("接手会话", "Provider session")}
                value={branchMode === "resume" ? branchId : branchMode}
                onChange={(value) => {
                  setBranchMode(
                    ["auto", "new"].includes(value) ? value : "resume",
                  );
                  setBranchId(["auto", "new"].includes(value) ? "" : value);
                }}
              >
                <option value="auto">
                  {t(
                    "自动选择最近可续接会话",
                    "Use the latest available session",
                  )}
                </option>
                <option value="new">
                  {t("新开助理会话", "Start a new provider session")}
                </option>
                {compatibleBranches.map((b) => (
                  <option
                    key={b.id}
                    value={b.id}
                    disabled={!["healthy", "unknown"].includes(b.health)}
                  >
                    {t("继续会话", "Continue session") +
                      " · " +
                      (b.modelId || providerName(target)) +
                      " · " +
                      (detail.segments.find(s => s.id === b.lastSegmentId)?.ordinal ?? new Date(b.createdAt).toLocaleDateString()) +
                      (b.health === "healthy"
                        ? ""
                        : " · " +
                          (b.health === "unknown"
                            ? t("需助理核实", "Needs provider verification")
                            : b.health))}
                  </option>
                ))}
              </Select>
              {branchMode === "auto" && !branches.loading && (
                <small>
                  {healthy.length
                    ? t(
                        "已有兼容会话。预览会列出接手目录和补送内容，助理确认后显示恢复结果。",
                        "A compatible session exists. Preview the directory and new context; resume is confirmed by the provider.",
                      )
                    : t(
                        "当前没有可续接会话，将新开会话。",
                        "No resumable session is available. A new one will start.",
                      )}
                </small>
              )}
              <ErrorLine>{branches.error}</ErrorLine>
            </Field>
            <div className="form-grid">
              <Field label={t("目标权限", "Target permissions")}>
                <Select
                  label="Target permissions"
                  value={permission}
                  onChange={setPermission}
                >
                  {["read_only", "workspace_auto", "full_access"].map((k) => (
                    <option key={k} value={k}>
                      {permissionName(k, t)}
                    </option>
                  ))}
                </Select>
              </Field>
              {profiles.find((p) => p.id === profile)?.environment
                ?.showPicker && (
                <Field label={t("运行环境", "Environment")}>
                  <Select
                    label="Environment"
                    value={env}
                    onFocus={() => setPickEnvironment(true)}
                    onChange={setEnv}
                  >
                    {env &&
                      !envs.value?.environments.some((e) => e.key === env) && (
                        <option value={env}>{env}</option>
                      )}
                    <option value="">{t("默认", "Default")}</option>
                    {envs.value?.environments.map((e) => (
                      <option key={e.key} value={e.key}>
                        {e.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>
            <small>
              {t(
                "最多 32 个附件，每个 50 MiB，合计 100 MiB。文档和大文件保存在执行机上，按路径交给助理。",
                "Up to 32 files, 50 MiB each and 100 MiB total. Documents and large files are shared by path on the execution host.",
              )}
            </small>
            <div className="attachment-action">
              <button onClick={() => setPick("attach")}>
                <Paperclip size={14} />
                {t("附上文件内容", "Attach file contents")}
              </button>
              <button onClick={() => setPick("ref")}>
                <LinkIcon size={14} />
                {t("仅引用路径", "Reference a path")}
              </button>
            </div>
            {pick && (
              <AttachBrowser
                host={host}
                taskId={task.id}
                cwd={task.cwd}
                onSelect={(p) => {
                  const update = pick === "attach" ? setAttach : setReferences;
                  update((list) => [...new Set([...list, p])]);
                  setPick(null);
                }}
                close={() => setPick(null)}
              />
            )}
            {[
              ...attach.map((path) => ({ path, kind: "attach" })),
              ...references.map((path) => ({ path, kind: "ref" })),
            ].map((x) => (
              <button
                key={x.kind + x.path}
                className="link"
                onClick={() => {
                  (x.kind === "attach" ? setAttach : setReferences)((list) =>
                    list.filter((p) => p !== x.path),
                  );
                }}
              >
                {x.kind === "attach" ? (
                  <Paperclip size={13} />
                ) : (
                  <LinkIcon size={13} />
                )}{" "}
                {x.path}
                <X size={12} />
              </button>
            ))}
            <Field
              label={t(
                "给接手者的下一步指令",
                "Next instruction for the receiving agent",
              )}
            >
              <textarea
                rows="3"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
          </>
        )}
        {item && (
          <>
            <section
              className="route-summary"
              aria-label={t("本次交接路线", "Handoff route")}
            >
              <strong>
                {origin?.modelId || providerName(origin?.providerId || task.providerId)} →{" "}
                {item.toModelId ||
                  item.modelId ||
                  providerName(item.toProviderId || target)}
              </strong>
              <span>{t("思考强度", "Reasoning effort")} · {detail.segments.find((s) => s.id === item.sourceSegmentId)?.reasoningEffort ||
                t("默认档位", "Provider default")} → {item.launch?.reasoningEffort || t("默认档位", "Provider default")}</span>
              {item.worktree && (
                <span>
                  <code>{item.worktree.sourceBranch} · {item.worktree.sourceCwd}</code> →{" "}
                  <code>{item.worktree.targetBranch} · {item.worktree.targetCwd}</code>
                </span>
              )}
              <span>
                {permissionName(origin?.permissionMode || task.permissionMode, t)} →{" "}
                {permissionName(item.permissionMode || permission, t)}
              </span>
              <span>
                {item.branch?.mode === "resume"
                  ? t("续接原会话", "Resume native session")
                  : t("新开助理会话", "Start a new native session")}
                {" · "}
                {t("附上文件", "Attached files")}{" "}
                {item.attachments?.length || 0} ·{" "}
                {t("引用路径", "Referenced paths")}{" "}
                {item.references?.length || 0}
              </span>
            </section>
            <h3>
              <FileText size={16} />
              {t("将送达的完整正文", "Exact outgoing message")}
            </h3>
            <small className="context-estimate" role="status">
              {t("本次正文", "Outgoing text")} · {contextEstimate.characters}{" "}
              {t("个字符", "characters")} · UTF-8 {contextEstimate.bytes} B
              {" · "}
              {t("冻结附件", "Frozen attachments")}{" "}
              {contextEstimate.attachmentBytes} B
              {item.branch?.mode === "resume" && (
                <span>
                  {" "}
                  ·{" "}
                  {t(
                    "助理会话保留了先前上下文，长度未知。",
                    "Existing provider history is retained separately; its size is unknown.",
                  )}
                </span>
              )}
            </small>
            {editing ? (
              <Field label={t("编辑交接正文", "Edit handoff message")}>
                <textarea
                  rows={10}
                  value={edited}
                  onChange={(e) => setEdited(e.target.value)}
                />
              </Field>
            ) : (
              <pre className="frozen">
                {item.compiledPrompt || item.prompt || item.summaryMarkdown}
              </pre>
            )}
            {draft && !receiptId && !editing && (
              <button
                onClick={() => {
                  setEditing(true);
                  setEdited(draft.compiledPrompt || "");
                }}
              >
                {t("编辑交接正文", "Edit handoff message")}
              </button>
            )}
            <section className="receipt-meta">
              <h4>
                {t("附件与可读取范围", "Attachments and accessible context")}
              </h4>
              <dl className="receipt-list">
                {[
                  [t("模型", "Model"), item.toModelId || item.modelId],
                  [
                    t("助理会话", "Provider session"),
                    item.branch
                      ? (item.branch.mode === "resume"
                          ? t("续接", "Continue")
                          : t("新开", "New")) +
                        " · " +
                        item.branch.id
                      : undefined,
                  ],
                  [
                    t("上次会话已见事件", "Session previously saw through"),
                    item.branch?.lastSeenSeq ?? "—",
                  ],
                  [
                    t("场景与权限", "Profile and permission"),
                    [item.toProfileId, item.permissionMode]
                      .filter(Boolean)
                      .join(" · "),
                  ],
                  [
                    t("工作目录可读范围", "Readable workspace"),
                    item.visibility?.workspace,
                  ],
                  [
                    t("仅引用路径", "Referenced paths"),
                    item.references?.join("\n") || t("无", "None"),
                  ],
                  [
                    t("历史与额外上下文", "History and other context"),
                    [item.visibility?.history, item.visibility?.providerContext]
                      .filter(Boolean)
                      .join(" "),
                  ],
                  [
                    t("送达状态", "Delivery state"),
                    item.receipt?.state || item.state,
                  ],
                ].map(([key, v]) => (
                  <React.Fragment key={key}>
                    <dt>{key}</dt>
                    <dd>{v || "—"}</dd>
                  </React.Fragment>
                ))}
              </dl>
              {item.fileObservation && <details className="snapshot-file">
                <summary>{t("执行机文件核对", "File observations on the execution host")}</summary>
                <pre>{item.fileObservation.text}</pre>
              </details>}
              {(item.attachments || []).map((a, i) => (
                <details className="snapshot-file" key={i}>
                  <summary>
                    {a.name} · {a.size} B
                    {a.storage === "host_file" && t(" · 执行机文件", " · Host file")}
                  </summary>
                  <code>{a.sha256}</code>
                  <FrozenFile attachment={a} />
                </details>
              ))}
              <small>SHA-256</small>
              <code>{item.digest}</code>
            </section>
          </>
        )}
        <ErrorLine>{error || receipt.error || saved.error}</ErrorLine>
        {stale && !receiptId && (
          <button disabled={busy} onClick={restartPreview}>
            {t(
              "使用最新任务状态重新准备",
              "Prepare from the latest task state",
            )}
          </button>
        )}
      </div>
      {!receiptId &&
        [
          "working",
          "starting",
          "stopping",
          "paused_approval",
          "status_uncertain",
        ].includes(task.status) && (
          <p className="context-path">
            {t(
              "等待当前步结束，或关闭预览并先停止当前运行。",
              "Wait for the active step to finish, or close this preview and stop the current turn.",
            )}
          </p>
        )}
      <footer className="modal-foot">
        <button onClick={cancel} disabled={busy}>
          {cancelFailed
            ? t("直接关闭", "Close anyway")
            : receiptId
              ? t("关闭", "Close")
              : t("取消", "Cancel")}
        </button>
        {draft && !receiptId && !editing && (
          <button disabled={busy} onClick={change}>
            <RotateCcw size={14} />
            {t("重新准备", "Revise")}
          </button>
        )}
        {!receiptId &&
          (editing ? (
            <button
              className="primary"
              onClick={signEdits}
              disabled={
                busy || !edited.trim() || edited === draft.compiledPrompt
              }
            >
              {t("重新冻结并预览", "Freeze revised preview")}
            </button>
          ) : draft ? (
            <button
              className="primary"
              disabled={
                busy ||
                stale ||
                [
                  "working",
                  "starting",
                  "stopping",
                  "paused_approval",
                  "status_uncertain",
                ].includes(task.status)
              }
              title={t(
                "源助理停稳后可确认",
                "Available after the source agent stops",
              )}
              onClick={confirm}
            >
              <Check size={15} />
              {sameAgent
                ? t("确认新工作段", "Confirm next segment")
                : t("确认交接并开始", "Confirm and start")}
            </button>
          ) : (
            <button
              className="primary"
              disabled={
                busy ||
                (resumeDraftId && !hydrated.current) ||
                !target ||
                !note.trim() ||
                (target === "opencode" &&
                  !eligible.some((m) => m.id === model)) ||
                (branchMode === "resume" &&
                  !compatibleBranches.some(
                    (b) =>
                      b.id === branchId &&
                      ["healthy", "unknown"].includes(b.health),
                  ))
              }
              onClick={prepare}
            >
              {t("预览交接内容", "Review handoff")}
              <ArrowRight size={15} />
            </button>
          ))}
      </footer>
    </Modal>
  );
}

function FrozenFile({ attachment }) {
  const t = useT(),
    [open, setOpen] = useState(false);
  if (attachment.storage === "host_file")
    return (
      <p>
        {t(
          "发送前会核对文件指纹。助理仅收到快照路径，需用现有工具和权限在执行机上读取。快照连续 30 天未使用后清理。",
          "Glint verifies the file and sends its path. The assistant needs a tool with permission to read it on this host. Unused snapshots expire after 30 days.",
        )}
      </p>
    );
  if (!open)
    return (
      <button onClick={() => setOpen(true)}>
        {t("查看冻结快照", "View frozen snapshot")}
      </button>
    );
  let text = "";
  try {
    const bytes = Uint8Array.from(atob(attachment.bytesBase64), (x) =>
      x.charCodeAt(0),
    );
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) text = "";
  } catch {}
  return (
    <>
      {text ? (
        <pre className="frozen">{text}</pre>
      ) : (
        <a
          href={
            "data:application/octet-stream;base64," + attachment.bytesBase64
          }
          download={attachment.name}
        >
          {t("保存完整快照", "Save complete snapshot")}
        </a>
      )}
    </>
  );
}
