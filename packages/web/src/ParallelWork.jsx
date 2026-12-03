import React, { useEffect, useRef, useState } from "react";
import { GitBranch, Plus, X } from "lucide-react";
import {
  ErrorLine,
  Field,
  Modal,
  Select,
  errText,
  providerName,
  rpc,
  statusName,
  useResource,
  useT,
} from "./shared";
import AttachBrowser from "./AttachBrowser";
import ParallelCompare from "./ParallelCompare";
import { outcomeName, deliveryName } from "./TaskReceipts";

function MemberChoice({
  host,
  cwd,
  row,
  onChange,
  providers,
  remove,
  canRemove,
  taskId,
  protection,
  mode,
  probeAvailable,
  worktrees,
}) {
  const t = useT(),
    [rev, setRev] = useState(0),
    [checking, setChecking] = useState(false),
    [error, setError] = useState("");
  const probeParams = {
    taskId, providerId: row.providerId, modelId: row.modelId || undefined,
    mode: mode === "review" ? "review" : "write", protection,
  };
  const capability = useResource(host, "parallel.probe", probeParams, rev, probeAvailable && !!row.providerId);
  const data = useResource(
    host,
    "provider.listModels",
    { providerId: row.providerId, cwd, cachedOnly: row.providerId !== "opencode" },
    rev,
    !!row.providerId,
  );
  const models = (data.value?.models || []).filter(
    (m) => row.providerId !== "opencode" || m.verifiedFree,
  );
  async function check() {
    if (checking) return;
    setChecking(true);
    setError("");
    try {
      await rpc(host, "provider.listModels", {
        providerId: row.providerId,
        cwd,
        forceRefresh: true,
      });
      if (probeAvailable)
        await rpc(host, "parallel.probe", { ...probeParams, forceRefresh: true });
      setRev((n) => n + 1);
    } catch (e) {
      setError(errText(e));
    } finally {
      setChecking(false);
    }
  }
  return (
    <div className="parallel-member-choice">
      {mode === "worktree" && (
        <div className="form-grid">
          <Field label={t("分工名称", "Assignment name")}>
            <input value={row.title || ""} onChange={(event) => onChange({ title: event.target.value })} />
          </Field>
          <Field label={t("工作树", "Worktree")}>
            <Select label={t("工作树", "Worktree")} value={row.worktreeCwd || ""} onChange={(worktreeCwd) => onChange({ worktreeCwd })}>
              <option value="">{t("从当前提交新建工作树", "New worktree from current commit")}</option>
              {worktrees.map((entry) => (
                <option key={entry.cwd} value={entry.cwd} disabled={entry.locked || entry.prunable || !entry.branch}>
                  {entry.branch || t("分离 HEAD", "Detached HEAD")} · {entry.cwd}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      )}
      <div className="form-grid">
        <Field label={t("成员助理", "Member agent")}>
          <Select
            label={t("成员助理", "Member agent")}
            value={row.providerId}
            onChange={(providerId) => onChange({ providerId, modelId: "" })}
          >
            {providers.map((p) => (
              <option key={p.id} value={p.id} disabled={p.installed === false}>
                {p.displayName || providerName(p.id)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("精确模型", "Exact model")}>
          <Select
            label={t("成员模型", "Member model")}
            value={row.modelId}
            onChange={(modelId) => onChange({ modelId })}
          >
            <option value="">{t("选择模型", "Choose model")}</option>
            {row.modelId && !models.some((m) => m.id === row.modelId) && (
              <option value={row.modelId}>
                {row.modelId} · {t("待核验", "Pending check")}
              </option>
            )}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label || m.id}
                {row.providerId === "opencode" && data.value?.status !== "ready"
                  ? " · " + t("待核价", "Price pending")
                  : ""}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {row.providerId !== "antigravity" && (
        <Field label={t("成员分工（可选）", "Member assignment (optional)")}>
          <textarea
            aria-label={t("成员分工", "Member assignment")}
            rows={2}
            value={row.prompt || ""}
            onChange={(e) => onChange({ prompt: e.target.value })}
          />
        </Field>
      )}
      {capability.value && (
        <small role="status">
          {capability.value.state === "ready"
            ? t("所选保护方式已在同卷样例中建立空会话。真实任务需另看交付回执。", "The selected protection opened an empty session on this volume. See the delivery receipt for the actual task.")
            : capability.value.reason || t("助理会话尚未验证", "Provider session not yet verified")}
        </small>
      )}
      <div className="button-row">
        <button disabled={checking} onClick={check}>
          {checking
            ? t("正在检查…", "Checking…")
            : t("检查模型", "Check models")}
        </button>
        {canRemove && (
          <button
            aria-label={t("移除此成员", "Remove member")}
            onClick={remove}
          >
            <X size={14} />
          </button>
        )}
      </div>
      {row.providerId === "antigravity" && (
        <small>
          {t(
            "由你在确认后亲自输入并启动这位成员。",
            "After confirmation, enter and send your own prompt for this member.",
          )}
        </small>
      )}
      <ErrorLine>{error || data.error}</ErrorLine>
    </div>
  );
}

function ReadableResponse({
  body,
  eventId,
  groupId,
  memberId,
  perform,
  pending,
  label,
}) {
  const t = useT(),
    [selection, setSelection] = useState(null);
  function captureSelection(e) {
    const { selectionStart: start, selectionEnd: end } = e.currentTarget;
    setSelection(end > start ? { start, end } : null);
  }
  return (
    <details>
      <summary>{label}</summary>
      <textarea
        readOnly
        aria-label={t("可选摘的原始意见", "Original reply for excerpts")}
        rows={6}
        value={body}
        onSelect={captureSelection}
        onKeyUp={captureSelection}
        onPointerUp={captureSelection}
      />
      <button
        disabled={pending || !selection || !eventId}
        onClick={() =>
          perform("parallel.adopt", {
            groupId,
            memberId,
            eventId,
            excerpt: selection,
          })
        }
      >
        {t("采纳选中的原文", "Adopt selected excerpt")}
        {selection && " · " + (selection.end - selection.start)}
      </button>
    </details>
  );
}

function MemberResult({ member: m, group, host, perform, pending, openTask, capability, initialDispatchId }) {
  const t = useT(),
    [prompt, setPrompt] = useState(""),
    [material, setMaterial] = useState(""),
    [chosenDispatch, setChosenDispatch] = useState(initialDispatchId || ""),
    [followUp, setFollowUp] = useState(""),
    [deliveryNote, setDeliveryNote] = useState(""),
    [deliveryTests, setDeliveryTests] = useState("");
  const completed = m.turns?.filter(turn => turn.terminal) || [];
  const selected = completed.find(turn => turn.dispatchId === chosenDispatch) ?? completed.at(-1);
  const reply = selected || m;
  const target = capability?.parallelTurnResults ? { expectedDispatchId: m.liveActivity?.dispatchId } : {};
  const human = m.providerId === "antigravity";
  const canFollowUp = capability?.singleReviewFollowUp && group.mode === "review" && group.setup === "confirmed"
    && group.members.length === 1 && m.turnCount === 1 && selected && !m.awaitingSeal
    && selected.outcomeKind !== "unknown" && ["completed","partial","sealed","no_output"].includes(m.status);
  const worktree = group.worktrees?.find((item) => item.id === m.id);
  return (
    <article className="parallel-result" data-member-id={m.id}>
      <div className="section-title">
        <strong>
          {providerName(m.providerId)} · {m.modelId}
        </strong>
        <span>{statusName(m.status, t)}</span>
      </div>
      {m.cwd && <code>{m.cwd}</code>}
      {worktree && <p><code>{worktree.branch} · {worktree.head.slice(0, 10)}</code></p>}
      {m.delivery && (
        <details>
          <summary>{m.delivery.integrated ? t("已在主分支历史中", "Commit is in the main branch") : t("已交回", "Delivered")}</summary>
          <pre>{m.delivery.text}</pre>
          {m.delivery.changedPaths?.map((file) => <code key={file}>{file}</code>)}
        </details>
      )}
      {worktree && m.taskId && group.setup === "confirmed" &&
        !["starting", "working", "paused_approval", "status_uncertain", "stopping"].includes(m.status) && (
        <details>
          <summary>{t("交回工作树结果", "Deliver worktree results")}</summary>
          <Field label={t("交回说明", "Delivery notes")}>
            <textarea value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} />
          </Field>
          <Field label={t("测试命令和结果", "Test commands and results")}>
            <textarea value={deliveryTests} onChange={(event) => setDeliveryTests(event.target.value)} />
          </Field>
          <button disabled={pending || !deliveryNote.trim()} onClick={() => perform("parallel.deliverWorktree", {
            groupId: group.id, memberId: m.id, note: deliveryNote.trim(), tests: deliveryTests.trim(),
          })}>{t("交回主任务", "Deliver to parent task")}</button>
        </details>
      )}
      {m.prompt && (
        <details>
          <summary>{t("本成员要求", "Member instructions")}</summary>
          <p>{m.prompt}</p>
        </details>
      )}
      <ErrorLine>{m.errorMessage || m.errorCode}</ErrorLine>
      {m.awaitingSeal && (
        <button
          disabled={pending}
          onClick={() =>
            perform("parallel.stopMember", {
              groupId: group.id,
              memberId: m.id, ...target,
            })
          }
        >
          {t("跳过人工封存", "Skip manual record")}
        </button>
      )}
      {m.turnCount > 1 && <p>{t("最初分工", "Initial assignment")} · {outcomeName(m.initialOutcome, t) || statusName(m.initialOutcome, t)}</p>}
      {completed.length > 1 && (
        <Field label={t("查看哪一轮", "Review round")}>
          <Select label={t("查看哪一轮", "Review round")} value={selected.dispatchId} onChange={setChosenDispatch}>
            {completed.map(turn => <option key={turn.dispatchId} value={turn.dispatchId}>
              {t("第 " + turn.turnIndex + " 轮", "Round " + turn.turnIndex)} · {providerName(turn.providerId)} · {turn.modelId} · {outcomeName(turn.outcomeKind,t)}
            </option>)}
          </Select>
        </Field>
      )}
      {m.liveActivity && m.turnCount > 1 && <small>{t("当前成员", "Current member")} · {providerName(m.liveActivity.providerId)} · {m.liveActivity.modelId} · {statusName(m.liveActivity.status,t)}</small>}
      {selected && <details key={selected.dispatchId}>
        <summary>{t("第 " + selected.turnIndex + " 轮回执", "Round " + selected.turnIndex + " receipt")} · {deliveryName(selected.deliveryState,t)}</summary>
        <p>{t("派发编号", "Dispatch ID")} · <code>{selected.dispatchId}</code></p>
        {selected.vendorSessionId && <p>{t("助理会话", "Provider session")} · <code>{selected.vendorSessionId}</code></p>}
        {selected.vendorTurnId && <p>{t("助理回合", "Provider turn")} · <code>{selected.vendorTurnId}</code></p>}
      </details>}
      {selected?.outcomeKind === "partial" && <p>
        {t("本轮只留下部分结果，引用将保留此状态。", "This reply is partial. Its status will accompany the quote.")}
        {selected.denied && t("有工具请求被拒绝。", "A tool request was denied.")}
        {selected.toolFailure && t("有工具执行失败。", "A tool reported failure.")}
      </p>}
      {selected?.verifiedArtifacts?.map(file => <p key={file.eventId}>
        {file.matchesExpected ? t("文件与预期摘要一致", "File matches expected SHA-256") : t("已独立读取文件", "File read by host")} · {file.path} · <code>{file.sha256}</code>
      </p>)}
      {m.legacyArtifacts?.map(file => <p key={file.eventId}>{t("工作段文件核验，原记录未注明轮次", "File checked in this segment; round unknown")} · {file.path} · <code>{file.sha256}</code></p>)}
      {reply.manualText && (
        <ReadableResponse
          body={reply.manualText}
          eventId={reply.manualEventId}
          groupId={group.id}
          memberId={m.id}
          perform={perform}
          pending={pending}
          label={t("已封存的人工材料", "Recorded reviewed material")}
        />
      )}
      {reply.outputText && (
        <ReadableResponse
          body={reply.outputText}
          eventId={reply.outputEventId}
          groupId={group.id}
          memberId={m.id}
          perform={perform}
          pending={pending}
          label={t("查看成员答复", "Read member reply")}
        />
      )}
      <div className="button-row">
        {m.taskId && (
          <button onClick={() => openTask({ id: m.taskId, hostId: host })}>
            {t("打开成员任务", "Open member task")}
          </button>
        )}
        {reply.manualEventId && (
          <button
            disabled={pending}
            onClick={() =>
              perform("parallel.adopt", {
                groupId: group.id,
                memberId: m.id,
                eventId: reply.manualEventId,
              })
            }
          >
            {t("采纳人工核对的材料", "Adopt reviewed material")}
          </button>
        )}
        {m.status === "failed" && !m.taskId && (
          <button
            disabled={pending}
            onClick={() =>
              perform("parallel.retryMember", {
                groupId: group.id,
                memberId: m.id,
                digest: group.digest,
              })
            }
          >
            {t("重新检查并准备成员", "Retry member setup")}
          </button>
        )}
        {reply.outputEventId && (
          <button
            disabled={pending}
            onClick={() =>
              perform("parallel.adopt", {
                groupId: group.id,
                memberId: m.id,
                eventId: reply.outputEventId,
              })
            }
          >
            {t("采纳这份答复", "Adopt this reply")}
          </button>
        )}
        {[
          "ready",
          "starting",
          "working",
          "paused_approval",
          "status_uncertain",
          "awaiting_manual",
        ].includes(m.status) && (
          <button
            disabled={pending || m.status === "status_uncertain"}
            onClick={() =>
              perform("parallel.stopMember", {
                groupId: group.id,
                memberId: m.id, ...target,
              })
            }
          >
            {t("停止此成员", "Stop this member")}
          </button>
        )}
      </div>
      {canFollowUp && (
        <Field label={t("向同一顾问追问一次", "Ask this reviewer one follow-up")}>
          <small>{t("继续使用第一轮的冻结材料", "Uses the same frozen material")} · <code>{(group.reviewDiff?.digest || group.baselineDigest)?.slice(0, 12)}</code></small>
          <textarea aria-label={t("顾问追问", "Reviewer follow-up")} value={followUp} onChange={e => setFollowUp(e.target.value)} />
          <button disabled={pending || !followUp.trim()} onClick={() => perform("parallel.followUpReview", {
            groupId: group.id, memberId: m.id, digest: group.digest, expectedDispatchId: selected.dispatchId, prompt: followUp.trim(),
          }, () => setFollowUp(""))}>{t("发送第二轮", "Send second round")}</button>
        </Field>
      )}
      {human && m.status === "awaiting_manual" && (
        <Field
          label={t(
            "你给这位助理的要求",
            "Your own instructions for this agent",
          )}
        >
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            aria-label={t("人工要求", "Manually entered prompt")}
          />
          <button
            disabled={pending || !prompt.trim()}
            onClick={() =>
              perform(
                "parallel.startManual",
                { groupId: group.id, memberId: m.id, prompt: prompt.trim() },
                () => setPrompt(""),
              )
            }
          >
            {t("亲自发送并启动", "Send my prompt")}
          </button>
        </Field>
      )}
      {human && m.awaitingSeal && (
        <Field
          label={t(
            "你要封存的人工审阅材料",
            "Material you reviewed and want to keep",
          )}
        >
          <textarea
            value={material}
            onChange={(e) => setMaterial(e.target.value)}
            aria-label={t("人工审阅材料", "Manually reviewed material")}
          />
          <button
            disabled={pending || !material.trim()}
            onClick={() =>
              perform(
                "parallel.sealManual",
                { groupId: group.id, memberId: m.id, text: material.trim(), ...target },
                () => setMaterial(""),
              )
            }
          >
            {t("封存人工材料", "Record reviewed material")}
          </button>
        </Field>
      )}
    </article>
  );
}

export default function ParallelWork({
  host,
  detail,
  providers,
  initialMode,
  initialDispatchId,
  groupId,
  close,
  openTask,
  changed,
}) {
  const t = useT(),
    task = detail?.task,
    [group, setGroup] = useState(null),
    [mode, setMode] = useState(initialMode || "review"),
    [note, setNote] = useState(""),
    [title, setTitle] = useState(""),
    [eventIds, setEvents] = useState([]),
    [attachments, setAttachments] = useState([]),
    [picking, setPicking] = useState(false),
    [compare, setCompare] = useState(false),
    [storageRevision, setStorageRevision] = useState(0),
    [closing, setClosing] = useState(false),
    [busy, setBusy] = useState(false),
    [policy, setPolicy] = useState("strict"),
    [trustedAcknowledged, setTrustedAcknowledged] = useState(false),
    [reviewScope, setReviewScope] = useState("snapshot"),
    [error, setError] = useState(""),
    [tick, setTick] = useState(0);
  const available = providers.filter((p) => p.installed !== false);
  const [members, setMembers] = useState(() =>
    [0, 1].map((i) => ({
      key: crypto.randomUUID(),
      providerId:
        i === 0
          ? task?.providerId || "codex"
          : available.find((p) => p.id !== task?.providerId)?.id || "opencode",
      modelId: i === 0 ? task?.modelId || "" : "",
    })),
  );
  const lock = useRef(false),
    ids = useRef(new Map()),
    identity = groupId || group?.id;
  const caps = useResource(host, "overview.list", { limit: 1 }, 0, true);
  const capability = caps.value?.capabilities;
  const files = useResource(host, "parallel.storage", {groupId: identity},
    [group?.filesState,group?.latestMerge?.type,group?.latestMerge?.mergeId,storageRevision].join("/"),
    !!identity && group?.setup === "closed" && !!group?.filesState && !!capability?.retainedCopies);
  const projectPolicy = useResource(host, "parallel.getProjectPolicy", { taskId: task?.id }, tick,
    !identity && !!task?.id && !!capability?.parallelPolicy);
  const treeData = useResource(host, "workspace.listWorktrees", { taskId: task?.id }, 0,
    !identity && !!task?.id && mode === "worktree" && !!capability?.parallelWorktrees);
  useEffect(() => {
    if (projectPolicy.value) setPolicy(projectPolicy.value.protection);
  }, [projectPolicy.value]);
  const loaded = useResource(
    host,
    "parallel.get",
    { groupId: identity },
    tick,
    !!identity,
  );
  useEffect(() => {
    if (loaded.value?.group) setGroup(loaded.value.group);
  }, [loaded.value]);
  useEffect(() => {
    if (!identity) return;
    const timer = setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, 2800);
    return () => clearInterval(timer);
  }, [identity]);
  async function perform(method, params, onSuccess) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const key = JSON.stringify([method, params]);
    if (!ids.current.has(key)) ids.current.set(key, crypto.randomUUID());
    try {
      const r = await rpc(host, method, {
        ...params,
        requestId: ids.current.get(key),
      });
      if (r.group) setGroup(r.group);
      if (["parallel.undo","parallel.recover","parallel.purgeFiles"].includes(method)) setStorageRevision(n => n + 1);
      onSuccess?.(r);
      setTick((n) => n + 1);
      changed?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const minMembers = mode === "worktree" || mode === "durableCopy" || (mode === "review" && capability?.singleReviewer) ? 1 : 2;
  const can =
    (mode === "worktree"
      ? capability?.parallelWorktrees && treeData.value?.canCreate && policy === "trusted"
      : mode === "durableCopy" ? capability?.durableCopy
      : mode === "write"
      ? capability?.parallelWrite
      : capability?.parallelReview) === true;
  const messages =
    detail?.events.filter(
      (e) =>
        ["user.message", "agent.message"].includes(e.type) &&
        !e.payload?.handoffId &&
        e.payload?.text,
    ) || [];
  const format = (x) =>
    x.strategy === "durableCopy" || x.mode === "durableCopy" ? t("持续工作副本", "Continue in a working copy") :
    x.strategy === "worktree" || x.mode === "worktree"
      ? t("分派子任务", "Delegate subtasks")
      : x.mode === "write"
      ? t("各自修改", "Make independent changes")
      : t("一起评审", "Review together");
  return (
    <Modal
      title={format(group || { mode })}
      close={() => {
        if (!busy) close();
      }}
      wide
    >
      <div className="modal-body form-stack">
        <code className="context-path">
          {host} · {group?.cwd || task?.cwd}
        </code>
        {!identity && (
          <>
            <div className="button-row">
              {["review", ...(capability?.parallelWorktrees ? ["worktree"] : []), "write",
                ...(capability?.durableCopy ? ["durableCopy"] : [])].map((m) => (
                <button
                  key={m}
                  aria-pressed={m === mode}
                  onClick={() => {
                    setMode(m);
                    if (m === "durableCopy") setMembers(rows => rows.slice(0,1));
                  }}
                >
                  {format({ mode: m })}
                </button>
              ))}
            </div>
            {projectPolicy.value && (
              <div className="form-stack">
                <Field label={t("本组目录保护", "Directory protection for this group")}>
                  <Select label={t("本组目录保护", "Directory protection for this group")} value={policy} onChange={setPolicy}>
                    <option value="strict">{t("系统强保护", "System-enforced protection")}</option>
                    <option value="trusted" disabled={projectPolicy.value.protection !== "trusted"}>
                      {t("可信项目普通协作", "Trusted project collaboration")}
                    </option>
                  </Select>
                </Field>
                {projectPolicy.value.locked
                  ? <small>{t("此项目设有目录锁。只能使用系统强保护。", "This project has directory locks and requires system protection.")}</small>
                  : projectPolicy.value.protection === "trusted" ? (
                    <button disabled={busy} onClick={() => perform("parallel.setProjectPolicy", { taskId: task.id, protection: "strict" })}>
                      {t("关闭本项目的普通协作", "Disable trusted collaboration for this project")}
                    </button>
                  ) : (
                    <details>
                      <summary>{t("为这个可信项目开启普通协作", "Enable trusted collaboration for this project")}</summary>
                      <label className="reference-option">
                        <input type="checkbox" checked={trustedAcknowledged} onChange={(event) => setTrustedAcknowledged(event.target.checked)} />
                        {t("我信任这个代码项目。助理各用一个目录，其工具仍可访问我账号能访问的其他文件。", "I trust this project. Agents work in separate directories and their tools retain my account’s file access.")}
                      </label>
                      <button disabled={!trustedAcknowledged || busy} onClick={() => perform("parallel.setProjectPolicy", { taskId: task.id, protection: "trusted" })}>
                        {t("为此项目开启", "Enable for this project")}
                      </button>
                    </details>
                  )}
              </div>
            )}
            {mode === "review" && capability?.parallelReviewDiff && (
              <Field label={t("评审材料", "Review material")}>
                <Select label={t("评审材料", "Review material")} value={reviewScope} onChange={setReviewScope}>
                  <option value="snapshot">{t("当前项目快照", "Current project snapshot")}</option>
                  <option value="latestTurn">{t("只审本轮改动", "Review only the latest turn")}</option>
                </Select>
              </Field>
            )}
            <small>
              {mode === "worktree" ? t("主任务继续管原分支。每项分工在独立工作树进行，完成后交回分支和测试结果。Git 工作树需要本项目开启普通协作。", "The parent stays on its branch. Each assignment uses a separate worktree and delivers its branch and test results. Git worktrees require trusted collaboration.") :
                mode === "durableCopy" ? t("单独复制当前文件夹。在副本内可以继续对话或切换助理，完成后选择要写回的文件。", "Continue or switch agents in this separate folder. Choose which files to apply when ready.") :
                mode === "write"
                ? t(
                    "选择至少两位助理，各自在独立副本修改。比较后由你选择写回项目的内容。",
                    "Choose at least two agents. Each edits a separate copy. You choose which changes to apply.",
                  )
                : minMembers === 1
                  ? t(
                      "只需第二意见时可留一位审阅者。每位助理从同版材料开始，你可将意见带回原任务。",
                      "Invite a single reviewer for a second opinion or several for the same material. Bring their feedback back into the original task.",
                    )
                : t(
                    "成员独立审阅选中的材料，你可以把某份答复采纳到来源任务。",
                    "Members independently review selected material. Adopt individual replies into the source task.",
                  )}
            </small>
            <Field label={t("任务组名称（可选）", "Group title (optional)")}>
              <input
                aria-label={t("任务组名称", "Group title")}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>
            <Field label={t("共同要求", "Shared instructions")}>
              <textarea
                aria-label={t("共同要求", "Shared instructions")}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
            {members.map((r, i) => (
              <MemberChoice
                key={r.key}
                row={r}
                providers={available}
                host={host}
                cwd={task?.cwd}
                taskId={task?.id}
                mode={mode}
                protection={policy}
                probeAvailable={!!capability?.parallelProbe}
                worktrees={(treeData.value?.worktrees || []).filter((entry) => !entry.current)}
                onChange={(patch) =>
                  setMembers((all) =>
                    all.map((v, j) => (i === j ? { ...v, ...patch } : v)),
                  )
                }
                canRemove={members.length > minMembers}
                remove={() =>
                  setMembers((all) => all.filter((v) => v.key !== r.key))
                }
              />
            ))}
            <button
              disabled={mode === "durableCopy" || members.length >= 8}
              onClick={() =>
                setMembers((a) => [
                  ...a,
                  {
                    key: crypto.randomUUID(),
                    providerId: available[0]?.id || "codex",
                    modelId: "",
                  },
                ])
              }
            >
              <Plus size={14} />
              {t("增加成员", "Add member")}
            </button>
            {!!messages.length && (
              <details>
                <summary>
                  {t("选择引用的时间线消息", "Select timeline messages")} ·{" "}
                  {eventIds.length}
                </summary>
                {messages.map((e) => (
                  <label className="reference-option" key={e.id}>
                    <input
                      type="checkbox"
                      checked={eventIds.includes(e.id)}
                      onChange={(v) =>
                        setEvents((old) =>
                          v.target.checked
                            ? [...old, e.id]
                            : old.filter((id) => id !== e.id),
                        )
                      }
                    />
                    <span>{e.payload.text.slice(0, 180)}</span>
                  </label>
                ))}
              </details>
            )}
            <button disabled={mode === "worktree" || (mode === "review" && reviewScope === "latestTurn")} onClick={() => setPicking(!picking)}>
              {t("选择要附上的文件", "Choose files to attach")} ·{" "}
              {attachments.length}
            </button>
            {picking && mode !== "worktree" && reviewScope !== "latestTurn" && (
              <AttachBrowser
                host={host}
                taskId={task?.id}
                cwd={task?.cwd}
                close={() => setPicking(false)}
                onSelect={(f) => {
                  setAttachments((old) => [...new Set([...old, f])]);
                  setPicking(false);
                }}
              />
            )}
            {attachments.map((path) => (
              <button
                className="link"
                key={path}
                onClick={() =>
                  setAttachments((a) => a.filter((v) => v !== path))
                }
              >
                {path} ×
              </button>
            ))}
            {capability && !can && (
              <p role="status">
                {t(
                  "这台执行机暂不支持所选方式。",
                  "This host cannot run the selected mode.",
                )}
              </p>
            )}
          </>
        )}
        {group && (
          <>
            <div className="section-title">
              <h3>{group.title || format(group)}</h3>
              <span>{statusName(group.status, t)}</span>
            </div>
            <p>{group.prompt}</p>
            {group.integration?.conflicts?.length > 0 && <ErrorLine>
              {t("主分支有待处理的合并冲突", "The main branch has merge conflicts")} · {group.integration.conflicts.join("、")}
            </ErrorLine>}
            {group.reviewDiff && <details>
              <summary>{t("冻结的回合差异", "Frozen turn changes")} · <code>{group.reviewDiff.digest}</code></summary>
              {group.reviewDiff.deliveryMode === "inline" && <p>
                {t("随评审发送", "Included in review")} · {group.reviewDiff.bytes} B
                {group.reviewDiff.truncated && <> · {t("容量限制，已截取；原材料摘要", "Excerpt limited by size; original digest")} <code>{group.reviewDiff.sourceDigest}</code></>}
              </p>}
              <pre>{group.reviewDiff.text}</pre>
            </details>}
            <div className="route-summary">
              <span>
                {t("冻结文件数", "Frozen files")} · {group.filesCount ?? "—"} ·{" "}
                {group.bytes ?? "—"} B
              </span>
              {group.baselineDigest && (
                <small>
                  {t("文件基线", "File baseline")} ·{" "}
                  <code>{group.baselineDigest}</code>
                </small>
              )}
              {group.material && (
                <details>
                  <summary>
                    {t("已选消息和附件", "Selected messages and attachments")}
                  </summary>
                  {group.material.events?.map((e) => (
                    <p key={e.id}>{e.text}</p>
                  ))}
                  {group.material.attachments?.map((a) => (
                    <div key={a.path}>
                      <code>
                        {a.path} · {a.sha256}
                      </code>
                    </div>
                  ))}
                </details>
              )}
              {group.excluded?.length > 0 && (
                <details>
                  <summary>
                    {t("已排除的路径", "Excluded paths")} ·{" "}
                    {group.excluded.length}
                  </summary>
                  <pre>
                    {group.excluded
                      .map((v) =>
                        typeof v === "string" ? v : v.path || v.name,
                      )
                      .join("\n")}
                  </pre>
                </details>
              )}
            </div>
            {group.resumeRequired && (
              <button
                disabled={busy}
                onClick={() =>
                  perform("parallel.resume", {
                    groupId: group.id,
                    digest: group.digest,
                  })
                }
              >
                {t("确认继续未派发的成员", "Resume members still waiting")}
              </button>
            )}
            {group.status === "draft" && (
              <small>
                {t(
                  "这是冻结预览，确认后才会启动可自动运行的成员。",
                  "Frozen preview. Confirm to start eligible members.",
                )}{" "}
                <code>{group.digest}</code>
              </small>
            )}
            <div className="parallel-members">
              {" "}
              {group.members?.map((m) => (
                <MemberResult
                  key={m.id}
                  member={m}
                  capability={capability}
                  initialDispatchId={initialDispatchId}
                  group={group}
                  host={host}
                  pending={busy}
                  perform={perform}
                  openTask={openTask}
                />
              ))}
            </div>
            {group.mode === "write" && group.strategy !== "worktree" && group.setup === "confirmed" && (
              <button onClick={() => setCompare((v) => !v)}>
                {t("比较文件修改", "Compare file changes")}
              </button>
            )}
            {!["closed", "preparing"].includes(group.status) && (
              <details
                onToggle={(e) => {
                  if (!e.currentTarget.open) setClosing(false);
                }}
              >
                <summary>{t("关闭任务组", "Close task group")}</summary>
                <label>
                  <input
                    type="checkbox"
                    checked={closing}
                    onChange={(e) => setClosing(e.target.checked)}
                  />
                  {group.strategy === "worktree" ? t("结束任务组，保留各分支和工作树。", "Close the group and keep branches and worktrees.") : group.filesState ? t("结束成员工作，保留副本、对话与撤回记录。", "End member work and retain working copies, conversations and undo records.") : t(
                    "我已核对需要保留的产物，关闭时清理成员工作副本。",
                    "I have kept the outputs I need. Closing removes member working copies.",
                  )}
                </label>
                <button
                  disabled={busy || !closing}
                  onClick={() =>
                    perform("parallel.close", { groupId: group.id }, group.filesState ? () => {setClosing(false); setCompare(false);} : close)
                  }
                >
                  {t("确认关闭任务组", "Confirm close group")}
                </button>
              </details>
            )}
            {group.setup === "closed" && group.filesState && (
              <div className="form-stack">
                <p>{files.value?.state === "released" ? t("副本空间已释放。对话与交接记录已保留。","Working copies were released. Conversation history is retained.")
                  : files.value?.state === "unverified" ? t("副本库存待核实","Working copy inventory needs verification") + " · " + files.value.reason
                  : files.value?.state === "recoveryRequired" ? t("上次文件操作中断，请先核实并恢复。","An interrupted file operation needs recovery.")
                  : files.value?.state === "purging" ? t("释放操作未完成，可继续清理。","Release was interrupted and can be resumed.")
                  : files.value?.state === "retained" ? t("工作副本和撤回记录已保留。","Working copies and undo records are retained.")
                  : t("正在核实副本存储…","Checking stored copies…")}</p>
                {files.error && <ErrorLine>{errText(files.error)}</ErrorLine>}
                {files.value?.state === "recoveryRequired" && <button disabled={busy} onClick={() => perform("parallel.recover",{groupId:group.id})}>{t("核实并恢复文件操作","Check and recover file operations")}</button>}
                {(files.value?.batches || []).map(batch => <button key={batch} disabled={busy} onClick={() => perform("parallel.undo",{groupId:group.id,mergeId:batch})}>
                  {t("撤回文件批次","Undo file batch")} · {batch.slice(-10)}</button>)}
                {["retained","purging"].includes(files.value?.state) && <details>
                  <summary>{t("释放副本空间","Release working copy storage")}</summary>
                  <p>{t("将删除成员工作副本和文件备份。以下批次将失去撤回能力，对话记录保留。","Deletes member copies and file backups. The listed batches will lose undo capability. Conversations are retained.")}</p>
                  <ul>{group.members.filter(m => m.cwd).map(m => <li key={m.id}><code>{m.cwd}</code></li>)}</ul>
                  <p>{files.value.batches.join(" · ") || t("没有可撤回批次","No undoable batches")}</p>
                  <button disabled={busy} onClick={() => perform("parallel.purgeFiles",{groupId:group.id,confirm:true,batches:files.value.batches})}>{t("确认释放空间","Confirm release")}</button>
                </details>}
              </div>
            )}
            {compare && group.setup === "confirmed" && (
              <ParallelCompare
                host={host}
                group={group}
                onReceipt={() => {
                  setTick((n) => n + 1);
                  changed?.();
                }}
              />
            )}
          </>
        )}
        <ErrorLine>{error || loaded.error || caps.error}</ErrorLine>
      </div>
      <footer className="modal-foot">
        <button disabled={busy} onClick={close}>
          {t("关闭", "Close")}
        </button>
        {!identity && (
          <button
            className="primary"
            disabled={
              busy ||
              !can ||
              !note.trim() ||
              members.length < minMembers ||
              members.some((m) => !m.modelId || !m.providerId)
            }
            onClick={() =>
              perform("parallel.prepare", {
                sourceTaskId: task.id,
                mode: ["worktree","durableCopy"].includes(mode) ? "write" : mode,
                ...(["worktree","durableCopy"].includes(mode) ? { strategy: mode } : {}),
                ...(mode === "review" ? { reviewScope } : {}),
                ...(capability?.parallelPolicy ? { protection: policy } : {}),
                title: title.trim() || undefined,
                prompt: note.trim(),
                eventIds,
                attachments: mode === "worktree" || (mode === "review" && reviewScope === "latestTurn") ? [] : attachments,
                members: members.map(({ providerId, modelId, prompt, title: assignmentTitle, worktreeCwd }) => ({
                  prompt:
                    providerId === "antigravity"
                      ? undefined
                      : prompt?.trim() || undefined,
                  providerId,
                  modelId,
                  profileId: task.profileId,
                  ...(mode === "worktree" ? { title: assignmentTitle?.trim() || undefined, worktree: worktreeCwd ? { cwd: worktreeCwd } : {} } : {}),
                })),
              })
            }
          >
            <GitBranch size={15} />
            {t("预览任务组", "Preview group")}
          </button>
        )}
        {group?.status === "draft" && (
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              perform("parallel.confirm", {
                groupId: group.id,
                digest: group.digest,
              })
            }
          >
            {t("确认并启动成员", "Confirm and start members")}
          </button>
        )}
      </footer>
    </Modal>
  );
}
