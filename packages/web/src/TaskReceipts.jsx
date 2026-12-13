import React, { useRef, useState } from "react";
import { FileCheck, MessageSquare, RotateCcw } from "lucide-react";
import { ErrorLine, Modal, errText, rpc, statusName, useT } from "./shared";
import AttachBrowser from "./AttachBrowser";

export function outcomeName(kind, t) {
  return {
    reply: t("已收到答复", "Reply received"),
    verified_file: t("已核验产物", "Verified file output"),
    no_output: t(
      "本轮已结束，未收到答复或核验产物",
      "Turn ended without a reply or verified file",
    ),
    partial: t("本轮留下部分结果", "Partial result"),
    failed: t("本轮失败", "Turn failed"),
    interrupted: t("本轮已中断", "Turn interrupted"),
    unknown: t("结果待核实", "Outcome unverified"),
  }[kind];
}

export function deliveryName(state, t) {
  return (
    {
      draft: t("未发送，可取回草稿", "Unsent · draft available"),
      draft_available: t("未发送，可取回草稿", "Unsent · draft available"),
      draft_recovered: t("已取回草稿", "Draft restored"),
      pending: t("等待送出", "Not sent yet"),
      queued: t("已排队", "Queued"),
      dispatching: t("正在送达", "Sending"),
      delivered: t("已送达", "Delivered"),
      rejected: t("未送达", "Not delivered"),
      failed: t("发送失败", "Send failed"),
      cancelled: t("已取消", "Cancelled"),
      canceled: t("已取消", "Cancelled"),
      uncertain: t("送达待核实", "Delivery uncertain"),
      recovered: t("已取回草稿", "Draft restored"),
    }[state] || statusName(state, t)
  );
}

export function TaskReceipts({ host, detail, readOnly, reload, recoverDraft }) {
  const t = useT(),
    task = detail.task;
  const segment = detail.segments.find((s) => s.id === task.activeSegmentId);
  const outcome = segment?.outcome,
    queue = detail.queuedDrafts || [];
  const [expectedHash, setExpectedHash] = useState("");
  const [dialog, setDialog] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = useRef(false),
    intents = useRef(new Map());
  async function perform(method, params, after) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const key = JSON.stringify([task.id, segment?.id, method, params]);
      if (!intents.current.has(key))
        intents.current.set(key, crypto.randomUUID());
      const r = await rpc(host, method, {
        taskId: task.id,
        ...params,
        requestId: intents.current.get(key),
      });
      after?.(r);
      setDialog("");
      reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const recoverable =
    segment &&
    ["interrupted", "status_uncertain"].includes(segment.status) &&
    !!segment.branchId &&
    detail.segments.some(
      (s) => s.branchId === segment.branchId && s.vendorSessionId,
    );
  const files = outcome?.verifiedFiles || outcome?.files || [];
  const reason =
    outcome?.reason ||
    outcome?.detail ||
    outcome?.message ||
    (outcome?.denied
      ? t(
          "本轮有工具请求被拒绝。",
          "A tool request was denied during this turn.",
        )
      : outcome?.toolFailure
        ? t(
            "本轮有工具返回失败。",
            "A tool reported a failure during this turn.",
          )
        : "");
  const terminal =
    segment &&
    ["completed", "failed", "interrupted", "status_uncertain"].includes(
      segment.status,
    );
  if (!queue.length && !(outcome && terminal) && !recoverable) {
    return (
      <div className="pane-empty">
        <MessageSquare size={22} />
        <p>{t("暂无排队草稿、交接回执或待核验产物。", "No queued drafts, receipts, or verifiable outputs yet.")}</p>
      </div>
    );
  }
  return (
    <div className="task-receipts">
      {outcome && terminal && (
        <section className="result-line">
          <strong>{outcomeName(outcome.kind, t)}</strong>
          {outcome.path && (
            <span>
              <code>{outcome.path}</code> · {outcome.size} B
            </span>
          )}
          {outcome.sha256 && (
            <>
              <code>SHA-256 · {outcome.sha256}</code>
              <small>
                {outcome.matchesExpected === true
                  ? t("与预期摘要一致", "Matches expected digest")
                  : t(
                      "已读取文件字节；未提供预期摘要。",
                      "File bytes verified; no expected digest supplied.",
                    )}
              </small>
            </>
          )}
          {typeof reason === "string" && <small>{reason}</small>}
          {Array.isArray(files) &&
            files.map((f, i) => (
              <code key={i}>{typeof f === "string" ? f : f.path}</code>
            ))}
          {!readOnly &&
            [
              "reply",
              "no_output",
              "partial",
              "unknown",
              "verified_file",
            ].includes(outcome.kind) && (
              <button
                className="link"
                onClick={() => {
                  setExpectedHash("");
                  setDialog("file");
                }}
              >
                <FileCheck size={14} />
                {t("核验一个产物", "Verify output file")}
              </button>
            )}
        </section>
      )}
      {queue.map((item) => (
        <div className="queue-item" key={item.dispatchId}>
          <MessageSquare size={14} />
          <span>{deliveryName(item.state, t)}</span>
          <span title={item.text}>{item.text}</span>
          {!readOnly &&
            !["delivered", "dispatching", "uncertain", "recovered"].includes(
              item.state,
            ) && (
              <button
                className="link"
                disabled={busy}
                onClick={() =>
                  perform(
                    "task.recoverDraft",
                    { dispatchId: item.dispatchId },
                    (r) => recoverDraft(r.draft?.text || r.text || item.text, r.draft?.attachments || item.attachments || []),
                  )
                }
              >
                {t("取回到草稿", "Return to draft")}
              </button>
            )}
        </div>
      ))}
      {!readOnly && recoverable && (
        <button className="link" onClick={() => setDialog("branch")}>
          <RotateCcw size={14} />
          {t("核实并接回助理会话", "Verify and restore native session")}
        </button>
      )}
      <ErrorLine>{error}</ErrorLine>
      {dialog && (
        <Modal
          title={
            dialog === "file"
              ? t("核验工作区文件", "Verify workspace file")
              : t("接回助理会话", "Restore native session")
          }
          close={() => {
            if (!busy) setDialog("");
          }}
        >
          <div className="modal-body form-stack">
            {dialog === "file" ? (
              <>
                <label>
                  {t("预期 SHA-256（可选）", "Expected SHA-256 (optional)")}
                  <input
                    value={expectedHash}
                    onChange={(e) => setExpectedHash(e.target.value)}
                  />
                </label>
                <AttachBrowser
                  host={host}
                  taskId={task.id}
                  cwd={task.cwd}
                  close={() => setDialog("")}
                  onSelect={(path) =>
                    perform("task.verifyOutput", {
                      expectedSegmentId: segment.id,
                      expectedDispatchId: outcome?.dispatchId,
                      expectedSha256:
                        expectedHash.trim().toLowerCase() || undefined,
                      path,
                    })
                  }
                />
              </>
            ) : (
              <>
                <p>
                  {t(
                    "核对助理进程已停止，并确认仍属于原账户后，Host 将尝试验证原会话。先前送达待核实的消息保持原状。",
                    "Verify that the native process stopped and the same account is active. The host will check the existing session. Previous uncertain messages keep their delivery state.",
                  )}
                </p>
                <code>
                  {host} · {task.cwd}
                </code>
                <code>
                  {segment.modelId} ·{" "}
                  {segment.vendorSessionId || segment.branchId}
                </code>
                <button
                  disabled={busy}
                  onClick={() =>
                    perform("task.restoreBranch", {
                      expectedSegmentId: segment.id,
                      confirmedStopped: true,
                    })
                  }
                >
                  {t(
                    "我已核对，验证原会话",
                    "I checked; verify the original session",
                  )}
                </button>
              </>
            )}
            <ErrorLine>{error}</ErrorLine>
          </div>
        </Modal>
      )}
    </div>
  );
}
