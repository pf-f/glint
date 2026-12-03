import { outcomeName, deliveryName } from "./TaskReceipts";
import { subscribeLive, useLiveText, useLivePresence } from "./liveText";
import { handoffTimings } from "./handoffTiming";
import React, { lazy, Suspense, useMemo, useState } from "react";
import {
  ArrowRightLeft,
  ChevronRight,
  FileCode2,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import {
  ErrorLine,
  errText,
  providerName,
  profileName,
  rpc,
  statusName,
  useT,
} from "./shared";
const Markdown = lazy(() => import("./Markdown"));
const formatElapsed = (ms) => ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
export function Approval({ item, host, task, segments, refresh }) {
  const t = useT(),
    [answer, setAnswer] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const question = /question|input|ask/.test(item.kind);
  const request = item.detail || {},
    tool = request.toolCall || request,
    raw = tool.rawInput || request.params || request;
  const command = raw.command || raw.CommandLine || request.command,
    patch = raw.patch || raw.diff || request.diff;
  const author =
    segments.find((s) => s.id === item.segmentId)?.providerId ||
    task.providerId;
  async function resolve(decision) {
    if (busy) return;
    setBusy(true);
    try {
      await rpc(host, "approval.resolve", {
        approvalId: item.id || item.approvalId,
        decision,
        answerText: answer || undefined,
      });
      await refresh();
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
      <input
        aria-label={t("回复", "Response")}
        value={answer}
        placeholder={
          question
            ? t("输入答复", "Enter your answer")
            : t("可选说明", "Optional note")
        }
        onChange={(e) => setAnswer(e.target.value)}
      />
      <div className="actions">
        {!question && item.canAllowTask === true && (
          <button disabled={busy} onClick={() => resolve(item.canRememberBranchRead ? "allow_branch_read" : "allow_task")}>
            {item.canRememberBranchRead ? t(
              "允许此助理在本会话再次读取该文件",
              "Allow repeat reads of this file in this assistant session",
            ) : t("允许本工作段再次读取该文件", "Allow repeat reads in this segment")}
          </button>
        )}
        <button disabled={busy} onClick={() => resolve("deny")}>
          {t("拒绝", "Deny")}
        </button>
        <button
          className="primary"
          disabled={busy || (question && !answer.trim())}
          onClick={() => resolve(question ? "answered" : "allow_once")}
        >
          {question ? t("提交回答", "Reply") : t("仅批准这次", "Allow once")}
        </button>
      </div>
      <ErrorLine>{error}</ErrorLine>
    </article>
  );
}
export default function Timeline({
  detail,
  host,
  refresh,
  onReceipt,
  onGroup,
  onQuoteAdopted,
  onReference,
  onFile,
  onSwitch,
  profiles,
}) {
  const t = useT();
  const live = useLivePresence();
  const timings = useMemo(() => handoffTimings(detail.events), [detail.events]);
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
  for (const event of detail.events) {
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
      /^(user|agent)\.message$|^handoff\.committed$|^segment\.started$|failed|interrupted|uncertain|approval\.(requested|resolved)|completed|stopped|finished|decision/.test(
        event.type,
      )
    )
      rows.push(event);
  }
  return (
    <div className="timeline">
      {rows.map((e) => {
        const p = e.payload || {},
          k = e.type || p.type;
        if (k === "files.observed") {
          const coverage = p.coverage;
          return <details className="event-note" key={e.id}>
            <summary>{t("只读回合文件核对", "Read-only turn file check")} · {p.changedCount
              ? t("观察到变化，来源待核实", "Changes observed; source unconfirmed")
              : p.comparable && !coverage?.hashed && !coverage?.metadata ? t("没有可比较的文件", "No comparable files")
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
            <div className="event-note" key={e.id}>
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
            <div className="event-note" key={e.id}>
              {t(
                "已核对并恢复助理会话。此前消息的送达状态已保留。",
                "Original provider session verified and restored. Earlier messages retain their recorded delivery states.",
              )}
            </div>
          );
        if (["parallel.adopted", "parallel.confirmed", "parallel.worktree_delivered"].includes(k))
          return (
            <article className="event-note" key={e.id}>
              <strong>
                {k === "parallel.adopted"
                  ? t("已采纳成员意见", "Member response adopted")
                  : k === "parallel.worktree_delivered"
                    ? t("子任务已交回", "Subtask delivered")
                    : t("已确认并行任务组", "Parallel group confirmed")}
              </strong>
              {p.text && <p style={{ whiteSpace: "pre-wrap" }}>{p.text}</p>}
              {p.outcomeKind === "partial" && <small>{t("源回合只完成了一部分", "Source turn was partially completed")}</small>}
              {p.turnIndex && <small>{t("来源轮次", "Source round")} {p.turnIndex}</small>}
              {p.reviewDigest && <small>{t("审阅差异摘要", "Reviewed diff digest")} · <code>{p.reviewDigest}</code></small>}
              {p.groupId && onGroup && (
                <button className="link" onClick={() => onGroup(p.groupId, p.dispatchId)}>
                  {t("查看任务组", "View group")}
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
          <p className="timeline-note" key={e.id || e.seq}>{k === "session.external_opened"
            ? t("已交给官方客户端", "Continued in the official client")
            : p.historyGap ? t("已接回同一会话。官方客户端的部分历史无法同步。", "Returned to the same session. Some external history could not be synchronized.")
            : t("已从官方客户端接回", "Returned from the official client")}</p>
        );
        if (k === "user.message" || k === "agent.message") {
          if (k === "user.message" && p.handoffId)
            return (
              <details className="tool-row handoff-prompt" key={e.id || e.seq}>
                <summary>
                  <FileCode2 size={13} />
                  {t("交接时发送的完整内容", "Full message sent at handoff")}
                </summary>
                <pre>{p.text}</pre>
              </details>
            );
          const user = k === "user.message";
          return (
            <article
              key={e.id || e.seq}
              className={"message " + (user ? "user" : "agent")}
            >
              {p.incomplete && <strong>{t("本轮留下部分结果", "Partial result from this turn")}</strong>}
              <div className="message-meta">
                <span className={"avatar " + (user ? "user" : "agent")}>
                  {user ? "U" : "✧"}
                </span>
                <strong>
                  {user
                    ? t("你", "You")
                    : providerName(
                        detail.segments.find((s) => s.id === e.segmentId)
                          ?.providerId || detail.task.providerId,
                      )}
                </strong>
                {p.source === "official" && <small>{t("来自官方客户端", "Official client")}</small>}
                {!user && detail.task.parallelGroupId && p.dispatchId && onGroup && (
                  <button className="link" onClick={() => onGroup(detail.task.parallelGroupId,p.dispatchId)}>
                    {t("查看此轮回执", "View this round’s receipt")}
                  </button>
                )}
                {!detail.task.readOnly && (
                  <button
                    className="message-reference link"
                    onClick={() => onReference(e.id)}
                  >
                    {t("引用这条消息", "Reference message")}
                  </button>
                )}
              </div>
              <div className="message-content">
                {user &&
                  p.dispatchId &&
                  (p.behavior === "queue" || deliveries.has(p.dispatchId)) && (
                    <small className="delivery-label">
                      {deliveryName(
                        deliveries.get(p.dispatchId) || "queued",
                        t,
                      )}
                    </small>
                  )}
                {user ? (
                  <p>{p.text}</p>
                ) : (
                  <Suspense fallback={<p>{p.text}</p>}>
                    <Markdown
                      text={p.text || ""}
                      cwd={detail.task.cwd}
                      previousCwd={previousCwd}
                      onFile={onFile}
                    />
                  </Suspense>
                )}
                {p.attachments?.map((a, i) => (
                  <button
                    key={i}
                    className="link"
                    onClick={() => onFile(typeof a === "string" ? a : a.path)}
                  >
                    <FileCode2 size={13} />
                    {typeof a === "string" ? a : a.path || a.name}
                  </button>
                ))}
              </div>
            </article>
          );
        }
        if (k === "segment.started" || k === "handoff.committed") {
          const segment = detail.segments.find((s) => s.id === e.segmentId);
          const timing = timings.get(p.handoffId);
          const handoff = p.handoffId && detail.handoffs?.find((h) => h.id === p.handoffId);
          const previous = handoff && detail.segments.find((s) => s.id === handoff.fromSegmentId);
          if (
            k === "segment.started" &&
            detail.handoffs?.some(
              (h) =>
                h.toSegmentId === e.segmentId &&
                h.state !== "draft_preview" &&
                h.state !== "cancelled",
            )
          )
            return null;
          const profile = profiles?.find(
            (profile) => profile.id === segment?.profileId,
          );
          return (
            <div className="segment-band" key={e.id || e.seq}>
              <ArrowRightLeft size={14} />
              <strong>
                {t(
                  "第 " +
                    (segment?.segmentIndex || p.segmentIndex || 1) +
                    " 段",
                  "Segment " + (segment?.segmentIndex || p.segmentIndex || 1),
                )}
              </strong>
              <span>
                {p.fromProvider && providerName(p.fromProvider) + " → "}
                {providerName(p.toProvider || p.providerId)}
              </span>
              <small>
                {[
                  segment?.modelId,
                  segment?.reasoningEffort && t("思考 " + segment.reasoningEffort, "Reasoning " + segment.reasoningEffort),
                  profile ? profileName(profile, t) : segment?.profileId,
                  segment?.envKey,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
              {segment && (
                <small>
                  {statusName(segment.status, t)}
                  {segment.duration && <>
                    {" · " + t("处理", "Processing") + " " + formatElapsed(segment.duration.processingMs)}
                    {segment.duration.approvalMs > 0 &&
                      " · " + t("等待审批或答复", "Awaiting your input") + " " + formatElapsed(segment.duration.approvalMs)}
                  </>}
                </small>
              )}
              {p.handoffId && (
                <button className="link" onClick={() => onReceipt(p.handoffId)}>
                  {t("查看交接单", "Review receipt")}
                  <ChevronRight size={12} />
                </button>
              )}
              {p.handoffId &&
                e.segmentId === activeSegment?.id &&
                handoffProgress && (
                  <small role="status">{handoffProgress}</small>
                )}
              {timing?.dispatch !== undefined && (
                <details>
                  <summary>{t("接力耗时", "Handoff timing")}</summary>
                  <div>{t("确认到开始发送", "Confirmation to send start")} · {formatElapsed(timing.dispatch - timing.confirmed)}</div>
                  {timing.nativeRequest !== undefined && <div>{t("向助理命令行发送请求", "Send start to native CLI request")} · {formatElapsed(timing.nativeRequest - timing.dispatch)}</div>}
                  {Object.entries(timing.stageMs || {}).map(([key, ms]) => (
                    <div key={key}>{t(({retire:"释放原会话",workspace:"核对目录",pricing:"确认免费价格",launch:"启动助理",initialize:"连接助理",account:"账户验证",session:"打开会话",model:"选择模型",snapshot:"观察文件",dispatchChecks:"核对并记录派发"})[key] || key, key)} · {ms} ms</div>
                  ))}
                  {timing.receipt !== undefined && <div>{t("发送到送达回执", "Send to delivery receipt")} · {formatElapsed(timing.receipt - timing.dispatch)}</div>}
                  {timing.reply !== undefined && <div>{t("发送到答复保存", "Send to saved reply")} · {formatElapsed(timing.reply - timing.dispatch)}</div>}
                  {segment?.duration?.approvalMs > 0 && <div>{t("本段累计等待审批或答复", "Segment time awaiting your input")} · {formatElapsed(segment.duration.approvalMs)}</div>}
                </details>
              )}
              {p.fromProvider &&
                !detail.task.readOnly &&
                p.fromProvider !== detail.task.providerId && (
                  <button
                    className="link"
                    onClick={() => onSwitch(p.fromProvider, p.fromModelId ?? previous?.modelId, p.fromReasoningEffort ?? previous?.reasoningEffort)}
                  >
                    {t("切回 ", "Switch back to ") +
                      providerName(p.fromProvider)}
                  </button>
                )}
            </div>
          );
        }
        if (e.tools) {
          const finished = e.tools.filter((x) => x.type === "tool.finished");
          const started = e.tools.filter((x) => x.type === "tool.started");
          const count = Math.max(finished.length, started.length, 1);
          const duration = Date.parse(e.tools.at(-1).ts) - Date.parse(e.ts);
          return (
            <details key={e.id || e.seq} className="tool-row">
              <summary>
                <Wrench size={13} />
                {t(
                  count + " 项工具活动",
                  count + (count === 1 ? " tool action" : " tool actions"),
                )}
                {duration > 0 && (
                  <small>{(duration / 1000).toFixed(1)} s</small>
                )}
              </summary>
              {e.tools.map((event) => {
                const tool = event.payload || {};
                return (
                  <section key={event.id || event.seq}>
                    <strong>
                      {tool.title ||
                        tool.name ||
                        tool.toolKind ||
                        t("工具", "Tool")}
                    </strong>{" "}
                    ·{" "}
                    {event.type === "tool.finished"
                      ? t("完成", "Finished")
                      : t("开始", "Started")}
                    <pre>
                      {[tool.inputSummary, tool.outputExcerpt]
                        .filter(Boolean)
                        .join("\n") || JSON.stringify(tool, null, 2)}
                    </pre>
                    {tool.touchedFiles?.map((f) => (
                      <button
                        key={f}
                        className="link"
                        onClick={() => onFile(f)}
                      >
                        {f}
                      </button>
                    ))}
                  </section>
                );
              })}
            </details>
          );
        }
        if (
          k?.match(
            /failed|interrupted|uncertain|approval.resolved|completed|stopped|finished|decision/,
          )
        )
          return (
            <div className="event-note" key={e.id || e.seq}>
              {(k === "segment.completed" && outcomeName(p.outcome?.kind, t)) ||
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
              {p.answerText && <small> · {p.answerText}</small>}
            </div>
          );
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
      {live && <LiveMessage />}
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
}

function LiveMessage() {
  const t = useT(),
    text = useLiveText();
  return (
    <article
      className="live-message"
      aria-label={t("正在回复", "Reply in progress")}
    >
      <span className="pulse" aria-hidden="true" />
      <p>{text}</p>
    </article>
  );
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
