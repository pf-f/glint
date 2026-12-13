import React, { useEffect, useRef, useState } from "react";
import { CircleCheck, GitBranch, MessageSquareQuote, MessageSquareText, Paperclip, Plus, RefreshCw, X } from "lucide-react";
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
import { localizedError } from "./i18n/errors.js";

import { uploadAttachments } from "./attachmentUpload.js";
import { attachmentLimits, supportedImage } from "../../core/src/attachments.ts";
import { parseAttachmentReference } from "../../protocol/src/attachment-upload.ts";
import "./styles/review.css";

const Markdown = React.lazy(() => import("./Markdown"));

// Match a reply to the request actually sent. A newer queued prompt may be
// interleaved with the same turn and must not become its review context.
function initialMessages(messages, sourceEventId) {
  const target = sourceEventId
    ? messages.find((e) => e.id === sourceEventId)
    : messages.findLast((e) => !e.payload.incomplete);
  if (!target) return [];
  if (target.type === "user.message") return [target.id];
  const user = messages.findLast((e) =>
    e.type === "user.message" && e.seq < target.seq &&
    (!target.payload.dispatchId || target.payload.dispatchId === e.payload.dispatchId));
  return user ? [user.id, target.id] : [target.id];
}

function fileDescription(file) {
  return [file.name, file.mimeType, file.size != null && file.size.toLocaleString() + " B"].filter(Boolean).join(" · ");
}

function ReviewFilePreview({ file, mimeType }) {
  const t = useT(), [url, setUrl] = useState(""), [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!supportedImage(mimeType)) return;
    const source = URL.createObjectURL(new Blob([file.bytes], { type: mimeType }));
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [file, mimeType]);
  if (!supportedImage(mimeType))
    return <pre className="review-quoted">{new TextDecoder().decode(file.bytes)}</pre>;
  const label = expanded ? t("缩小图片", "Reduce image") : t("放大图片", "Enlarge image");
  return url && <button className="review-image-button" aria-expanded={expanded}
    aria-label={label} title={label} onClick={() => setExpanded(!expanded)}>
    <img className="review-image" alt={file.name} src={url} />
  </button>;
}

// Never reconstruct a quote from the visible reply. A host that does not
// return the new receipt still offers its usual timeline action.
function matchingAdoption(event, group, params) {
  if (!event?.id || !Number.isSafeInteger(event.seq) || event.type !== "parallel.adopted" ||
      event.taskId !== group.sourceTaskId || event.hostId !== group.hostId) return;
  const member = group.members.find((m) => m.id === params.memberId);
  if (!member?.taskId || !params.eventId) return;
  const turn = (member.turns || [member]).find((r) =>
    r.outputEventId === params.eventId || r.manualEventId === params.eventId);
  const body = turn?.manualEventId === params.eventId ? turn.manualText : turn?.outputText;
  if (!body) return;
  const { start, end } = params.excerpt || { start: 0, end: body.length };
  const p = event.payload;
  if (p?.groupId === group.id && p.memberId === member.id && p.sourceTaskId === member.taskId &&
      p.dispatchId === turn.dispatchId &&
      p.sourceEventId === params.eventId && p.excerpt?.start === start && p.excerpt.end === end &&
      p.text && p.text === body.slice(start, end)) return event;
}

function MessageSelection({ messages, eventIds, setEvents, required }) {
  const t = useT(), [edit, setEdit] = useState(false);
  const selected = messages.filter((e) => eventIds.includes(e.id));
  const label = (e) => e.type === "user.message" ? t("你", "You")
    : e.payload.incomplete ? t("部分回复", "Partial") : e.author ? providerName(e.author) : t("助理", "Assistant");
  return (
    <div className="review-messages">
      <div className="review-line">
        <strong>{t("已选消息", "Selected messages")} · {selected.length}</strong>
        <button className="link" aria-expanded={edit} onClick={() => setEdit(!edit)}>
          {edit ? t("完成选择", "Done") : t("调整选择", "Edit selection")}
        </button>
      </div>
      {edit ? (
        <div className="review-options">
          {messages.slice().reverse().map((e) => {
            const checked = eventIds.includes(e.id);
            return (
              <label key={e.id}>
                <input type="checkbox" checked={checked} disabled={!checked && eventIds.length >= 100}
                  onChange={() => setEvents((old) => checked ? old.filter((id) => id !== e.id) : [...old, e.id])} />
                <strong>{label(e)}</strong>
                <span>{e.payload.text.slice(0, 240)}{e.payload.text.length > 240 && "…"}</span>
              </label>
            );
          })}
        </div>
      ) : selected.length > 0 && (
        <div className="review-excerpts">
          {selected.map((e) => <div key={e.id}><strong>{label(e)}</strong><span>{e.payload.text}</span></div>)}
        </div>
      )}
      {required && !selected.length && <small role="status">{t("请至少选一条消息。", "Select at least one message.")}</small>}
      {eventIds.length >= 100 && <small>{t("最多选 100 条消息。", "Up to 100 messages.")}</small>}
    </div>
  );
}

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
  preferredModel,
  primary,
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
  const [probe, setProbe] = useState(null);
  const data = useResource(
    host,
    "provider.listModels",
    { providerId: row.providerId, cwd },
    rev,
    !!row.providerId,
  );
  const models = (data.value?.models || []).filter(
    (m) => row.providerId !== "opencode" || m.verifiedFree === true,
  );
  const suggestion = models.find((m) => m.id === preferredModel) || models.find((m) => m.isDefault) || models[0];
  const ready = providers.some((p) => p.id === row.providerId) && !checking && !data.loading && !data.error && !error &&
    (row.providerId !== "opencode" || !data.value?.status || data.value.status === "ready");
  const modelId = row.modelId || (mode === "review" && ready ? suggestion?.id : "") || "";
  const valid = !!modelId && ready && models.some((m) => m.id === modelId);
  useEffect(() => {
    if (row.valid !== valid || row.modelId !== modelId) onChange({ modelId, valid });
  }, [row.valid, row.modelId, valid, modelId, onChange]);
  const capability = probe?.key === JSON.stringify(probeParams) ? probe.value : null;
  const review = mode === "review";
  async function check() {
    if (checking) return;
    setChecking(true);
    setError("");
    setProbe(null);
    try {
      await rpc(host, "provider.listModels", {
        providerId: row.providerId,
        cwd,
        forceRefresh: true,
      });
      if (!review && probeAvailable) {
        const value = await rpc(host, "parallel.probe", { ...probeParams, forceRefresh: true });
        setProbe({ key: JSON.stringify(probeParams), value });
      }
      setRev((n) => n + 1);
    } catch (e) {
      setError(errText(e));
    } finally {
      setChecking(false);
    }
  }
  return (
    <div className={review ? "review-choice" : "parallel-member-choice"}>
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
      <div className={review ? "review-selector" : "form-grid"}>
        <Field label={review ? t("复核助理", "Reviewer") : t("成员助理", "Member agent")}>
          <Select
            label={t("成员助理", "Member agent")}
            value={row.providerId}
            onChange={(providerId) => onChange({ providerId, modelId: "", valid: false, prompt: "" })}
          >
            {!providers.some((p) => p.id === row.providerId) && <option value={row.providerId} disabled>
              {row.providerId ? providerName(row.providerId) + " · " + t("不可用", "Unavailable") : t("请选择助理", "Choose a reviewer")}
            </option>}
            {providers.map((p) => (
              <option key={p.id} value={p.id} disabled={p.installed === false}>
                {p.displayName || providerName(p.id)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={review ? row.providerId === "opencode" ? t("模型 · 仅限免费", "Model · Free only") : t("模型", "Model") : t("精确模型", "Exact model")}>
          <Select
            disabled={!row.providerId}
            label={t("成员模型", "Member model")}
            value={row.modelId}
            onChange={(modelId) => onChange({ modelId, valid: false })}
          >
            <option disabled={review} value="">{data.loading ? t("正在读取模型…", "Loading models…") : t("选择模型", "Choose model")}</option>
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
        {review && <>
          <button disabled={!row.providerId || checking || data.loading} onClick={check}
            aria-label={t("刷新模型", "Refresh models")} title={t("刷新模型", "Refresh models")}>
            <RefreshCw size={14} className={checking ? "spin" : ""} />
          </button>
          {canRemove && <button aria-label={t("移除此成员", "Remove member")} onClick={remove}><X size={14} /></button>}
        </>}
      </div>
      {row.providerId !== "antigravity" && !primary && (
        <Field label={review ? t("单独要求（选填，替代共同要求）", "Individual instructions (overrides shared instructions)") : t("成员分工（可选）", "Member assignment (optional)")}>
          <textarea
            aria-label={t("成员分工", "Member assignment")}
            rows={2}
            value={row.prompt || ""}
            onChange={(e) => onChange({ prompt: e.target.value })}
          />
        </Field>
      )}
      {capability && (
        <small role="status">
          {capability.state === "ready"
            ? t("所选保护方式已在同卷样例中建立空会话。真实任务需另看交付回执。", "The selected protection opened an empty session on this volume. See the delivery receipt for the actual task.")
            : localizedError(capability.errorCode, t) || capability.reason || t("助理会话尚未验证", "Provider session not yet verified")}
        </small>
      )}
      {!review && <div className="button-row">
        <button disabled={checking || !row.providerId} onClick={check}>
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
      </div>}
      {row.providerId && !data.loading && !checking && !error && !data.error && (!ready || !models.length || (modelId && !valid)) &&
        <small role="status">{row.providerId === "opencode"
          ? t("没有可核实的免费模型。请刷新或更换助理。", "No verified free model. Refresh or choose another agent.")
          : t("当前模型不可用，请刷新或重新选择。", "Model unavailable. Refresh or choose another model.")}</small>}
      {row.providerId === "antigravity" && (
        <small>
          {t("Antigravity 需由你亲自发起。确认材料后，请输入要求并点击发送。", "Antigravity requires manual input. After confirming the material, type and send your own prompt.")}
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
  review,
}) {
  const t = useT(),
    [selection, setSelection] = useState(null);
  function captureSelection(e) {
    const { selectionStart: start, selectionEnd: end } = e.currentTarget;
    setSelection(end > start ? { start, end } : null);
  }
  return (
    <>
      {review && <div className="review-reply">
        {label && <strong>{label}</strong>}
        <React.Suspense fallback={<p>{body}</p>}><Markdown text={body} /></React.Suspense>
      </div>}
      <details>
      <summary>{review ? t("摘选原文", "Select an excerpt") : label}</summary>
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
    </>
  );
}

function ReviewerName({ member: { providerId, modelId } }) {
  const model = modelId?.startsWith(providerId + "/") ? modelId.slice(providerId.length + 1) : modelId;
  return <strong className="reviewer-name" title={modelId}>
    <span className="review-dot" style={{ background: "var(--agent-" + providerId + ")" }} />
    {providerName(providerId)}
    {model && <span> · {model}</span>}
  </strong>;
}

// A follow-up depends on the prior session. Never replay it as a new first turn,
// or infer non-delivery from a missing reply or an uncertain provider state.
function canReplaceReviewer(group, member, capability) {
  if (!capability?.reviewReplacement || !capability.singleReviewer || !capability.parallelReview || group.mode !== "review" ||
      group.setup !== "confirmed" || member.status !== "failed" || member.awaitingSeal ||
      ["unknown", "status_uncertain"].includes(group.status)) return false;
  if (group.reviewScope === "conversation" && (!capability.conversationReview ||
      (group.material?.attachments?.length && !capability.conversationReviewAttachment))) return false;
  if (group.reviewScope === "latestTurn" && !capability.parallelReviewDiff) return false;
  if (!member.taskId) return member.turnCount === 0 && !member.dispatchId;
  const first = member.turns?.[0];
  return member.turnCount === 1 && first?.terminal && first.dispatchId === member.dispatchId &&
    first.outcomeKind === "failed" && first.deliveryState === "rejected";
}

function reviewQuestion(group, member) {
  const diff = group.reviewDiff;
  const prompt = member.prompt || group.prompt;
  if (!diff || !member.taskId) return prompt;
  // The host stores the compiled prompt after binding. Do not attach the
  // frozen diff a second time when the replacement is prepared.
  const suffix = diff.deliveryMode === "inline"
    ? "\n\n以下是用户确认的冻结评审材料（UTF-8，SHA-256 " + diff.digest + "）。\n\n" + diff.text
    : "\n\n请仅审阅此目录的 review.diff。材料摘要：" + diff.digest + "。";
  return prompt.endsWith(suffix) ? prompt.slice(0, -suffix.length) : prompt;
}

function sameReviewRequest({ original, question, row }, next) {
  // The reference digest includes the source sequence. Re-preparing after a
  // failure advances that sequence even when all selected material is identical.
  const material = (group) => JSON.stringify([
    group.material?.events?.map(e => [e.id, e.type, e.seq, e.text]) || [],
    group.material?.attachments?.map(a => [a.path, a.name, a.size, a.mimeType, a.sha256]) || [],
  ]);
  if (next.id === original.id || next.mode !== "review" || next.sourceTaskId !== original.sourceTaskId ||
      next.hostId !== original.hostId || next.reviewScope !== original.reviewScope ||
      next.protection !== original.protection || next.prompt !== question ||
      next.members.length !== 1 || next.members[0].providerId !== row.providerId ||
      next.members[0].modelId !== row.modelId || next.members[0].prompt !== question ||
      material(original) !== material(next)) return false;
  if (original.reviewScope === "conversation") return true;
  if (original.reviewScope === "latestTurn") return !!original.reviewDiff?.digest &&
    original.reviewDiff.digest === next.reviewDiff?.digest &&
    original.reviewDiff.sourceDigest === next.reviewDiff?.sourceDigest;
  return !!original.baselineDigest && original.baselineDigest === next.baselineDigest;
}

function MemberResult({ member: m, group, host, perform, pending, openTask, capability, initialDispatchId, clearNotice, adoptedReplies, changeReviewer }) {
  const t = useT(),
    [prompt, setPrompt] = useState(""),
    [material, setMaterial] = useState(""),
    [chosenDispatch, setChosenDispatch] = useState(initialDispatchId || ""),
    [followUp, setFollowUp] = useState(""),
    [deliveryNote, setDeliveryNote] = useState(""),
    [deliveryTests, setDeliveryTests] = useState("");
  const review = group.mode === "review";
  const completed = m.turns?.filter(turn => turn.terminal) || [];
  const selected = completed.find(turn => turn.dispatchId === chosenDispatch) ?? completed.at(-1);
  const reply = selected || m;
  const failedReview = review && selected?.outcomeKind === "failed";
  const reason = failedReview && localizedError(selected.errorCode, t);
  const setupError = review && !m.taskId && m.status === "failed" && localizedError(m.errorCode, t);
  const reviewFailure = failedReview && (
    (selected.deliveryState === "rejected" ? t("这轮复核未送达。", "This review was not sent. ") : "") +
    (reason ||
      t("请打开复核会话查看失败原因。", "Open the review chat to see why it failed."))
  );
  const adopted = review && adoptedReplies.has(reply.outputEventId);
  const adoptedManual = review && adoptedReplies.has(reply.manualEventId);
  const target = capability?.parallelTurnResults ? { expectedDispatchId: m.liveActivity?.dispatchId } : {};
  const human = m.providerId === "antigravity";
  const canFollowUp = capability?.singleReviewFollowUp && group.mode === "review" && group.setup === "confirmed"
    && group.members.length === 1 && m.turnCount === 1 && selected && !m.awaitingSeal
    && selected.outcomeKind !== "unknown" && ["completed","partial","sealed","no_output"].includes(m.status);
  const worktree = group.worktrees?.find((item) => item.id === m.id);
  return (
    <article className="parallel-result" data-member-id={m.id}>
      <div className="section-title">
        {review ? <ReviewerName member={m} /> : <strong>{providerName(m.providerId)} · {m.modelId}</strong>}
        <span data-state={m.status}>
          {review && m.status === "awaiting_manual" ? t("等待你发送", "Waiting for your prompt") : statusName(m.status, t)}
        </span>
      </div>
      {m.cwd && !review && <code>{m.cwd}</code>}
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
      {m.prompt && !review && (
        <details>
          <summary>{t("本成员要求", "Member instructions")}</summary>
          <p>{m.prompt}</p>
        </details>
      )}
      <ErrorLine>{setupError
        ? t("复核未送达。", "Review not sent. ") + setupError
        : m.errorMessage || m.errorCode}</ErrorLine>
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
      {!review && m.turnCount > 1 && <p>{t("最初分工", "Initial assignment")} · {outcomeName(m.initialOutcome, t) || statusName(m.initialOutcome, t)}</p>}
      {completed.length > 1 && (
        <Field label={t("查看哪一轮", "Review round")}>
          <Select label={t("查看哪一轮", "Review round")} value={selected.dispatchId}
            onChange={(id) => { clearNotice(); setChosenDispatch(id); }}>
            {completed.map(turn => <option key={turn.dispatchId} value={turn.dispatchId}>
              {t("第 " + turn.turnIndex + " 轮", "Round " + turn.turnIndex)} · {!review && providerName(turn.providerId) + " · " + turn.modelId + " · "}{outcomeName(turn.outcomeKind,t)}
            </option>)}
          </Select>
        </Field>
      )}
      {reviewFailure && !m.errorMessage && !m.errorCode && <ErrorLine>{reviewFailure}</ErrorLine>}
      {review && ["status_uncertain", "unknown"].includes(m.status) && <p role="status">
        {t("请先打开复核会话核实送达状态，避免重复发送。", "Open the review chat to check delivery before sending another request.")}
      </p>}
      {review && selected?.prompt && <div className="review-question">
        <strong>{t("你的追问", "Your follow-up")}</strong>
        <p>{selected.prompt}</p>
      </div>}
      {!review && m.liveActivity && m.turnCount > 1 && <small>{t("当前成员", "Current member")} · {providerName(m.liveActivity.providerId)} · {m.liveActivity.modelId} · {statusName(m.liveActivity.status,t)}</small>}
      {selected?.outcomeKind === "no_output" && <p>{t("本轮没有返回文字答复。", "No text reply was returned this round.")}</p>}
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
          key={reply.manualEventId}
          review={review}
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
          key={reply.outputEventId}
          review={review}
          body={reply.outputText}
          eventId={reply.outputEventId}
          groupId={group.id}
          memberId={m.id}
          perform={perform}
          pending={pending}
          label={review ? reply.manualText ? t("助理原文", "Original response") : null : t("查看成员答复", "Read member reply")}
        />
      )}
      {review && (reply.outputEventId || reply.manualEventId) && (
        <small className="review-adopt-hint">{adopted || adoptedManual
          ? t("可以从原会话引用意见，编辑后再发送。", "Quote the feedback in the original chat to edit it before sending.")
          : t("采纳会将意见记入原会话，不会自动发送给助理。", "Adopting saves the feedback in the original chat. Nothing is sent to the agent.")}</small>
      )}
      <div className="button-row">
        {m.taskId && (
          <button onClick={() => openTask({ id: m.taskId, hostId: host })}>
            {review ? t("打开复核会话", "Open review chat") : t("打开成员任务", "Open member task")}
          </button>
        )}
        {reply.manualEventId && (
          <button
            disabled={pending || adoptedManual}
            onClick={() =>
              perform("parallel.adopt", {
                groupId: group.id,
                memberId: m.id,
                eventId: reply.manualEventId,
              })
            }
          >
            {adoptedManual ? t("已采纳人工材料", "Reviewed material adopted") : t("采纳人工核对的材料", "Adopt reviewed material")}
          </button>
        )}
        {canReplaceReviewer(group, m, capability) && (
          <button className="primary" disabled={pending} onClick={() => changeReviewer(m)}>
            {t("重新选择助理", "Choose another reviewer")}
          </button>
        )}
        {!review && m.status === "failed" && !m.taskId && group.setup === "confirmed" && (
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
          <button className={review ? "review-adopt " + (adopted ? "adopted-reply" : "primary") : ""}
            disabled={pending || adopted}
            onClick={() =>
              perform("parallel.adopt", {
                groupId: group.id,
                memberId: m.id,
                eventId: reply.outputEventId,
              })
            }
          >
            {adopted ? t("已采纳这份答复", "Reply adopted") : t("采纳这份答复", "Adopt this reply")}
          </button>
        )}
        {group.setup === "confirmed" && [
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
            {review ? m.status === "awaiting_manual" ? t("取消这次复核", "Cancel this review") : t("停止复核", "Stop review") : t("停止此成员", "Stop this member")}
          </button>
        )}
      </div>
      {canFollowUp && (
        <details className="review-follow-up" open>
          <summary>{t("向这位助理追问一次", "Ask this reviewer one follow-up")}</summary>
          <div>
          <label>
            <small>{t("沿用第一轮材料，不包含原会话的新消息。", "Uses the same material, without later messages from the original chat.")}</small>
            <textarea rows={2} aria-label={t("向助理追问", "Reviewer follow-up")} value={followUp} onChange={e => setFollowUp(e.target.value)} />
          </label>
          <button disabled={pending || !followUp.trim()} onClick={() => perform("parallel.followUpReview", {
            groupId: group.id, memberId: m.id, digest: group.digest, expectedDispatchId: selected.dispatchId, prompt: followUp.trim(),
          }, () => setFollowUp(""))}>{t("发送第二轮", "Send second round")}</button>
          </div>
        </details>
      )}
      {human && m.status === "awaiting_manual" && group.setup === "confirmed" && (
        <Field
          label={t(
            "你给这位助理的要求",
            "Your own instructions for this agent",
          )}
        >
          {review && group.prompt && <span className="review-memo">
            <strong>{t("复核备忘", "Review notes")}</strong>{group.prompt}
          </span>}
          {review && <small>{t("请亲自输入要求。发送时只附上已确认的材料，备忘不会发送。", "Enter your own instructions. Only the confirmed material will accompany them. The notes stay here.")}</small>}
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

function ReviewMaterials({ group, host, reviewFile, replacement }) {
  const t = useT();
  const messages = group.material?.events || [];
  const files = group.material?.attachments || [];
  const conversation = group.reviewScope === "conversation";
  const draft = group.status === "draft";
  const manual = replacement ? replacement.row.providerId === "antigravity" : group.members.every((m) => m.providerId === "antigravity");
  const { reviewDiff: diff } = group;
  return (
    <div className={"review-materials" + (draft ? " review-preview" : "")}>
      {draft && group.members.map((m) =>
        <div key={m.id} className="review-recipient">
          <ReviewerName member={m} />
          {m.providerId === "antigravity" ? <small>{t("确认后需亲自输入并发送要求。", "Enter and send your prompt after confirmation.")}</small>
            : m.prompt !== group.prompt && <p>{m.prompt}</p>}
        </div>)}
      <div className="review-line">
        <strong>{conversation ? files.length ? t("所选材料", "Selected material") : t("所选消息", "Selected messages") : diff ? t("最近一轮改动", "Latest turn changes") : t("项目快照", "Project snapshot")}</strong>
        <small>{t("只读", "Read-only")} · {group.protection === "trusted" ? t("普通协作", "Trusted") : t("系统强保护", "System protection")}</small>
      </div>
      {group.protection === "trusted" && <small>{t("助理工具仍有你账号的文件访问权限。", "Agent tools retain your account’s file access.")}</small>}
      {conversation && <small>{files.length ? t("只引用下方材料。未复制项目文件或其他附件。", "Only the material below is included. No project files or other attachments were copied.")
        : t("只引用所选消息的文字，未复制项目文件或历史附件。", "Only selected text is quoted. No project files or prior attachments were copied.")}</small>}
      {!conversation && !diff && <small>{t("已复制文件数", "Copied files")} · {group.filesCount ?? "—"} · {group.bytes ?? "—"} B</small>}
      {!replacement?.missingPrompt && <div className="review-question">
        <strong>{manual ? t("复核备忘（不会自动发送）", "Review notes (not sent automatically)") : t("复核要求", "Review instructions")}</strong>
        <p>{replacement?.question ?? group.prompt}</p>
      </div>}
      {diff && <details>
        <summary>{t("查看改动", "View changes")} · {diff.bytes ?? "—"} B</summary>
        <pre>{diff.text}</pre>
      </details>}
      {diff?.truncated && <small>{t("改动较大，仅发送预览中的节选。", "Only the excerpt in this preview will be sent.")}</small>}
      {messages.length > 0 && <details open={draft}>
        <summary>{t("消息原文", "Message text")} · {messages.length}</summary>
        <div className="review-quoted">{messages.map((e) => (
          <div key={e.id}>
            <strong>{e.type === "user.message" ? t("你", "You") : e.providerId ? providerName(e.providerId) : t("助理", "Assistant")}</strong>
            <p>{e.text}</p>
          </div>
        ))}</div>
      </details>}
      {files.length > 0 && <details open={draft}>
        <summary>{t("附件", "Attachments")} · {files.length}</summary>
        {files.map((f) => <div className="review-file-summary" key={f.path}>
          <p>{conversation ? fileDescription(f) : f.path}</p>
          {conversation && reviewFile?.reference === f.path && reviewFile.sha256 === f.sha256 &&
            <ReviewFilePreview file={reviewFile} mimeType={f.mimeType} />}
        </div>)}
      </details>}
      {group.excluded?.length > 0 && <details>
        <summary>{t("已排除的路径", "Excluded paths")} · {group.excluded.length}</summary>
        <pre>{group.excluded.map((x) => x.path || x.name || x).join("\n")}</pre>
      </details>}
      <details>
        <summary>{t("目录与材料摘要", "Directories and checksums")}</summary>
        <p>{host}</p>
        {group.members.map((m) => <div key={m.id}>
          <code>{m.cwd}</code>
          {!draft && m.prompt !== group.prompt && <p>{m.prompt}</p>}
        </div>)}
        <p>{t("本次复核", "Review")} · <code>{group.digest}</code></p>
        {group.referenceDigest && <p>{t("消息与附件", "Messages and attachments")} · <code>{group.referenceDigest}</code></p>}
        {group.baselineDigest && <p>{t("文件基线", "File baseline")} · <code>{group.baselineDigest}</code></p>}
        {diff && <p>{t("改动摘要", "Change digest")} · <code>{diff.digest}</code></p>}
        {diff?.truncated && <p>{t("原材料摘要", "Original digest")} · <code>{diff.sourceDigest}</code></p>}
        {files.map((f) => <p key={f.path}>{conversation ? f.name : f.path} · <code>{f.sha256}</code></p>)}
      </details>
    </div>
  );
}

// Group receipts live on the Host. Notifications are wakeups only, never
// evidence of delivery and never a reason to repeat a mutation.
function useGroupRefresh(host, groupId, group, setGroup, busy, lock, tick) {
  const [error, setError] = useState("");
  const pending = useRef(Promise.resolve());
  const isMember = React.useEffectEvent(taskId =>
    taskId && group?.members?.some(member => member.taskId === taskId));
  useEffect(() => {
    setError("");
    if (!groupId || busy) return;
    let stopped = false, reading = false, requested = false, timer;
    function refresh() {
      if (stopped || lock.current) return;
      if (reading) {
        requested = true;
        return;
      }
      clearTimeout(timer);
      reading = true;
      // Serialize even across a new effect after an action. A slow response
      // must not overwrite that action or be discarded on every focus event.
      pending.current = pending.current.then(async () => {
        if (stopped || lock.current) return;
        try {
          const { group: next } = await rpc(host, "parallel.get", { groupId });
          if (stopped || lock.current || next?.id !== groupId) return;
          setGroup(next);
          setError("");
          if (["closed", "completed", "failed", "cancelled", "draft", "partial", "stopped"].includes(next.status)) {
            stopped = true;
            return;
          }
        } catch (e) {
          if (stopped || lock.current) return;
          setError(errText(e));
        }
        reading = false;
        if (requested) {
          requested = false;
          refresh();
        } else {
          // Hidden windows may miss events. Keep a lower-rate fallback alive.
          timer = setTimeout(refresh, document.hidden ? 3000 : 1500);
        }
      });
    }
    const resume = () => { if (!document.hidden) refresh(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    const off = window.glint?.onEvent?.(({ hostId, method, params = {} }) => {
      if (stopped || hostId !== host) return;
      if (method === "host.connectionState" && params.state === "connected") refresh();
      if (method !== "events.push") return;
      const event = params.event || params;
      if (["delivery.rejected", "delivery.uncertain", "segment.completed", "segment.failed",
        "segment.interrupted", "segment.status_uncertain", "approval.requested"].includes(event.type)
        && isMember(event.taskId)) refresh();
    });
    refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      off?.();
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [host, groupId, busy, lock, tick, setGroup]);
  return error;
}

export default function ParallelWork({
  host,
  detail,
  providers,
  initialMode,
  sourceEventId,
  initialDispatchId,
  groupId,
  close,
  openTask,
  changed,
  onQuoteAdopted,
  quoteTaskId,
}) {
  const messages = React.useMemo(() => {
    const authors = new Map((detail?.segments || []).map((s) => [s.id, s.providerId]));
    const unavailable = new Set((detail?.queuedDrafts || []).map((row) => row.dispatchId));
    for (const e of detail?.events || []) {
      if (["delivery.rejected", "delivery.uncertain", "delivery.draft_available", "delivery.queued", "delivery.cancelled"].includes(e.type))
        unavailable.add(e.payload?.dispatchId);
      if (e.type === "delivery.received") unavailable.delete(e.payload?.dispatchId);
    }
    return (detail?.events || []).filter((e) =>
      (e.type === "agent.message" || (e.type === "user.message" &&
        (!e.payload?.handoffId || e.payload.silent) && !unavailable.has(e.payload?.dispatchId))) &&
      e.id && e.payload?.text?.trim()).map((e) => ({ ...e, author: authors.get(e.segmentId) }));
  }, [detail?.events, detail?.queuedDrafts, detail?.segments]);
  const t = useT(),
    task = detail?.task,
    [group, setGroup] = useState(null),
    [replacement, setReplacement] = useState(null),
    [mode, setMode] = useState(initialMode || "review"),
    [instructions, setInstructions] = useState({}),
    [title, setTitle] = useState(""),
    [eventIds, setEvents] = useState(() => mode === "review" ? initialMessages(messages, sourceEventId) : []),
    [attachments, setAttachments] = useState([]),
    [reviewFile, setReviewFile] = useState(null),
    [uploading, setUploading] = useState(false),
    uploader = useRef(null),
    input = useRef(null),
    [picking, setPicking] = useState(false),
    [compare, setCompare] = useState(false),
    [storageRevision, setStorageRevision] = useState(0),
    [closing, setClosing] = useState(false),
    [busy, setBusy] = useState(false),
    [policy, setPolicy] = useState("strict"),
    [trustedAcknowledged, setTrustedAcknowledged] = useState(false),
    [scopeChoice, setScopeChoice] = useState(""),
    [notice, setNotice] = useState(null),
    [error, setError] = useState(""),
    [tick, setTick] = useState(0);
  const available = (providers || []).filter((p) => p.installed !== false);
  useEffect(() => () => uploader.current?.abort(), []);
  async function chooseFile(file) {
    if (!file || uploader.current) return;
    const controller = new AbortController();
    uploader.current = controller;
    setUploading(true);
    setReviewFile(null);
    setError("");
    try {
      const limit = supportedImage(file.type) ? attachmentLimits.inlineFileBytes : attachmentLimits.inlineTextBytes;
      if (file.size > limit || /^(application\/pdf|video\/|audio\/)/.test(file.type))
        throw Error(t("仅支持 128 KiB 以内的 UTF-8 文本或 6 MiB 以内的 PNG、JPEG、WebP、GIF 图片。", "Choose UTF-8 text up to 128 KiB, or a PNG, JPEG, WebP or GIF up to 6 MiB."));
      // Freeze the local selection once. Display only bytes whose digest
      // matches the host's frozen attachment in the confirmation dialog.
      const bytes = await file.arrayBuffer();
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
      const [reference] = await uploadAttachments(host, [new File([bytes], file.name)], { signal: controller.signal });
      if (!parseAttachmentReference(reference)) throw Error(t("附件上传失败，请重新选择。", "Upload failed. Choose the file again."));
      setReviewFile({ name: file.name, size: file.size, mimeType: file.type, reference, bytes, sha256 });
    } catch (e) {
      if (!controller.signal.aborted) setError(errText(e));
    } finally {
      setUploading(false);
      uploader.current = null;
    }
  }
  function newChoice(rows, isReview) {
    const unused = available.filter((p) => !rows.some((m) => m.providerId === p.id));
    const source = messages.findLast((event) => event.type === "agent.message" && eventIds.includes(event.id));
    const others = unused.filter((p) => p.id !== (source?.author || task?.providerId));
    const other = others.find((p) => p.id === "codex" && p.authState !== "needs_login") ||
      others.find((p) => p.id !== "antigravity" && p.authState !== "needs_login") ||
      others.find((p) => p.authState !== "needs_login") || others[0];
    const provider = (isReview && other) || unused.find((p) => p.id === task?.providerId) ||
      unused[0] || available[0];
    return {
      key: crypto.randomUUID(),
      providerId: provider?.id || "",
      modelId: !isReview && provider?.id === task?.providerId ? task?.modelId || "" : "",
    };
  }
  const [members, setMembers] = useState([]);
  const lock = useRef(false),
    ids = useRef(new Map()),
    adopted = useRef(new Map()),
    adoptedReplies = useRef(new Set()),
    quoted = useRef(new Set()),
    identity = group?.id || groupId;
  const choosing = !!replacement && replacement.original.id === group?.id;
  // A historical review may belong to a different host than the current chat.
  const historical = choosing && task?.id !== group.sourceTaskId;
  const source = useResource(host, "task.open", { taskId: replacement?.original.sourceTaskId, tail: true, limit: 1 }, 0, historical);
  const catalog = useResource(host, "provider.list", { cachedOnly: true }, 0, historical);
  const choices = historical ? (catalog.value?.providers || []).filter(p => p.installed !== false) : available;
  const sourceTask = task?.id === group?.sourceTaskId ? task : source.value?.task;
  function changeReviewer(member) {
    setNotice(null);
    setError("");
    setClosing(false);
    // Older hosts retained only the private memo on manual setup failure.
    // Do not silently turn that memo into instructions for another provider.
    const missingPrompt = member.providerId === "antigravity" && !member.taskId && member.prompt === group.prompt;
    setReplacement({
      original: group, memberId: member.id, question: missingPrompt ? "" : reviewQuestion(group, member), missingPrompt,
      row: { providerId: "", modelId: "", valid: false },
    });
  }
  function previewReplacement() {
    const { original, question, row } = replacement;
    if (!question.trim() || !row.valid || sourceTask?.id !== original.sourceTaskId) return;
    perform("parallel.prepare", {
      sourceTaskId: original.sourceTaskId, mode: "review", reviewScope: original.reviewScope,
      replacement: { groupId: original.id, memberId: replacement.memberId, digest: original.digest },
      title: original.title, protection: original.protection, prompt: question,
      eventIds: original.material?.events?.map(e => e.id) || [],
      attachments: original.material?.attachments?.map(a => a.path) || [],
      members: [{ providerId: row.providerId, modelId: row.modelId, profileId: sourceTask.profileId }],
    });
  }
  const caps = useResource(host, "overview.list", { limit: 1 }, 0, true);
  const capability = caps.value?.capabilities;
  const review = (group?.mode || mode) === "review";
  const minMembers = mode === "worktree" || mode === "durableCopy" || (mode === "review" && capability?.singleReviewer) ? 1 : 2;
  const conversationAvailable = capability?.conversationReview && (messages.length || capability?.conversationReviewAttachment);
  const reviewScope = scopeChoice || (conversationAvailable ? "conversation" : "");
  const uploadAvailable = review && reviewScope === "conversation" && capability?.conversationReviewAttachment;
  const canAttach = mode !== "worktree" && (!review || reviewScope === "snapshot");
  const automatic = (group?.members || members).some((m) => m.providerId !== "antigravity");
  const note = instructions[mode] ?? (review
    ? t("请独立复核所选材料，指出具体错误和遗漏，给出修改建议。证据不足的地方请注明。", "Review the selected material independently. Identify errors or omissions, suggest corrections, and flag any gaps in the evidence.")
    : "");
  useEffect(() => {
    if (identity || !capability || !available.length || members.length >= minMembers) return;
    const rows = [...members];
    while (rows.length < minMembers) rows.push(newChoice(rows, review));
    setMembers(rows);
  }, [identity, capability, available.length, minMembers, members, review]);
  function switchMode(next) {
    if (mode === next) return;
    if (mode === "review" || next === "review") {
      setEvents(next === "review" ? initialMessages(messages, sourceEventId) : []);
      setMembers([]);
    } else if (next === "durableCopy") setMembers((rows) => rows.slice(0, 1));
    setPicking(false);
    setError("");
    setMode(next);
  }
  const files = useResource(host, "parallel.storage", {groupId: identity},
    [group?.filesState,group?.latestMerge?.type,group?.latestMerge?.mergeId,storageRevision].join("/"),
    !!identity && group?.setup === "closed" && !!group?.filesState && !!capability?.retainedCopies);
  const projectPolicy = useResource(host, "parallel.getProjectPolicy", { taskId: task?.id }, tick,
    !identity && !!task?.id && !!capability?.parallelPolicy);
  const treeData = useResource(host, "workspace.listWorktrees", { taskId: task?.id }, 0,
    !identity && !!task?.id && mode === "worktree" && !!capability?.parallelWorktrees);
  useEffect(() => {
    if (projectPolicy.value && (projectPolicy.value.protection === "strict" || !review))
      setPolicy(projectPolicy.value.protection);
  }, [projectPolicy.value, review]);
  const groupError = useGroupRefresh(host, identity, group, setGroup, busy, lock, tick);
  async function perform(method, params, onSuccess) {
    if (lock.current) return;
    const key = JSON.stringify([method, params]);
    if (adopted.current.has(key)) {
      setNotice(adopted.current.get(key));
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice(null);
    if (!ids.current.has(key)) ids.current.set(key, crypto.randomUUID());
    try {
      if (method === "parallel.confirm" && replacement) {
        // Another window may have resumed a setup failure while the user was
        // reviewing the replacement. Do not dispatch against an outdated state.
        const { group: current } = await rpc(host, "parallel.get", { groupId: replacement.original.id });
        const member = current?.members?.find(m => m.id === replacement.memberId);
        if (!member || current.digest !== replacement.original.digest || !canReplaceReviewer(current, member, capability))
          throw Error(t("原复核状态已变化。请撤回预览并查看原记录，避免重复发送。",
            "The original review changed. Withdraw the preview and check the original record before sending again."));
      }
      const r = await rpc(host, method, {
        ...params,
        requestId: ids.current.get(key),
      });
      ids.current.delete(key);
      if (method === "parallel.prepare" && r.group?.setup === "failed") {
        setError(r.group.members?.[0]?.errorMessage || t("上次准备失败，请重新预览。", "Previous setup failed. Preview again."));
      } else if (r.group) setGroup(r.group);
      if (method === "parallel.adopt") {
        const event = matchingAdoption(r.adoptedEvent, group, params);
        if (!params.excerpt) adoptedReplies.current.add(params.eventId);
        const receipt = { event };
        adopted.current.set(key, receipt);
        setNotice(receipt);
      }
      if (["parallel.undo","parallel.recover","parallel.purgeFiles"].includes(method)) setStorageRevision(n => n + 1);
      onSuccess?.(r);
      setTick((n) => n + 1);
      changed?.();
    } catch (e) {
      const stale = /ERR_REVIEW_REPLACEMENT|原复核材料或要求已变化|原复核状态已变化/.test(errText(e));
      if (stale) ids.current.delete(key);
      setError(stale
        ? t("原复核材料或状态已变化，请核对原记录后重新选择。", "The material or review status changed. Check the original record and choose again.")
        : errText(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const quoteEvent = notice?.event;
  const activeTaskId = quoteTaskId ?? task?.id;
  const canQuote = onQuoteAdopted && activeTaskId && activeTaskId === group?.sourceTaskId &&
    quoteEvent?.taskId === activeTaskId && quoteEvent.payload.groupId === group.id && !quoted.current.has(quoteEvent.id);
  function quoteInComposer() {
    if (!canQuote || lock.current || quoted.current.has(quoteEvent.id)) return;
    quoted.current.add(quoteEvent.id);
    onQuoteAdopted(quoteEvent);
    close();
  }
  const can =
    (mode === "worktree"
      ? capability?.parallelWorktrees && treeData.value?.canCreate && policy === "trusted"
      : mode === "durableCopy" ? capability?.durableCopy
      : mode === "write"
      ? capability?.parallelWrite
      : capability?.parallelReview) === true;
  const invalidSelection = eventIds.some((id) => !messages.some((e) => e.id === id));
  const changedRequest = group?.status === "draft" && (group.replacementBlocked ||
    (replacement && !choosing && !sameReviewRequest(replacement, group)));
  const fileMismatch = !groupId && group?.status === "draft" && uploadAvailable && reviewFile &&
    !group.material?.attachments?.some((f) => f.path === reviewFile.reference && f.sha256 === reviewFile.sha256);
  const formError = (changedRequest && t("原复核材料或要求已变化。请撤回预览，回到原会话重新选择。", "The original material or instructions changed. Withdraw this preview and reselect the material in the original chat.")) ||
    (choosing && (source.error || catalog.error)) || (fileMismatch && t("附件与所选文件不一致，请撤回后重新选择。", "The attachment changed. Withdraw the preview and choose the file again.")) ||
    error || groupError || caps.error || projectPolicy.error || treeData.error;
  const body = useRef(null), closeButton = useRef(null), quoteButton = useRef(null);
  React.useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [identity, group?.setup, choosing]);
  React.useLayoutEffect(() => {
    if (choosing && !busy && !body.current?.contains(document.activeElement))
      body.current?.querySelector("select")?.focus({ preventScroll: true });
  }, [choosing, busy, sourceTask?.id, choices.length, replacement?.row.providerId]);
  React.useLayoutEffect(() => {
    if (notice && !busy) (quoteButton.current ?? closeButton.current)?.focus({ preventScroll: true });
  }, [notice, busy]);
  const format = (x) =>
    x.strategy === "durableCopy" || x.mode === "durableCopy" ? t("持续工作副本", "Continue in a working copy") :
    x.strategy === "worktree" || x.mode === "worktree"
      ? t("分派子任务", "Delegate subtasks")
      : x.mode === "write"
      ? t("各自修改", "Make independent changes")
      : t("一起评审", "Review together");
  const settings = (
    <div className="form-stack">
            <div className="button-row">
              {["review", ...(capability?.parallelWorktrees ? ["worktree"] : []), "write",
                ...(capability?.durableCopy ? ["durableCopy"] : [])].map((m) => (
                <button
                  key={m}
                  aria-pressed={m === mode}
                  disabled={uploading}
                  onClick={() => switchMode(m)}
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
                      <button disabled={!trustedAcknowledged || busy} onClick={() => perform("parallel.setProjectPolicy", { taskId: task.id, protection: "trusted" }, () => setPolicy("trusted"))}>
                        {t("为此项目开启", "Enable for this project")}
                      </button>
                    </details>
                  )}
              </div>
            )}
      <Field label={t("任务组名称（可选）", "Group title (optional)")}>
        <input aria-label={t("任务组名称", "Group title")} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
    </div>
  );
  const draft = group?.status === "draft";
  const localDraft = review && draft && (!groupId || !!replacement || !!group.replacement);
  const reviewTitle = choosing ? t("重新选择复核助理", "Choose another reviewer") : draft ? t("确认复核内容", "Confirm review") : group ? t("独立意见", "Second opinion") : t("请另一位助理复核", "Get a second opinion");
  return (
    <Modal
      title={review ? reviewTitle : format(group || { mode })}
      close={() => {
        if (!busy) close();
      }}
      wide={!review || (group?.members || members).length > 1}
    >
      <div className={"modal-body form-stack" + (review ? " review-body" : "")} ref={body}>
        {(task?.cwd || group?.cwd) && !review && <code className="context-path">{host} · {group?.cwd || task?.cwd}</code>}
        {!group && (identity || caps.loading) && !formError && <small role="status">{t("正在加载…", "Loading…")}</small>}
        {!identity && !caps.loading && (
          <fieldset className="review-form" disabled={busy}>
            {!review && settings}
            {review && (
              <>
                <div className="review-scope">
                  <strong>{t("复核材料", "Review material")}</strong>
                  {uploadAvailable && <>
                    <input hidden type="file" ref={input} onChange={e => {
                      chooseFile(e.target.files?.[0]);
                      e.target.value = "";
                    }} />
                    <button className="link review-upload" onClick={() => uploading ? uploader.current?.abort() : input.current?.click()}
                      title={t("上传到 ", "Upload to ") + host + t("。支持 128 KiB 以内的 UTF-8 文本，或 6 MiB 以内的 PNG、JPEG、WebP、GIF。", ". UTF-8 text up to 128 KiB or PNG, JPEG, WebP, GIF up to 6 MiB.")}>
                      <Paperclip size={14} />
                      {uploading ? t("取消上传", "Cancel upload") : reviewFile ? t("更换附件", "Replace file") : t("添加本机附件", "Attach local file")}
                    </button>
                  </>}
                  <Select disabled={uploading} label={t("评审材料", "Review material")} value={reviewScope}
                    onChange={(scope) => { setScopeChoice(scope); setPicking(false); setError(""); }}>
                    {!reviewScope && <option value="" disabled>{t("选择范围", "Choose scope")}</option>}
                    {conversationAvailable && <option value="conversation">{capability?.conversationReviewAttachment ? t("所选消息与附件", "Selected messages and file") : t("仅所选消息", "Selected messages only")}</option>}
                    {capability?.parallelReviewDiff && <option value="latestTurn">{t("附上最近一轮改动", "Include latest turn changes")}</option>}
                    <option value="snapshot">{t("附上项目快照", "Include project snapshot")}</option>
                  </Select>
                </div>
                {!!messages.length && <MessageSelection messages={messages} eventIds={eventIds} setEvents={setEvents}
                  required={reviewScope === "conversation" && !uploadAvailable} />}
                {uploadAvailable && reviewFile && (
                  <div className="review-line review-file">
                    <span>{fileDescription(reviewFile)}</span>
                    <button aria-label={t("移除附件", "Remove attachment")} disabled={uploading}
                      onClick={() => { setReviewFile(null); setError(""); }}><X size={14} /></button>
                  </div>
                )}
                <small className="review-description">
                  {reviewScope === "conversation" ? !eventIds.length && !reviewFile && uploadAvailable
                    ? t("请选择消息或上传一个文本或图片附件。不会复制项目或历史附件。", "Select messages or upload one text file or image. No project copy or previous attachments.")
                    : t("只引用所选文字和手动添加的附件，不复制项目或历史附件。", "Includes selected text and any file you add here. No project copy or previous attachments.")
                    : reviewScope === "latestTurn" ? t("另附当前工作段最近已完成回合的文件改动，不含历史附件。", "Includes file changes from the latest completed turn in this segment, without prior attachments.")
                    : reviewScope === "snapshot" ? t("将为每位助理复制当前项目文件。历史附件不会自动附上。", "Each reviewer gets a copy of the project files. Previous attachments are not added automatically.")
                    : !messages.length ? t("暂无可引用的消息，请先选择要复核的文件范围。", "No messages to quote. Choose which files to review.")
                    : t("这台执行机不支持仅复核对话。请明确选择是否附上文件改动或项目快照。", "This host needs file changes or a project snapshot. Choose the scope before continuing.")}
                </small>
              </>
            )}
            {!review && <small>
              {mode === "worktree" ? t("主任务继续管原分支。每项分工在独立工作树进行，完成后交回分支和测试结果。Git 工作树需要本项目开启普通协作。", "The parent stays on its branch. Each assignment uses a separate worktree and delivers its branch and test results. Git worktrees require trusted collaboration.") :
                mode === "durableCopy" ? t("单独复制当前文件夹。在副本内可以继续对话或切换助理，完成后选择要写回的文件。", "Continue or switch agents in this separate folder. Choose which files to apply when ready.") :
                t("选择至少两位助理，各自在独立副本修改。比较后由你选择写回项目的内容。", "Choose at least two agents. Each edits a separate copy. You choose which changes to apply.")}
            </small>}
            <Field label={review && members.length === 1 ? automatic ? t("复核要求", "Review instructions") : t("复核备忘（稍后亲自输入要求）", "Review notes (enter your prompt later)") : t("共同要求", "Shared instructions")}>
              <textarea
                aria-label={t("共同要求", "Shared instructions")}
                value={note}
                rows={review ? 2 : 3}
                onChange={(e) => setInstructions({ ...instructions, [mode]: e.target.value })}
              />
            </Field>
            {!available.length && <ErrorLine>{t("这台执行机上没有可用的助理。请检查助理设置。", "No available agents on this host. Check agent settings.")}</ErrorLine>}
            {members.map((r) => (
              <MemberChoice
                key={r.key + r.providerId}
                row={r}
                primary={review && members.length === 1 && !r.prompt}
                preferredModel={detail?.segments?.findLast((s) => s.providerId === r.providerId && s.modelId)?.modelId}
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
                    all.map((v) => (v.key === r.key && v.providerId === r.providerId ? { ...v, ...patch } : v)),
                  )
                }
                canRemove={members.length > minMembers}
                remove={() =>
                  setMembers((all) => all.filter((v) => v.key !== r.key))
                }
              />
            ))}
            {mode !== "durableCopy" && <button className={review ? "link review-add" : ""}
              disabled={!available.length || members.length >= 8}
              onClick={() => setMembers((rows) => [...rows, newChoice(rows, review)])}>
              <Plus size={14} /> {review ? t("增加复核助理", "Add reviewer") : t("增加成员", "Add member")}
            </button>}
            {!review && !!messages.length && <MessageSelection messages={messages} eventIds={eventIds} setEvents={setEvents} />}
            {invalidSelection && <ErrorLine>{t("部分消息已不在当前记录中，请重新打开复核。", "Some messages are no longer available. Reopen the review.")}</ErrorLine>}
            {canAttach && <button onClick={() => setPicking(!picking)}>
              {t("选择要附上的文件", "Choose files to attach")} · {attachments.length}
            </button>}
            {canAttach && picking && (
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
            {canAttach && attachments.map((path) => (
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
            {review && <details className="review-advanced">
              <summary>{t("更多协作方式与目录保护", "Other collaboration modes and protection")}</summary>
              <code className="context-path">{host} · {task?.cwd}</code>
              {settings}
            </details>}
            {review && policy === "trusted" && <small>{t("普通协作下，助理工具仍有你账号的文件访问权限。", "Trusted collaboration retains your account’s file access.")}</small>}
            {capability && !can && (
              <p role="status">
                {t(
                  "这台执行机暂不支持所选方式。",
                  "This host cannot run the selected mode.",
                )}
              </p>
            )}
          </fieldset>
        )}
        {choosing && (
          <fieldset className="review-form" disabled={busy}>
            <small>{t("上次复核未送达。沿用原材料和要求，重新预览并确认后才会创建新的复核。原记录会保留。",
              "The previous request was not sent. Review the same material and instructions before confirming a new request. The original record stays intact.")}</small>
            {(source.loading || catalog.loading) && <small role="status">{t("正在加载…", "Loading…")}</small>}
            {sourceTask && !!choices.length && <MemberChoice key={replacement.row.providerId} primary
              host={host} cwd={sourceTask.cwd} taskId={sourceTask.id} mode="review"
              protection={group.protection} providers={choices} row={replacement.row}
              onChange={patch => setReplacement(old => old && old.row.providerId === replacement.row.providerId
                ? { ...old, row: { ...old.row, ...patch } } : old)} />}
            {!catalog.loading && !catalog.error && !choices.length && <ErrorLine>{t("这台执行机上没有可用的助理。请检查助理设置。", "No available agents on this host. Check agent settings.")}</ErrorLine>}
            {replacement.missingPrompt && <Field label={t("请重新输入上次未送达的要求", "Re-enter the undelivered request")}>
              <small>{t("无法区分原要求和备忘。为避免误发，请重新输入。", "The recorded request is indistinguishable from private notes. Re-enter your instructions to avoid sharing those notes.")}</small>
              <textarea rows={2} aria-label={t("重新输入要求", "Re-enter instructions")} value={replacement.question}
                onChange={e => setReplacement({ ...replacement, question: e.target.value })} />
            </Field>}
            <ReviewMaterials group={replacement.original} replacement={replacement}
              host={host} reviewFile={reviewFile} />
          </fieldset>
        )}
        {group && !choosing && (
          <>
            {review && draft && <ReviewMaterials group={group} host={host} reviewFile={reviewFile} />}
            {review && !draft && <details className="review-summary">
              <summary title={group.title}>{t("查看材料与要求", "View material and instructions")}</summary>
              {group.title && <p>{group.title}</p>}
              <ReviewMaterials group={group} host={host} />
            </details>}
            {!review && <>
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
            </>}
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
            {!review && draft && (
              <small>
                {t(
                  "这是冻结预览，确认后才会启动可自动运行的成员。",
                  "Frozen preview. Confirm to start eligible members.",
                )}{" "}
                <code>{group.digest}</code>
              </small>
            )}
            {(!review || !draft) && <div className="parallel-members">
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
                  clearNotice={() => setNotice(null)}
                  adoptedReplies={adoptedReplies.current}
                  changeReviewer={changeReviewer}
                />
              ))}
            </div>}
            {group.mode === "write" && group.strategy !== "worktree" && group.setup === "confirmed" && (
              <button onClick={() => setCompare((v) => !v)}>
                {t("比较文件修改", "Compare file changes")}
              </button>
            )}
            {!localDraft && !["closed", "preparing"].includes(group.status) && (
              <details
                onToggle={(e) => {
                  if (!e.currentTarget.open) setClosing(false);
                }}
              >
                <summary>{review ? t("结束复核", "End review") : t("关闭任务组", "Close task group")}</summary>
                <label>
                  <input
                    type="checkbox"
                    checked={closing}
                    onChange={(e) => setClosing(e.target.checked)}
                  />
                  {review && group.filesState ? t("结束复核并保留材料和对话记录。", "End this review and keep its material and chat history.") :
                  group.strategy === "worktree" ? t("结束任务组，保留各分支和工作树。", "Close the group and keep branches and worktrees.") : group.filesState ? t("结束成员工作，保留副本、对话与撤回记录。", "End member work and retain working copies, conversations and undo records.") : t(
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
                  {review ? t("确认结束复核", "Confirm end of review") : t("确认关闭任务组", "Confirm close group")}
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
      </div>
      {formError && <div className="review-feedback"><ErrorLine>{formError}</ErrorLine></div>}
      <footer className="modal-foot review-footer">
        {notice && <div className="review-feedback" role="status">
          <CircleCheck size={16} aria-hidden="true" />
          <span>{t("已记入原会话，尚未发送。", "Saved in the original chat. Nothing was sent.")}</span>
        </div>}
        {choosing && <button className="link" disabled={busy} onClick={() => {
          setReplacement(null); setError("");
        }}>{t("返回原记录", "Back to original")}</button>}
        {localDraft && (
          <button className="link" disabled={busy} onClick={() =>
            perform("parallel.close", { groupId: group.id, expectedSetup: "draft" }, groupId && !replacement ? close : () => setGroup(replacement?.original || null))}>
            {groupId && !replacement ? t("撤回预览", "Withdraw preview") : t("撤回并修改", "Withdraw and edit")}
          </button>
        )}
        <button ref={closeButton} disabled={busy} onClick={close}>
          {t("关闭", "Close")}
        </button>
        {choosing && <button className="primary"
          disabled={busy || !replacement.row.valid || !replacement.question.trim() || sourceTask?.id !== group.sourceTaskId ||
            !choices.some(p => p.id === replacement.row.providerId)}
          onClick={previewReplacement}>{busy ? t("正在准备…", "Preparing…") : t("重新预览", "Preview again")}</button>}
        {canQuote && <button ref={quoteButton} className="primary" disabled={busy} onClick={quoteInComposer}>
          <MessageSquareQuote size={15} aria-hidden="true" />
          {t("引用到输入框", "Quote in composer")}
        </button>}
        {!identity && (
          <button
            className="primary"
            disabled={
              busy ||
              !can ||
              !note.trim() ||
              members.length < minMembers ||
              invalidSelection || uploading ||
              (review && (!reviewScope || (reviewScope === "conversation" && !eventIds.length && !(uploadAvailable && reviewFile)))) ||
              members.some((m) => !m.valid || !available.some((p) => p.id === m.providerId))
            }
            onClick={() =>
              perform("parallel.prepare", {
                sourceTaskId: task.id,
                mode: ["worktree","durableCopy"].includes(mode) ? "write" : mode,
                ...(["worktree","durableCopy"].includes(mode) ? { strategy: mode } : {}),
                ...(mode === "review" ? { reviewScope } : {}),
                ...(capability?.parallelPolicy ? { protection: policy } : {}),
                title: title.trim() || (review && task.title ? t("复核 · ", "Review · ") + task.title.slice(0, 120) : undefined),
                prompt: note.trim(),
                eventIds,
                attachments: canAttach ? attachments : uploadAvailable && reviewFile ? [reviewFile.reference] : [],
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
            {review ? <MessageSquareText size={15} /> : <GitBranch size={15} />}
            {busy ? t("正在准备…", "Preparing…") : review ? t("预览复核内容", "Preview request") : t("预览任务组", "Preview group")}
          </button>
        )}
        {group?.status === "draft" && (
          <button
            className="primary"
            disabled={busy || !!fileMismatch || !!changedRequest}
            onClick={() =>
              perform("parallel.confirm", {
                groupId: group.id,
                digest: group.digest,
              }, () => setReplacement(null))
            }
          >
            {review ? automatic ? t("确认并发送", "Confirm and send") : t("确认材料，继续填写", "Confirm and enter prompt") : t("确认并启动成员", "Confirm and start members")}
          </button>
        )}
      </footer>
    </Modal>
  );
}
