import { localizedError } from "./i18n/errors.js";
import { deliveryName } from "./TaskReceipts";
import { parseAttachmentReference } from "../../protocol/src/attachment-upload";
import { subscribeLive, useLiveThinking, useLiveText, useLivePresence } from "./liveText";
import React, { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowRightLeft,
  MessageSquareQuote,
  Brain,
  Check,
  Copy,
  GitBranch,
  MessageSquarePlus,
  FileCode2,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import {
  ErrorLine,
  errText,
  providerName,
  rpc,
  statusName,
  useT,
} from "./shared";
const ResearchReply = lazy(() => import("./ResearchResult"));
const Markdown = lazy(() => import("./Markdown"));
const formatElapsed = (ms) => ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
export function Approval({ item, host, task, segments, refresh }) {
  const t = useT(),
    [answer, setAnswer] = useState(""),
    [busy, setBusy] = useState(false),
    [resolved, setResolved] = useState(false),
    [error, setError] = useState("");
  const question = /question|input|ask/.test(item.kind);
  const secret = question && (item.detail?.isSecret || item.detail?.is_secret);
  const request = item.detail || {},
    tool = request.toolCall || request,
    raw = tool.rawInput || request.params || request;
  const command = raw.command || raw.CommandLine || request.command,
    patch = raw.patch || raw.diff || request.diff;
  const author =
    segments.find((s) => s.id === item.segmentId)?.providerId ||
    task.providerId;
  async function resolve(decision) {
    if (busy || resolved) return;
    setBusy(true);
    setError("");
    try {
      await rpc(host, "approval.resolve", {
        approvalId: item.id || item.approvalId,
        decision,
        answerText: answer || undefined,
      });
      setResolved(true);
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="approval" data-approval-id={item.id || item.approvalId}>
      <div className="section-title">
        <ShieldCheck size={17} />
        <strong>
          {question
            ? t("正在等你回答", "Awaiting your answer")
            : t("请求批准", "Approval requested")}
        </strong>
      </div>
      <small>
        {providerName(author)} · {host} · <code>{raw.cwd || task.cwd}</code>
      </small>
      <p>{item.title}</p>
      {command && (
        <pre>
          {Array.isArray(command)
            ? command.join(" ")
            : typeof command === "string"
              ? command
              : JSON.stringify(command)}
        </pre>
      )}
      {patch && (
        <pre className="approval-diff">
          {typeof patch === "string" ? patch : JSON.stringify(patch, null, 2)}
        </pre>
      )}
      {item.detail && (
        <details>
          <summary>{t("请求详情", "Request details")}</summary>
          <pre>
            {typeof item.detail === "string"
              ? item.detail
              : JSON.stringify(item.detail, null, 2)}
          </pre>
        </details>
      )}
      {question && item.detail?.options?.length > 0 && (
        <div className="button-row">
          {item.detail.options.map((option, i) => {
            const name =
              typeof option === "string"
                ? option
                : option.label || option.value;
            return (
              <button
                key={i}
                title={option.description || ""}
                onClick={() => setAnswer(name)}
              >
                {name}
              </button>
            );
          })}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || resolved) return;
          if (question && !answer.trim()) return;
          void resolve(question ? "answered" : "allow_once");
        }}
      >
        <input
          type={secret ? "password" : "text"}
          autoComplete={secret ? "off" : undefined}
          aria-label={t("回复", "Response")}
          value={answer}
          disabled={busy || resolved}
          placeholder={
            question
              ? t("输入答复，按 Enter 提交", "Enter your answer and press Enter")
              : t("可选说明", "Optional note")
          }
          onChange={(e) => setAnswer(e.target.value)}
        />
        <div className="actions">
          {!question && item.canAllowTask === true && (
            <button type="button" disabled={busy || resolved} onClick={() => resolve(item.canRememberBranchRead ? "allow_branch_read" : "allow_task")}>
              {item.canRememberBranchRead ? t(
                "允许此助理在本会话再次读取该文件",
                "Allow repeat reads of this file in this assistant session",
              ) : t("允许本工作段再次读取该文件", "Allow repeat reads in this segment")}
            </button>
          )}
          <button type="button" disabled={busy || resolved} onClick={() => resolve("deny")}>
            {t("拒绝", "Deny")}
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || resolved || (question && !answer.trim())}
          >
            {question ? t("提交回答", "Reply") : t("仅批准这次", "Allow once")}
          </button>
        </div>
      </form>
      <ErrorLine>{error}</ErrorLine>
    </article>
  );
}
function RestoreDraft({host, taskId, dispatchId, restore, refresh}) {
  const t = useT();
  const [requestId] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function recover() {
    setPending(true);
    setError("");
    try {
      const {draft} = await rpc(host, "task.recoverDraft", {taskId, dispatchId, requestId});
      restore(draft.text, draft.attachments);
      refresh();
    } catch (e) {
      setError(errText(e));
      setPending(false);
    }
  }
  return <>
    <button type="button" className="link" disabled={pending} onClick={recover}>
      {t("取回到草稿", "Return to draft")}
    </button>
    <ErrorLine>{error}</ErrorLine>
  </>;
}
const Timeline = memo(function Timeline({
  timelineRef,
  detail,
  host,
  refresh,
  onReceipt,
  onGroup,
  onQuoteAdopted,
  onResearch,
  onFork,
  onForkWorktree,
  onReview,
  onRestoreDraft,
  onFile,
}) {
  const t = useT();
  const live = useLivePresence();
  const segments = new Map(detail.segments.map((segment) => [segment.id, segment]));
  const dispatched = new Map(detail.events.filter((item) => item.type === "delivery.dispatching" && item.payload?.dispatchId)
    .map((item) => [item.payload.dispatchId, Date.parse(item.ts)]));
  const previousCwd = detail.task.readOnly
    ? detail.events.find((e) => e.type === "task.created")?.payload?.cwd
    : undefined;
  const activeSegment = detail.segments.find(
    (s) => s.id === detail.task.activeSegmentId,
  );
  let handoffProgress = "";
  if (
    !detail.task.readOnly &&
    !live &&
    ["starting", "working"].includes(activeSegment?.status)
  ) {
    const events = detail.events.filter(
      (e) => e.segmentId === activeSegment.id,
    );
    const commit = events.find((e) => e.type === "handoff.committed");
    if (
      commit &&
      !events.some((e) =>
        [
          "tool.started",
          "agent.message",
          "approval.requested",
          "segment.completed",
        ].includes(e.type),
      )
    ) {
      if (events.some((e) => e.type === "delivery.dispatching"))
        handoffProgress = t(
          "等待助理首次响应",
          "Waiting for the provider’s first response",
        );
      else if (commit.payload?.branchMode === "resume")
        handoffProgress = t(
          "正在恢复助理会话",
          "Resuming the provider session",
        );
      else handoffProgress = t("正在连接助理", "Connecting to the provider");
    }
  }
  const deliveries = new Map();
  const adoptedReviews = new Set();
  for (const event of detail.events) {
    if (event.type === "parallel.adopted" && event.payload?.mode === "review" && event.payload.groupId)
      adoptedReviews.add(event.payload.groupId);
    if (event.type.startsWith("delivery.") && event.payload?.dispatchId) {
      const stage = event.type.split(".")[1];
      deliveries.set(
        event.payload.dispatchId,
        stage === "received"
          ? "delivered"
          : stage === "dequeued"
            ? "pending"
            : stage,
      );
    }
  }
  for (const item of detail.queuedDrafts || [])
    deliveries.set(item.dispatchId, item.state);
  const rows = [];
  for (const event of detail.events) {
    if (event.type === "parallel.confirmed" && adoptedReviews.has(event.payload?.groupId)) continue;
    if (event.type?.startsWith("tool.")) {
      const previous = rows.at(-1);
      if (previous?.tools && previous.segmentId === event.segmentId)
        previous.tools.push(event);
      else rows.push({ ...event, tools: [event] });
    } else if (
      (event.type === "files.observed" && event.payload?.readOnly) ||
      event.type === "parallel.adopted" ||
      [
        "parallel.confirmed",
        "parallel.worktree_delivered",
        "task.output_verified",
        "branch.restored",
      ].includes(event.type)
    )
      rows.push(event);
    else if (
      /^(user|agent)\.message$|^handoff\.committed$|^session\.external_|failed|interrupted|uncertain|approval\.resolved|stopped/.test(event.type) ||
      (event.type === "segment.completed" && event.payload?.outcome?.kind === "no_output")
    )
      rows.push(event);
  }
  return (
    <div className="timeline" ref={timelineRef}>
      {rows.map((e) => {
        const p = e.payload || {},
          k = e.type || p.type;
        if (k === "files.observed") {
          const coverage = p.coverage;
          return <details className="event-note" data-reading-seq={e.seq} key={e.id}>
            <summary>{t("工作区文件变更", "Workspace file changes")} · {p.changedCount
              ? t("观察到变化，来源待核实", "Changes observed; source unconfirmed")
              : p.comparable && !coverage?.hashed && !coverage?.metadata ? t("工作区内无可比文件", "No comparable workspace files")
              : p.comparable ? t("核对范围内未观察到变化", "No changes observed in checked files")
              : t("未能完成核对", "Comparison unavailable")}</summary>
            {coverage && <p>{t("内容已核对", "Files hashed")} {coverage.hashed} · {t("仅元数据", "Metadata only")} {coverage.metadata} ·
              {" "}{t("未能核验", "Omitted")} {coverage.omitted}{coverage.partial && " · " + t("已达容量上限", "Scan limit reached")}</p>}
            {p.changedCount > 0 && <ul>{p.changes.map(c => <li key={c.path}>{c.path}</li>)}</ul>}
            {p.changedCount > p.changes?.length && <p>{t("其余变化项数", "Additional changes")} {p.changedCount - p.changes.length}</p>}
          </details>;
        }
        if (k === "task.output_verified")
          return (
            <div className="event-note" data-reading-seq={e.seq} key={e.id}>
              <strong>{t("文件核验回执", "File verification receipt")}</strong>
              {" · "}
              <button className="link" onClick={() => onFile(p.path)}>
                {p.path}
              </button>{" "}
              · {p.size} B
              <details>
                <summary>SHA-256</summary>
                <code>{p.sha256}</code>
              </details>
            </div>
          );
        if (k === "branch.restored")
          return (
            <div className="event-note" data-reading-seq={e.seq} key={e.id}>
              {t(
                "已核对并恢复助理会话。此前消息的送达状态已保留。",
                "Original provider session verified and restored. Earlier messages retain their recorded delivery states.",
              )}
            </div>
          );
        if (["parallel.adopted", "parallel.confirmed", "parallel.worktree_delivered"].includes(k))
          return (
            <article className={k === "parallel.adopted" && p.mode === "review"
              ? "event-note adopted-review" : "event-note"} data-reading-seq={e.seq} key={e.id}>
              <strong>
                {k === "parallel.adopted"
                  ? p.mode === "review" && p.providerId
                    ? t(`已采纳 ${providerName(p.providerId)} 的复核意见`, `Review by ${providerName(p.providerId)} adopted`)
                    : t("已采纳成员意见", "Member response adopted")
                  : k === "parallel.worktree_delivered"
                    ? t("子任务已交回", "Subtask delivered")
                    : p.mode === "review"
                      ? p.manualOnly ? t("复核材料已确认，等待你发送", "Review ready for you to send") : t("已发起独立复核", "Second opinion requested")
                      : t("已确认并行任务组", "Parallel group confirmed")}
              </strong>
              {p.text && <p style={{ whiteSpace: "pre-wrap" }}>{p.text}</p>}
              {p.outcomeKind === "partial" && <small>{t("源回合只完成了一部分", "Source turn was partially completed")}</small>}
              {p.turnIndex && <small>{t("来源轮次", "Source round")} {p.turnIndex}</small>}
              {p.reviewDigest && <small>{t("审阅差异摘要", "Reviewed diff digest")} · <code>{p.reviewDigest}</code></small>}
              {p.groupId && onGroup && (
                <button className="link" onClick={() => onGroup(p.groupId, p.dispatchId)}>
                  {p.mode === "review" ? t("查看复核", "View review") : t("查看任务组", "View group")}
                </button>
              )}
              {["parallel.adopted", "parallel.worktree_delivered"].includes(k) &&
                onQuoteAdopted &&
                e.taskId === detail.task.id &&
                p.memberId &&
                (p.sourceEventId || k === "parallel.worktree_delivered") &&
                typeof p.text === "string" &&
                p.text.length > 0 && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => onQuoteAdopted(e)}
                  >
                    {t("引用到输入框", "Quote in composer")}
                  </button>
                )}
            </article>
          );
        if (k === "session.external_opened" || k === "session.external_returned") return (
          <p className="timeline-note" data-reading-seq={e.seq} key={e.id || e.seq}>{k === "session.external_opened"
            ? t("已交给官方客户端", "Continued in the official client")
            : p.historyGap ? t("已接回同一会话。官方客户端的部分历史无法同步。", "Returned to the same session. Some external history could not be synchronized.")
            : t("已从官方客户端接回", "Returned from the official client")}</p>
        );
        if (k === "user.message" || k === "agent.message") {
          if (k === "user.message" && p.handoffId && !p.silent)
            return null;
          const user = k === "user.message";
          const segment = segments.get(e.segmentId);
          const delivery = deliveries.get(p.dispatchId);
          const showDelivery = ["queued", "pending", "draft", "draft_available", "draft_recovered", "rejected", "uncertain", "cancelled"].includes(delivery);
          const elapsed = Date.parse(e.ts) - dispatched.get(p.dispatchId);
          return (
            <article data-reading-seq={e.seq} key={e.id || e.seq} className={"message " + (user ? "user" : "agent")}>
              {!user && p.thinkingText && <details className="tool-row thinking-row">
                <summary><Brain size={13} />{t("思考", "Thinking")}</summary>
                <pre>{p.thinkingText}</pre>
              </details>}
              {p.incomplete && <small className="partial-reply">{t("部分回复", "Partial reply")}</small>}
              <div className="message-content">
                {user ? <>
                  {(p.research || p.turnOptions) && <small className="research-note">
                    {[p.research && (p.research.sourceSeq ? t("调整结果", "Refine result") + " #" + p.research.sourceSeq : t("科研分析", "Research")),
                      p.turnOptions?.plan && t("计划", "Plan"), p.turnOptions?.serviceTier === "priority" ? t("快速", "Fast") :
                      p.turnOptions?.serviceTier === "ultrafast" ? t("极速", "Ultrafast") : p.turnOptions?.serviceTier].filter(Boolean).join(" · ")}
                  </small>}
                  {p.research ? <ResearchPrompt text={p.text}/> : <p>{p.text}</p>}
                </> : <Suspense fallback={<p>…</p>}>
                  {p.research?.version === 1 && !p.incomplete
                    ? <ResearchReply text={p.text || ""} cwd={detail.task.cwd} previousCwd={previousCwd} onFile={onFile}
                        seq={e.seq} origin={p.research.sourceSeq} taskId={detail.task.id} host={host} revise={onResearch}/>
                    : <Markdown text={p.text || ""} cwd={detail.task.cwd} previousCwd={previousCwd} onFile={onFile} />}
                </Suspense>}
                {p.attachments?.map((item, index) => {
                  const path = typeof item === "string" ? item : item.path;
                  const name = typeof item === "string" ? item.split(/[\\/]/).at(-1) : item.name || path;
                  const uploaded = typeof path === "string" && parseAttachmentReference(path);
                  return path && !uploaded
                    ? <button key={index} className="link message-attachment" onClick={() => onFile(path)}><FileCode2 size={13} />{name}</button>
                    : <span key={index} className="message-attachment"><FileCode2 size={13} />{uploaded?.name || name}</span>;
                })}
              </div>
              <TurnFooter event={e} text={p.text} user={user} onReview={p.incomplete ? undefined : onReview}
                onFork={user && showDelivery ? undefined : onFork}
                onForkWorktree={user && showDelivery ? undefined : onForkWorktree}
                agent={segment?.providerId || detail.task.providerId} model={segment?.modelId}
                elapsed={Number.isFinite(elapsed) ? elapsed : undefined}
                delivery={user && showDelivery ? deliveryName(delivery, t) : undefined}
                official={p.source === "official"}
                group={(!user && detail.task.parallelGroupId && p.dispatchId && onGroup)
                  ? () => onGroup(detail.task.parallelGroupId, p.dispatchId) : null} />
            </article>
          );
        }
        if (k === "handoff.committed") {
          const segment = segments.get(e.segmentId);
          const destination = [providerName(p.toProvider || segment?.providerId), p.toModelId || segment?.modelId].filter(Boolean).join(" · ");
          const label = t("已切换至 ", "Switched to ") + destination;
          const expanded = p.summaryMarkdown || (p.handoffId && !p.silent);
          const content = <><ArrowRightLeft size={13} /><span>{label}</span></>;
          return expanded ? (
            <details className="switch-note" data-reading-seq={e.seq} key={e.id || e.seq}>
              <summary>{content}</summary>
              {p.summaryMarkdown && <pre>{p.summaryMarkdown}</pre>}
              {p.handoffId && <button className="link" onClick={() => onReceipt(p.handoffId)}>
                {t("查看交接记录", "View handoff record")}
              </button>}
            </details>
          ) : <div className="switch-note" data-reading-seq={e.seq} key={e.id || e.seq}>{content}</div>;
        }
        if (e.tools) {
          const finished = e.tools.filter((x) => x.type === "tool.finished");
          const started = e.tools.filter((x) => x.type === "tool.started");
          const count = Math.max(finished.length, started.length, 1);
          const last = e.tools.at(-1).payload || {};
          const processing = started.length > finished.length &&
            ["working", "starting"].includes(activeSegment?.status) && rows.at(-1) === e;
          return (
            <ToolGroup
              seq={e.seq} key={e.id || e.seq}
              tools={e.tools}
              count={count}
              last={last}
              processing={processing}
              onFile={onFile}
            />
          );
        }
        if (
          k?.match(
            /failed|interrupted|uncertain|approval.resolved|completed|stopped/,
          )
        ) {
          const delivery = deliveries.get(p.dispatchId);
          const restored = delivery === "draft_recovered";
          const recoverable = onRestoreDraft && delivery === "draft" &&
            (k === "segment.failed" || k === "segment.interrupted");
          const errorCode = p.causeCode || p.errorCode;
          const localized = k === "segment.failed" && localizedError(errorCode, t);
          const startupError = p.errorCode === "ERR_PROVIDER_STARTUP_TIMEOUT" && (
            recoverable
              ? t("助理启动超时，消息尚未发送。可取回后重试或更换助理。", "The assistant timed out before sending. Restore the draft to retry or switch assistants.")
              : t("助理启动超时，消息未发送。", "The assistant timed out before sending.")
          );
          return (
            <div className={k === "segment.failed" && !restored ? "event-note failed-turn" : "event-note"} data-reading-seq={e.seq} key={e.id || e.seq}>
              {(k === "segment.completed" && t("本轮未返回回复", "The turn ended without a reply")) ||
                startupError ||
                localized ||
                p.message ||
                p.reason ||
                {
                  allow_task: t(
                    "已允许此任务再次读取此文件",
                    "Repeat reads allowed for this task",
                  ),
                  allow_branch_read: t("此助理在本会话可再次读取该文件", "Repeat reads allowed in this assistant session"),
                  allow_once: t("已允许本次操作", "Allowed once"),
                  deny: t("已拒绝", "Denied"),
                  answered: t("已回答", "Answered"),
                }[p.decision] ||
                p.decision ||
                statusName(k.split(".").at(-1), t)}
              {recoverable &&
                <RestoreDraft host={host} taskId={detail.task.id} dispatchId={p.dispatchId}
                  restore={onRestoreDraft} refresh={refresh} />}
              {p.privateAnswer ? <small> · {t("私密答复已隐藏", "Private answer hidden")}</small>
                : p.answerText && <small> · {p.answerText}</small>}
            </div>
          );
        }
        return null;
      })}
      {!detail.task.readOnly &&
        ["working", "starting"].includes(activeSegment?.status) && (
          <QuietTurnNotice
            key={activeSegment.id}
            activity={detail.events.at(-1)?.seq}
            refresh={refresh}
          />
        )}
      {handoffProgress && <p className="timeline-note" role="status">{handoffProgress}</p>}
      {!detail.task.readOnly && <LiveThinking />}
      {!detail.task.readOnly && live && <LiveMessage segment={activeSegment} onFork={onFork} seq={detail.task.lastEventSeq}
        research={detail.events.some(e => e.type === "user.message" && e.payload?.research && e.payload.dispatchId === detail.liveDispatchId)}
        cwd={detail.task.cwd} onFile={onFile} /> }
      {!detail.task.readOnly &&
        detail.pendingApprovals.map((a) => (
          <Approval
            key={a.id}
            item={a}
            host={host}
            task={detail.task}
            segments={detail.segments}
            refresh={refresh}
          />
        ))}
    </div>
  );
});

// Opening a menu, typing and receiving upload progress should not rebuild
// hundreds of message footers. Use the latest committed action, while still
// letting the presence of each action determine which controls are rendered.
function ResearchPrompt({ text }) {
  const t = useT();
  const table = text?.match(/^```(csv|tsv)[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/im);
  if (!table) return <p>{text}</p>;
  const before = text.slice(0, table.index).trimEnd(), after = text.slice(table.index + table[0].length).trimStart();
  return <>
    {before && <p>{before}</p>}
    <details className="research-paste">
      <summary>{t("查看原始数据","View source data")} · {table[1].toUpperCase()}</summary>
      <pre>{table[2]}</pre>
    </details>
    {after && <p>{after}</p>}
  </>;
}

function useAction(handler) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; }, [handler]);
  const invoke = useCallback((...args) => latest.current?.(...args), []);
  return handler ? invoke : undefined;
}

export default function ChatTimeline(props) {
  return <Timeline {...props}
    onResearch={useAction(props.onResearch)} onReceipt={useAction(props.onReceipt)} onGroup={useAction(props.onGroup)}
    onQuoteAdopted={useAction(props.onQuoteAdopted)} onReview={useAction(props.onReview)}
    onFork={useAction(props.onFork)} onForkWorktree={useAction(props.onForkWorktree)}
    onRestoreDraft={useAction(props.onRestoreDraft)} onFile={useAction(props.onFile)} />;
}

function ToolGroup({ seq, tools, count, last, processing, onFile }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // Pair tool.started and tool.finished by callId/id when opened so each tool renders once cleanly.
  const entries = open ? (() => {
    const map = new Map();
    const list = [];
    for (const event of tools) {
      const tool = event.payload || {};
      const key = tool.callId || tool.id;
      if (key && map.has(key)) {
        const existing = map.get(key);
        existing.event = event;
        existing.tool = { ...existing.tool, ...tool };
      } else {
        const item = { key: key || (event.id || event.seq), event, tool };
        if (key) map.set(key, item);
        list.push(item);
      }
    }
    return list;
  })() : [];
  return (
    <details
      className="tool-row" data-reading-seq={seq}
      data-running={processing || undefined}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <Wrench size={13} />
        <span>{last.title || last.name || last.toolKind || t("工具", "Tool")}</span>
        {last.touchedFiles?.[0] && <code>{last.touchedFiles[0]}</code>}
        {count > 1 && <small>{count} {t("项操作", "actions")}</small>}
      </summary>
      {open && (
        <div className="tool-details-body">
          {entries.map(({ key, event, tool }) => (
            <section key={key}>
              <div className="tool-step-head">
                <strong>{tool.title || tool.name || tool.toolKind || t("工具", "Tool")}</strong>
                <span>
                  {event.type === "tool.finished"
                    ? tool.ok === false ? t("失败", "Failed") : t("完成", "Finished")
                    : t("进行中", "Running")}
                  {Number.isFinite(tool.durationMs) ? " · " + formatElapsed(tool.durationMs) : ""}
                </span>
              </div>
              <pre>
                {[tool.inputSummary, tool.outputExcerpt, tool.error]
                  .filter(Boolean)
                  .join("\n") || JSON.stringify(tool, null, 2)}
              </pre>
              {tool.touchedFiles?.length > 0 && (
                <div className="tool-files">
                  {tool.touchedFiles.map((f) => (
                    <button key={f} className="link" onClick={() => onFile(f)}>
                      {f}
                    </button>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      )}
    </details>
  );
}

const TurnFooter = memo(function TurnFooter({ event, text, user, onFork, onForkWorktree, onReview, agent, model, elapsed, delivery, official, group }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(null);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const when = event.ts ? new Date(event.ts) : null;
  const forkLabel = t("分叉到新标签页", "Fork in new tab");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch { setCopied(false); }
  }
  return <footer className="turn-footer">
    <span className="turn-actions">
      <button type="button" aria-label={t("复制消息", "Copy message")} title={t("复制消息", "Copy message")} onClick={copy}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {onFork && <button type="button" className="fork-action" aria-label={forkLabel} title={forkLabel} onClick={() => onFork(event)}>
        <MessageSquarePlus size={14} />{!user && t("分叉", "Fork")}
      </button>}
      {onForkWorktree && <button type="button" className="fork-action" aria-label={t("在独立工作树中分叉", "Fork in a Git worktree")}
        title={t("在独立工作树中分叉", "Fork in a Git worktree")} onClick={() => onForkWorktree(event)}>
        <GitBranch size={14} />{!user && <span className="worktree-label">{t("工作树", "Worktree")}</span>}
      </button>}
      {!user && onReview && <button type="button" className="ask-review"
        title={t("请另一位助理复核这条回复", "Ask another agent to review this response")}
        onClick={() => onReview(event)}><MessageSquareQuote size={14} />{t("复核", "Review")}</button>}
      {group && <button type="button" onClick={group}>{t("记录", "Records")}</button>}
    </span>
    {delivery && <span>{delivery}</span>}
    {!user && <span className="turn-model" title={[providerName(agent), model].filter(Boolean).join(" · ")}>
      <i className="agent-color" data-agent={agent} />{model || providerName(agent)}
    </span>}
    {official && <span>{t("官方客户端", "Official client")}</span>}
    {!user && elapsed > 0 && <span>{formatElapsed(elapsed)}</span>}
    {user && when && <time dateTime={event.ts} title={when.toLocaleString()}>
      {when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
    </time>}
  </footer>;
});

function LiveThinking() {
  const t = useT(), thinking = useLiveThinking();
  if (!thinking) return null;
  return <details className="tool-row thinking-row" data-running="true">
    <summary><Brain size={13} /><span>{t("正在思考", "Thinking")}</span></summary>
    <pre>{thinking}</pre>
  </details>;
}

function LiveMessage({ segment, onFork, seq, cwd, onFile, research }) {
  const t = useT(), raw = useLiveText();
  const block = research ? raw?.search(/^```glint-result/im) : -1;
  const text = block >= 0 ? raw.slice(0, block) : raw;
  return <article className="message agent live-message" aria-label={t("正在回复", "Reply in progress")}>
    <div className="message-content">
      <Suspense fallback={<p>{text}</p>}><Markdown text={text} cwd={cwd} onFile={onFile} streaming /></Suspense>
      {block >= 0 && <small className="research-note">{t("正在整理分析结果…","Preparing results…")}</small>}
      <span className="pulse" aria-hidden="true" />
    </div>
    <TurnFooter event={{ seq, live: true }} text={text} onFork={onFork} agent={segment?.providerId} model={segment?.modelId} />
  </article>;
}

function QuietTurnNotice({ activity, refresh }) {
  const t = useT(),
    [quiet, setQuiet] = useState(false),
    [continued, extend] = useState(0);
  React.useEffect(() => {
    let timer;
    function restart() {
      clearTimeout(timer);
      setQuiet(false);
      timer = setTimeout(() => setQuiet(true), 120_000);
    }
    restart();
    const off = subscribeLive(restart);
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [activity, continued]);
  return quiet ? (
    <div className="result-line" role="status">
      <span>
        {t(
          "暂未收到助理的新回复。当前回合仍在运行。",
          "No recent provider activity. This turn is still running.",
        )}
      </span>
      <div className="button-row">
        <button onClick={() => extend((n) => n + 1)}>
          {t("继续等待", "Keep waiting")}
        </button>
        <button onClick={refresh}>
          {t("刷新执行状态", "Refresh execution status")}
        </button>
      </div>
    </div>
  ) : null;
}
