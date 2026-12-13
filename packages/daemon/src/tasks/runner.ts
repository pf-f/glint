import { digest, stable } from "../../../core/src/handoff.ts";
import { executionIdentity } from "./worktrees.ts";
import { workspaceReadScope } from "../providers/permissions.ts";
import { ulid } from "../../../core/src/ulid.ts";
import { rpcError } from "../../../protocol/src/errors.ts";
import { parseAttachmentReference } from "../../../protocol/src/attachment-upload.ts";
import { randomUUID } from "node:crypto";
import type {
  TaskAdapter,
  FrozenLaunch,
  AgentHandle,
  RunResult,
} from "../../../protocol/src/tasks.ts";
import { TaskError } from "../../../protocol/src/tasks.ts";
import type { openStore, Row } from "./store.ts";

import { saveObservation } from "./file-handoff.ts";
import { materialScope, summarizeObservation } from "./file-observation.ts";
import type { CaptureReview, ReviewCapture, ReviewInput } from "./review-diff.ts";

const idleProviderMs = 30 * 60 * 1000;
const silentTurnMs = 15 * 60 * 1000;

type Slot = {
  handle?: AgentHandle;
  controller: AbortController;
  deliveryId?: string;
  draft: string;
  thinking?: string;
  deltaTimer?: NodeJS.Timeout;
  stopTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  quietTimer?: NodeJS.Timeout;
  retiring?: Promise<void>;
  stopReason?: string;
  abandoned?: boolean;
  pendingDelta?: { event: any; offset: number; text: string };
  promise?: Promise<void>;
};
type Pending = {
  resolve: (answer: any) => void;
  answer: Promise<any>;
  dispatchId: string;
  question: boolean;
};
export function createRunner(
  store: ReturnType<typeof openStore>,
  adapter: TaskAdapter,
  publish?: (event: any) => void,
  beforeFirstTurn?: (input: { taskId: string; cwd: string }) => unknown,
  fileChanges?: (taskId: string) => Promise<Record<string, any>>,
  captureReview?: CaptureReview,
  checkExecution?: (taskId:string,cwd:string,launch:FrozenLaunch)=>void,
  discardReview?: (input: ReviewInput) => Promise<void>,
) {
  const { run, get, all, required, transaction, append, hostId } = store;
  const slots = new Map<string, Slot>(),
    waiting = new Map<string, Pending>();
  let closed = false;
  const now = () => new Date().toISOString();
  function receipt(d: Row, session?: string, turn?: string) {
    const segment = required("segments", d.segmentId);
    const branch = segment.branchId
      ? required("branches", segment.branchId)
      : undefined;
    const nativeId = session || segment.vendorSessionId;
    if (
      nativeId &&
      branch?.vendorSessionId &&
      branch.vendorSessionId !== nativeId
    )
      throw new TaskError(
        "ERR_BRANCH_IDENTITY_CHANGED",
        "助理返回了不同的会话身份。",
      );
    run(
      "UPDATE deliveries SET state=?, vendorSessionId=COALESCE(?,vendorSessionId),vendorTurnId=COALESCE(?,vendorTurnId) WHERE id=?",
      "delivered",
      session || null,
      turn || null,
      d.id,
    );
    run(
      "UPDATE segments SET vendorSessionId=COALESCE(?,vendorSessionId),vendorTurnId=COALESCE(?,vendorTurnId) WHERE id=?",
      session || null,
      turn || null,
      d.segmentId,
    );
    if (d.handoffId)
      run("UPDATE handoffs SET state='delivered' WHERE id=?", d.handoffId);
    if (d.state !== "delivered") {
      const event = append(d.taskId, d.segmentId, "delivery.received", {
        dispatchId: d.id,
        handoffId: d.handoffId,
        vendorSessionId: session,
        vendorTurnId: turn,
      });
      if (branch) {
        const supports = slots.get(d.segmentId)?.handle?.loadSession;
        const health = nativeId
          ? supports === true
            ? "healthy"
            : supports === false
              ? "unavailable"
              : branch.health === "healthy"
                ? "healthy"
                : "unknown"
          : "unavailable";
        run(
          "UPDATE branches SET vendorSessionId=COALESCE(?,vendorSessionId),health=?,lastUsedSeq=?,lastSeenSeq=MAX(lastSeenSeq,?),lastSegmentId=?,modelId=json_extract(?,'$.modelId'),config=?,revision=revision+1 WHERE id=?",
          nativeId || null,
          health,
          event.seq,
          event.seq,
          d.segmentId,
          segment.config,
          segment.config,
          branch.id,
        );
      }
    }
  }
  function expire(d: Row, reason: string) {
    for (const row of all(
      "SELECT id FROM approvals WHERE dispatchId=? AND decision IS NULL",
      d.id,
    )) {
      run(
        "UPDATE approvals SET decision=?,decidedAt=? WHERE id=? AND decision IS NULL",
        reason,
        now(),
        row.id,
      );
      append(d.taskId, d.segmentId, "approval.expired", {
        approvalId: row.id,
        reason,
      });
      const item = waiting.get(row.id);
      waiting.delete(row.id);
      if (item) item.resolve(item.question ? {} : "deny");
    }
  }
  function approval(
    d: Row,
    req: Record<string, any>,
    question: boolean,
  ): Promise<any> {
    if (closed) return Promise.resolve(question ? {} : "deny");
    const vendorId = String(req.id ?? req.requestId ?? randomUUID());
    const kind = question
      ? "agent_question"
      : String(req.kind || req.method || "exec_command");
    const detail = req.detail ?? req;
    const replay = get(
      "SELECT * FROM approvals WHERE dispatchId=? AND vendorId=?",
      d.id,
      vendorId,
    );
    if (replay) {
      if (
        replay.kind !== kind ||
        stable(JSON.parse(replay.detail)) !== stable(detail)
      )
        return Promise.resolve(question ? {} : "deny");
      const current = waiting.get(replay.id);
      if (current) return current.answer;
      if (question)
        return Promise.resolve(
          replay.decision === "answered" && !detail.isSecret && !detail.is_secret ? replay.answerText ?? {} : {},
        );
      return Promise.resolve(
        ["allow_once", "allow_task", "allow_session", "allow_branch_read"].includes(replay.decision)
          ? "allow_once"
          : "deny",
      );
    }
    const id = ulid();
    const title = String(
      req.summary ||
        req.title ||
        req.questions?.[0]?.question ||
        (question ? "助理需要补充信息" : "助理请求批准操作"),
    );
    const scopeKey = question
      ? null
      : workspaceReadScope(JSON.parse(d.envelope).cwd, req.method, detail);
    let finish!: (answer: any) => void;
    const answer = new Promise<any>((resolve) => {
      finish = resolve;
    });
    waiting.set(id, { resolve: finish, answer, dispatchId: d.id, question });
    transaction(() => {
      run(
        "INSERT INTO approvals(id,taskId,segmentId,dispatchId,vendorId,kind,title,detail,createdAt,scopeKey) VALUES(?,?,?,?,?,?,?,?,?,?)",
        id,
        d.taskId,
        d.segmentId,
        d.id,
        vendorId,
        kind,
        title,
        JSON.stringify(detail),
        now(),
        scopeKey,
      );
      run(
        "UPDATE segments SET status='paused_approval' WHERE id=? AND status='working'",
        d.segmentId,
      );
      append(d.taskId, d.segmentId, "approval.requested", {
        approvalId: id,
        kind,
        title,
        detail,
      });
    });
    // Previously saved choices were segment-scoped. Only a new, explicit
    // grant may follow the same assistant on its compatible resumed branch.
    const remembered = scopeKey && get(
      `SELECT a.id FROM approvals a JOIN segments s ON s.id=a.segmentId
       WHERE a.taskId=? AND a.scopeKey=? AND (
         (a.segmentId=? AND a.decision IN('allow_session','allow_task')) OR
         (a.decision='allow_branch_read' AND s.branchId=(SELECT branchId FROM segments WHERE id=?))
       ) LIMIT 1`, d.taskId, scopeKey, d.segmentId, d.segmentId,
    );
    if (remembered)
      resolveApproval({
        approvalId: id,
        decision: "allow_once",
        matchedScope: true,
      });
    return answer;
  }
  function resolveApproval(params: Record<string, any>) {
    const row = required("approvals", params.approvalId);
    if (row.decision)
      return { resolved: true, alreadyResolved: true, decision: row.decision };
    const item = waiting.get(row.id);
    if (!item)
      throw new TaskError(
        "ERR_APPROVAL_EXPIRED",
        "助理请求已失效，请重新核实当前操作。",
      );
    const allowed = item.question
      ? ["answered", "deny"]
      : [
          "allow_once",
          "deny",
          ...(row.scopeKey ? ["allow_task", "allow_session", "allow_branch_read"] : []),
        ];
    if (!allowed.includes(params.decision))
      throw new TaskError("ERR_APPROVAL_SCOPE", "此请求不支持该决定。");
    if (
      params.decision === "answered" &&
      (typeof params.answerText !== "string" || !params.answerText.trim())
    )
      throw new TaskError("ERR_INVALID", "请输入回复。");
    const detail = JSON.parse(row.detail);
    const secret = item.question && (detail?.isSecret || detail?.is_secret);
    const recorded = secret ? undefined : params.answerText;
    transaction(() => {
      const changed = run(
        "UPDATE approvals SET decision=?,answerText=?,decidedAt=? WHERE id=? AND decision IS NULL",
        params.decision,
        recorded || null,
        now(),
        row.id,
      );
      if (!changed.changes) return;
      if (
        !get(
          "SELECT 1 FROM approvals WHERE dispatchId=? AND decision IS NULL",
          row.dispatchId,
        )
      )
        run(
          "UPDATE segments SET status='working' WHERE id=? AND status='paused_approval'",
          row.segmentId,
        );
      append(row.taskId, row.segmentId, "approval.resolved", {
        approvalId: row.id,
        decision: params.decision,
        ...(secret ? { privateAnswer: true } : { answerText: recorded }),
      });
    });
    waiting.delete(row.id);
    item.resolve(
      item.question
        ? (params.decision === "answered" ? params.answerText : {})
        : params.decision === "deny"
          ? "deny"
          : "allow_once",
    );
    return {
      resolved: true,
      alreadyResolved: false,
      decision: params.decision,
    };
  }
  function flushDelta(slot: Slot) {
    clearTimeout(slot.deltaTimer);
    slot.deltaTimer = undefined;
    const pending = slot.pendingDelta;
    slot.pendingDelta = undefined;
    if (!pending || closed) return;
    try {
      publish?.({
        ...pending.event,
        payload: {
          ...pending.event.payload,
          offset: pending.offset,
          text: pending.text,
          delta: pending.text,
        },
      });
    } catch {}
  }
  function record(d: Row, slot: Slot, event: Record<string, any>) {
    if (closed || slot.deliveryId !== d.id) return;
    const { type, ...payload } = event;
    if (type === "agent.delta" || type === "stream.delta") {
      const delta = String(payload.text ?? payload.delta ?? "");
      const { channel = "text" } = payload;
      const original =
        channel === "thinking" ? slot.thinking || "" : slot.draft;
      const start = original.length;
      if (channel === "thinking") slot.thinking = original + delta;
      else if (channel === "text") slot.draft += delta;
      if (
        slot.pendingDelta &&
        slot.pendingDelta.event.payload.channel !== channel
      )
        flushDelta(slot);
      if (!slot.pendingDelta)
        slot.pendingDelta = {
          offset: start,
          text: "",
          event: {
            hostId,
            taskId: d.taskId,
            segmentId: d.segmentId,
            type: "stream.delta",
            ts: now(),
            payload: { ...payload, channel, dispatchId: d.id },
          },
        };
      slot.pendingDelta.text += delta;
      if (!slot.deltaTimer)
        slot.deltaTimer = setTimeout(() => flushDelta(slot), 50);
      return;
    }
    flushDelta(slot);
    transaction(() => {
      if (type === "provider.turn")
        receipt(
          required("deliveries", d.id),
          payload.vendorSessionId,
          payload.vendorTurnId,
        );
      else if (type === "provider.session" && payload.vendorSessionId)
        run(
          "UPDATE segments SET vendorSessionId=? WHERE id=? AND (vendorSessionId IS NULL OR vendorSessionId=?)",
          payload.vendorSessionId,
          d.segmentId,
          payload.vendorSessionId,
        );
      if (type)
        append(d.taskId, d.segmentId, type, { ...payload, dispatchId: d.id });
    });
  }
  async function retire(segmentId?: string) {
    if (!segmentId) return;
    const s = slots.get(segmentId);
    if (!s) return;
    if (s.deliveryId)
      throw new TaskError("ERR_HANDOFF_SOURCE_BUSY", "原助理仍在处理任务。");
    clearTimeout(s.idleTimer);
    if (!s.retiring) {
      s.retiring = Promise.resolve().then(() => s.handle?.close()).then(() => {
        s.handle = undefined;
        if (!s.deliveryId && slots.get(segmentId) === s) slots.delete(segmentId);
      });
    }
    await s.retiring;
  }
  function discardQueue(segmentId: string, reason: string, keep = "") {
    for (const q of all(
      "SELECT d.* FROM queued_prompts q JOIN deliveries d ON d.id=q.dispatchId WHERE q.segmentId=? AND d.id<>?",
      segmentId,
      keep,
    )) {
      run(
        "UPDATE deliveries SET state='rejected' WHERE id=? AND state='pending'",
        q.id,
      );
      if(q.state==="pending" && !q.handoffId) append(q.taskId,segmentId,"delivery.draft_available",{dispatchId:q.id,reason},false);
      append(q.taskId, segmentId, "delivery.rejected", {
        dispatchId: q.id,
        reason,
      });
    }
    run(
      "DELETE FROM queued_prompts WHERE segmentId=? AND dispatchId<>?",
      segmentId,
      keep,
    );
  }
  function start(id: string, previous?: string) {
    if (closed) return;
    const d = required("deliveries", id),
      segment = required("segments", d.segmentId);
    if (d.state !== "pending") return;
    const env = JSON.parse(d.envelope);
    const slot = slots.get(segment.id) || {
      controller: new AbortController(),
      draft: "",
    };
    if (slot.deliveryId)
      throw new TaskError("ERR_HANDOFF_SOURCE_BUSY", "当前工作段正在运行。");
    clearTimeout(slot.idleTimer);
    slot.deliveryId = id;
    slot.stopReason = undefined;
    slot.draft = "";
    slot.thinking = "";
    slots.set(segment.id, slot);
    const getDispatch = () =>
      slot.deliveryId
        ? get("SELECT * FROM deliveries WHERE id=?", slot.deliveryId)
        : undefined;
    const permitted = materialScope(env.cwd,env.launch.protectedPaths);
    const readOnly = env.launch.permissionMode === "read_only";
    const reviewInput = {taskId:d.taskId,dispatchId:id,cwd:env.cwd,protectedPaths:env.launch.protectedPaths,
      readOnly, priority:[...(env.references ?? []), ...(env.attachments ?? []).map((a: Row) => a.path).filter((path: unknown) => typeof path === "string" && !parseAttachmentReference(path))]};
    let beforeObservation: ReviewCapture | void;
    let afterAttempted = false;
    async function capture(stage:"before"|"after") {
      if (stage === "after") afterAttempted = true;
      try { return await captureReview?.(stage,reviewInput); } catch { return undefined; }
    }
    function recordObservation(after: ReviewCapture | void, comparable: boolean) {
      if (!captureReview) return;
      const e = append(d.taskId,segment.id,"files.observed",{
        dispatchId:id, readOnly, comparable,
        coverage:after ? summarizeObservation(after.observation) : null,
        changes: readOnly && comparable ? (after?.changes ?? []).slice(0,100) : [],
        changedCount: readOnly && comparable ? after?.changes?.length ?? 0 : 0,
      },false);
      if (after && comparable && segment.branchId) saveObservation(store,d.taskId,segment.branchId,{seq:e.seq,dispatchId:id,observation:after.observation});
    }
    function refreshWatchdog() {
      clearTimeout(slot.quietTimer);
      slot.quietTimer = setTimeout(() => {
        if (closed || slot.deliveryId !== id || slot.abandoned) return;
        if (required("segments", d.segmentId).status === "paused_approval") {
          refreshWatchdog();
          return;
        }
        void stop(d.taskId, d.segmentId, "", "provider_silent").catch(() => {});
      }, silentTurnMs);
      slot.quietTimer.unref();
    }
    async function execute() {
      let currentStage = "retire";
      let stageStart = performance.now();
      const stageMs: Record<string, number> = {};
      function nextStage(stage: string) {
        const now = performance.now();
        stageMs[currentStage] = (stageMs[currentStage] ?? 0) + Math.round(now - stageStart);
        currentStage = stage;
        stageStart = now;
      }
      let sending = false,
        cleaned = false,
        retiring = !!previous,
        continueQueue = false;
      try {
        // Only a committed handoff reaches this point. Pricing is a public
        // read; the old CLI must still retire before the destination opens.
        if (previous && env.launch.providerId === "opencode")
          adapter.beginHandoffPriceCheck?.(env.launch);
        await retire(previous);
        if (slot.retiring) {
          await slot.retiring;
          slot.retiring = undefined;
        }
        nextStage("workspace");
        checkExecution?.(d.taskId,env.cwd,env.launch);
        if (env.launch.workspaceIdentity && executionIdentity(env.cwd)!==env.launch.workspaceIdentity)
          throw Object.assign(new TaskError("ERR_WORKTREE_UNAVAILABLE","执行目录身份已变化，请重新选择。"),{delivery:"not_sent"});
        if (env.firstTurn)
          await beforeFirstTurn?.({ taskId: d.taskId, cwd: env.cwd });
        retiring = false;
        if (closed || slot.abandoned) return;
        if (required("segments", d.segmentId).status === "stopping" || slot.controller.signal.aborted) {
          if (slot.handle) await slot.handle.close().catch(() => {});
          slots.delete(d.segmentId);
          cleaned = true;
          throw Object.assign(new Error("用户已在投递前停止。"), { delivery: "not_sent" });
        }
        if (!slot.handle) {
          nextStage("launch");
          const branch = segment.branchId
            ? required("branches", segment.branchId)
            : undefined;
          const workspace = get("SELECT w.cwd,w.displayName,w.isScratch,t.title FROM tasks t JOIN workspaces w ON w.id=t.workspaceId WHERE t.id=?", d.taskId);
          slot.handle = await adapter.open(
            {
              ...env.launch,
              frozenLaunch: env.launch,
              nativeWorkspace: workspace && { root: workspace.cwd, name: workspace.displayName, title: workspace.title, isScratch: !!workspace.isScratch },
              cwd: env.cwd,
              taskId: d.taskId,
              segmentId: d.segmentId,
              branchId: branch?.id,
              storageScopeId: branch?.storageScopeId,
              clientMessageId: id,
              vendorSessionId: segment.vendorSessionId ?? undefined,
            },
            {
              signal: slot.controller.signal,
              onStartupStage: nextStage,
              onEvent: (event) => {
                if (!closed && !slot.abandoned) {
                  const curr = getDispatch();
                  if (curr) {
                    if (slot.quietTimer) refreshWatchdog();
                    record(curr, slot, event);
                  }
                }
              },
              onApproval: async (req) => {
                const curr = !closed && !slot.abandoned && getDispatch();
                if (!curr) return "deny";
                const answer = await approval(curr, req, false);
                if (slot.quietTimer && !closed && !slot.abandoned) refreshWatchdog();
                return answer;
              },
              onQuestion: async (req) => {
                const curr = !closed && !slot.abandoned && getDispatch();
                if (!curr) return { answers: {} };
                if (!Array.isArray(req.questions) || !req.questions.length) {
                  const answer = await approval(curr, req, true);
                  if (slot.quietTimer && !closed && !slot.abandoned) refreshWatchdog();
                  return answer;
                }
                const replies = await Promise.all(
                  req.questions.map(async (q: Row) => {
                    const answer = await approval(
                      curr,
                      {
                        id: String(req.id) + ":" + q.id,
                        title: q.question,
                        detail: q,
                      },
                      true,
                    );
                    return [
                      String(q.id),
                      {
                        answers:
                          typeof answer === "string" && answer ? [answer] : [],
                      },
                    ];
                  }),
                );
                if (slot.quietTimer && !closed && !slot.abandoned) refreshWatchdog();
                return { answers: Object.fromEntries(replies) };
              },
            },
          );
          if (
            segment.vendorSessionId &&
            slot.handle.vendorSessionId !== segment.vendorSessionId
          )
            throw Object.assign(
              new TaskError(
                "ERR_BRANCH_IDENTITY_CHANGED",
                "助理没有恢复所选会话，请重新预览。",
              ),
              { delivery: "not_sent" },
            );
        }
        if (closed || slot.abandoned) {
          await slot.handle.close();
          return;
        }
        if (required("segments", d.segmentId).status === "stopping") {
          await slot.handle.close();
          slots.delete(d.segmentId);
          cleaned = true;
          const err = new Error("用户已在投递前停止。");
          Object.assign(err, { delivery: "not_sent" });
          throw err;
        }
        nextStage("snapshot");
        beforeObservation = await capture("before");
        nextStage("dispatchChecks");
        if (closed || slot.abandoned) return;
        checkExecution?.(d.taskId,env.cwd,env.launch);
        if (required("segments",d.segmentId).status==="stopping") throw Object.assign(new Error("用户已在投递前停止。"),{delivery:"not_sent"});
        transaction(() => {
          const native = slot.handle?.vendorSessionId;
          if (segment.branchId && native) {
            if (
              get(
                "SELECT 1 FROM branches WHERE providerId=? AND vendorSessionId=? AND id<>? LIMIT 1",
                segment.providerId,
                native,
                segment.branchId,
              )
            )
              throw Object.assign(
                new TaskError(
                  "ERR_BRANCH_IDENTITY_CHANGED",
                  "助理返回的会话已关联其他分支。",
                ),
                { delivery: "not_sent" },
              );
            run(
              "UPDATE branches SET vendorSessionId=COALESCE(vendorSessionId,?) WHERE id=?",
              native,
              segment.branchId,
            );
          }
          run(
            "UPDATE deliveries SET state='dispatching' WHERE id=? AND state='pending'",
            id,
          );
          run(
            "UPDATE segments SET status='working',vendorSessionId=COALESCE(?,vendorSessionId) WHERE id=?",
            slot.handle?.vendorSessionId || null,
            d.segmentId,
          );
          nextStage("sending");
          const dispatched = append(d.taskId, d.segmentId, "delivery.dispatching", {
            stageMs,
            dispatchId: id,
            handoffId: d.handoffId,
            ...(env.frozenReview ? { frozenReview:env.frozenReview } : {}),
            ...(d.handoffId || env.frozenReview ? { promptSha256: digest(env.compiledPrompt),
              materialSha256: (env.attachments ?? []).map((a: Row) => a.sha256) } : {}),
          });
          if (beforeObservation && env.firstTurn)
            saveObservation(store,d.taskId,undefined,{seq:dispatched.seq,dispatchId:id,observation:beforeObservation.observation},true);
        });
        sending = true;
        refreshWatchdog();
        const result: RunResult = await slot.handle.send(
          env.compiledPrompt,
          env.attachments || [],
          env.turnOptions,
        );
        clearTimeout(slot.quietTimer);
        slot.quietTimer = undefined;
        if (closed || slot.abandoned) return;
        flushDelta(slot);
        const afterObservation = await capture("after");
        if (closed || slot.abandoned) return;
        let snapshot: Record<string, any> | undefined;
        if (fileChanges) {
          try {
            snapshot = await fileChanges(d.taskId);
          } catch {}
        }
        if (closed || slot.abandoned) return;
        const replacement = get(
          "SELECT d.id FROM queued_prompts q JOIN deliveries d ON q.dispatchId=d.id WHERE q.segmentId=? AND json_extract(d.envelope,'$.behavior')='interrupt' LIMIT 1",
          segment.id,
        );
        continueQueue =
          result.status === "completed" ||
          (result.status === "interrupted" && !!replacement);
        transaction(() => {
          const current = required("deliveries", id);
          receipt(
            current,
            result.vendorSessionId ?? undefined,
            result.vendorTurnId ?? undefined,
          );
          const replyText = (result.text || slot.draft || "").trim();
          const denied = !!get("SELECT 1 FROM approvals WHERE dispatchId=? AND decision='deny' LIMIT 1", id);
          const toolFailure = !!get("SELECT 1 FROM events WHERE segmentId=? AND type='tool.finished' AND json_extract(payload,'$.dispatchId')=? AND COALESCE(json_extract(payload,'$.ok'),json_extract(payload,'$.success'))=0 LIMIT 1",d.segmentId,id);
          const kind = result.status !== "completed" ? result.status : !replyText ? "no_output" : denied || toolFailure ? "partial" : "reply";
          if (replyText)
            append(d.taskId, d.segmentId, "agent.message", {
              text: result.text || slot.draft,
              incomplete: kind!=="reply",
              ...(env.research ? { research: env.research } : {}),
              ...(slot.thinking ? { thinkingText: slot.thinking } : {}),
              dispatchId: id,
            });
          recordObservation(afterObservation,!!beforeObservation && !!afterObservation);
          if (snapshot?.baselineAvailable)
            append(d.taskId, d.segmentId, "files.snapshot_updated", {
              partial: !!snapshot.partial,
              changedFiles: snapshot.files.filter((f: Row) => typeof f.path === "string" && permitted(f.path)).map((f: Row) => ({
                path: f.path,
                change:
                  f.status === "A"
                    ? "created"
                    : f.status === "D"
                      ? "deleted"
                      : "modified",
              })),
            });
          expire(d, "expired");
          run(
            "UPDATE segments SET status=?,endedAt=? WHERE id=?",
            result.status,
            now(),
            d.segmentId,
          );
          const terminalEvent = append(
            d.taskId,
            d.segmentId,
            "segment." + result.status,
            {
              dispatchId: id,
              message: result.error,
              outcome: {kind,hasReply:!!replyText,denied,toolFailure,dispatchId:id},
              ...(result.status === "failed"
                ? rpcError(
                    Object.assign(
                      new Error(result.error || "ERR_PROVIDER_TURN_FAILED"),
                      result.errorCode ? { code: result.errorCode } : {},
                    ),
                  ).data
                : {}),
              ...(result.status === "interrupted"
                ? { reason: slot.stopReason || "user_stop" }
                : {}),
            },
          );
          if (segment.branchId && result.status === "completed")
            run(
              "UPDATE branches SET lastSeenSeq=MAX(lastSeenSeq,?),revision=revision+1 WHERE id=?",
              terminalEvent.seq,
              segment.branchId,
            );
        });
      } catch (error: any) {
        if (closed || slot.abandoned) return;
        flushDelta(slot);
        const current = required("deliveries", id);
        const received = current.state === "delivered";
        const uncertain =
          retiring ||
          (!received &&
            sending &&
            error?.delivery !== "not_sent" &&
            error?.delivery !== "rejected");
        let processUncertain = false;
        if (!cleaned && slot.handle) {
          try {
            await slot.handle.close();
          } catch {
            processUncertain = true;
          }
        }
        if (closed || slot.abandoned) return;
        const stoppedObservation = beforeObservation && sending && !processUncertain ? await capture("after") : undefined;
        if (closed || slot.abandoned) return;
        transaction(() => {
          if (sending) recordObservation(stoppedObservation,!!stoppedObservation && !uncertain && !processUncertain);
          expire(d, "expired");
          const delivery = received
            ? "delivered"
            : uncertain
              ? "uncertain"
              : "rejected";
          run("UPDATE deliveries SET state=? WHERE id=?", delivery, id);
          if (d.handoffId)
            run(
              "UPDATE handoffs SET state=? WHERE id=?",
              received
                ? "delivered"
                : uncertain
                  ? "delivery_uncertain"
                  : "rejected",
              d.handoffId,
            );
          const status =
            uncertain || processUncertain
              ? "status_uncertain"
              : required("segments", d.segmentId).status === "stopping"
                ? "interrupted"
                : "failed";
          run(
            "UPDATE segments SET status=?,endedAt=? WHERE id=?",
            status,
            now(),
            d.segmentId,
          );
          const lost = [
            "ERR_RESUME_UNSUPPORTED",
            "ERR_BRANCH_UNAVAILABLE",
            "ERR_BRANCH_IDENTITY_CHANGED",
          ].includes(error?.code);
          if (segment.branchId && (status === "status_uncertain" || lost)) {
            const health =
              status === "status_uncertain" ? "uncertain" : "unavailable";
            run(
              "UPDATE branches SET health=?,revision=revision+1 WHERE id=? AND health<>?",
              health,
              segment.branchId,
              health,
            );
          }
          if (!received)
            append(
              d.taskId,
              d.segmentId,
              uncertain ? "delivery.uncertain" : "delivery.rejected",
              { dispatchId: id, message: String(error?.message || error) },
            );
          if (delivery === "rejected" && status !== "status_uncertain") {
            const reason = !sending && error?.code === "ERR_CODEX_WRITER_BUSY"
              ? "codex_writer_busy"
              : env.silent || env.retriedHandoffId ? "silent_handoff_rejected"
                : !d.handoffId ? "turn_rejected" : undefined;
            if (reason) append(d.taskId, d.segmentId, "delivery.draft_available", { dispatchId: id, reason }, false);
          }
          append(d.taskId, d.segmentId, "segment." + status, {
            dispatchId: id,
            message: String(error?.message || error),
            ...rpcError(error).data,
          });
        });
        slots.delete(d.segmentId);
      } finally {
        if (beforeObservation && !afterAttempted) await discardReview?.(reviewInput).catch(() => {});
        clearTimeout(slot.stopTimer);
        clearTimeout(slot.quietTimer);
        slot.quietTimer = undefined;
        slot.deliveryId = undefined;
        slot.draft = "";
        slot.thinking = "";
        if (!closed && !slot.abandoned) {
          let next = "";
          transaction(() => {
            if (!continueQueue) {
              discardQueue(segment.id, "previous_turn_ended");
              return;
            }
            const q = get(
              "SELECT dispatchId FROM queued_prompts WHERE segmentId=? ORDER BY orderId LIMIT 1",
              segment.id,
            );
            if (!q) return;
            next = q.dispatchId;
            run("DELETE FROM queued_prompts WHERE dispatchId=?", next);
            run(
              "UPDATE segments SET status='starting',endedAt=NULL WHERE id=?",
              segment.id,
            );
            append(d.taskId, segment.id, "delivery.dequeued", {
              dispatchId: next,
            });
          });
          if (next) start(next);
          else if (slots.get(segment.id) === slot && slot.handle?.loadSession === true && slot.handle.vendorSessionId) {
            slot.idleTimer = setTimeout(() => {
              if (slots.get(segment.id) === slot && !slot.deliveryId)
                void retire(segment.id).catch(() => {});
            }, idleProviderMs);
            slot.idleTimer.unref();
          }
        }
      }
    }
    slot.promise = execute();
  }
  function canSteer(segmentId: string) {
    const slot = slots.get(segmentId);
    if (!slot?.deliveryId || !slot.handle?.steer) return false;
    return slot.handle.canSteer ? slot.handle.canSteer() : true;
  }
  async function steer(id: string) {
    const d = required("deliveries", id),
      env = JSON.parse(d.envelope),
      slot = slots.get(d.segmentId);
    if (!slot?.deliveryId || !slot.handle?.steer)
      throw new TaskError(
        "ERR_STEER_UNSUPPORTED",
        "此回合无法引导，请选择排队。",
      );
    transaction(() => {
      run(
        "UPDATE deliveries SET state='dispatching' WHERE id=? AND state='pending'",
        id,
      );
      append(d.taskId, d.segmentId, "delivery.dispatching", {
        dispatchId: id,
        behavior: "steer",
      });
    });
    try {
      const result = await slot.handle.steer(
        env.compiledPrompt,
        env.attachments,
      );
      if (!closed)
        transaction(() =>
          receipt(
            required("deliveries", id),
            result.vendorSessionId,
            result.vendorTurnId,
          ),
        );
      return {
        accepted: true,
        modeApplied: "steered",
        dispatchId: id,
        ...result,
      };
    } catch (err: any) {
      const state =
        err?.delivery === "rejected" || err?.delivery === "not_sent"
          ? "rejected"
          : "uncertain";
      if (!closed)
        transaction(() => {
          run("UPDATE deliveries SET state=? WHERE id=?", state, id);
          append(d.taskId, d.segmentId, "delivery." + state, {
            dispatchId: id,
            behavior: "steer",
            message: String(err?.message || err),
          });
          if (state === "rejected")
            append(d.taskId, d.segmentId, "delivery.draft_available", {
              dispatchId: id,
              reason: "steer_rejected",
            }, false);
        });
      throw err;
    }
  }
  async function stop(taskId: string, segmentId: string, keep = "", reason = "user_stop") {
    const seg = required("segments", segmentId),
      slot = slots.get(segmentId);
    if (seg.status === "status_uncertain")
      throw new TaskError("ERR_STATUS_UNCERTAIN", "需核实已有进程与回合。");
    if (!slot?.deliveryId) return { status: "stopped" };
    if (seg.status === "stopping") {
      if (!keep) transaction(() => discardQueue(segmentId, "user_stop"));
      return { status: "stopping" };
    }
    clearTimeout(slot.quietTimer);
    slot.quietTimer = undefined;
    slot.stopReason = reason;
    transaction(() => {
      run("UPDATE segments SET status='stopping' WHERE id=?", segmentId);
      append(taskId, segmentId, "segment.stopping", {
        dispatchId: slot.deliveryId,
        reason,
      });
      expire(required("deliveries", slot.deliveryId!), "expired");
      discardQueue(segmentId, reason, keep);
    });
    // Some upstreams acknowledge the interrupt but never finish the turn.
    // Fence this slot before releasing it so a late reply cannot update a restored branch.
    const id = slot.deliveryId;
    function markUnconfirmed() {
      if (closed || !slot || slot.abandoned || slot.deliveryId !== id || slots.get(segmentId) !== slot) return;
      slot.abandoned = true;
      flushDelta(slot);
      transaction(() => {
        const d = required("deliveries", id!);
        const unsent = d.state === "pending";
        if (d.state === "pending" || d.state === "dispatching") {
          const state = unsent ? "rejected" : "uncertain";
          run("UPDATE deliveries SET state=? WHERE id=?", state, d.id);
          if (d.handoffId) run("UPDATE handoffs SET state=? WHERE id=?", state === "uncertain" ? "delivery_uncertain" : state, d.handoffId);
          append(taskId, segmentId, "delivery." + state, {dispatchId:id, reason:"interrupt_unconfirmed"});
          if (unsent && (!d.handoffId || JSON.parse(d.envelope).silent))
            append(taskId, segmentId, "delivery.draft_available", { dispatchId: d.id, reason: "interrupt_unconfirmed" }, false);
        }
        discardQueue(segmentId, "interrupt_unconfirmed");
        if (unsent) {
          run("UPDATE segments SET status='interrupted',endedAt=? WHERE id=?", now(), segmentId);
          append(taskId, segmentId, "segment.interrupted", { dispatchId: id, reason: slot.stopReason || "user_stop" });
        } else {
          run("UPDATE segments SET status='status_uncertain',endedAt=? WHERE id=?", now(), segmentId);
          if (seg.branchId) run("UPDATE branches SET health='uncertain',revision=revision+1 WHERE id=? AND health<>'uncertain'", seg.branchId);
          append(taskId, segmentId, "segment.status_uncertain", { dispatchId: id, reason: "interrupt_unconfirmed" });
        }
      });
      slots.delete(segmentId);
      clearTimeout(slot.stopTimer);
      slot.controller.abort();
      void slot.handle?.close().catch(() => {});
    }
    slot.stopTimer = setTimeout(markUnconfirmed, 10_000);
    slot.stopTimer.unref();
    if (slot.handle && !slot.retiring)
      void Promise.resolve().then(() => slot.handle!.interrupt()).catch(() => {});
    else slot.controller.abort();
    return {
      status: slots.get(segmentId)?.deliveryId ? "stopping" : "stopped",
    };
  }
  function recover() {
    transaction(() => {
      for (const seg of all(
        "SELECT * FROM segments WHERE active=1 AND status IN('starting','working','paused_approval','stopping')",
      )) {
        discardQueue(seg.id, "host_restart");
        const unfinished = all(
          `SELECT d.* FROM deliveries d WHERE d.segmentId=?
            AND d.state IN('pending','dispatching','delivered')
            AND NOT EXISTS (
              SELECT 1 FROM events e WHERE e.segmentId=d.segmentId
              AND e.type IN('segment.completed','segment.failed','segment.interrupted')
              AND json_extract(e.payload,'$.dispatchId')=d.id
            )`,
          seg.id,
        );
        const unsent = seg.status === "starting" && unfinished.length > 0 &&
          unfinished.every(d => d.state === "pending");
        for (const d of unfinished) {
          expire(d, "expired_on_restart");
          if (d.state === "pending" || d.state === "dispatching") {
            const state = d.state === "pending" ? "rejected" : "uncertain";
            run("UPDATE deliveries SET state=? WHERE id=?", state, d.id);
            if (d.handoffId)
              run(
                "UPDATE handoffs SET state=? WHERE id=?",
                state === "uncertain" ? "delivery_uncertain" : "rejected",
                d.handoffId,
              );
            append(d.taskId, seg.id, "delivery." + state, {
              dispatchId: d.id,
              reason: "host_restart",
            });
            if (state === "rejected" && (!d.handoffId || JSON.parse(d.envelope).silent))
              append(d.taskId, seg.id, "delivery.draft_available", { dispatchId: d.id, reason: "host_restart" }, false);
          }
        }
        if (unsent) {
          run("UPDATE segments SET status='interrupted',endedAt=? WHERE id=?", now(), seg.id);
          append(seg.taskId, seg.id, "segment.interrupted", {
            dispatchId: unfinished.at(-1)?.id, reason: "restart_before_dispatch",
          });
          continue;
        }
        run("UPDATE segments SET status='status_uncertain' WHERE id=?", seg.id);
        if (seg.branchId)
          run(
            "UPDATE branches SET health='uncertain',revision=revision+1 WHERE id=? AND health<>'uncertain'",
            seg.branchId,
          );
        if (seg.vendorSessionId)
          append(seg.taskId, seg.id, "segment.recovered_after_restart", {
            vendorSessionId: seg.vendorSessionId,
            requiresVerification: true,
          });
        append(seg.taskId, seg.id, "segment.status_uncertain", {
          reason: "host_restart",
          vendorSessionId: seg.vendorSessionId,
        });
      }
      // A host can exit after the terminal receipt commits but before dequeue.
      // These requests were never sent. Keep them as drafts for the user.
      for (const q of all("SELECT DISTINCT segmentId FROM queued_prompts")) {
        discardQueue(q.segmentId, "host_restart");
      }
    });
  }
  async function bounded(promises: Promise<unknown>[], ms: number) {
    if (!promises.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(promises),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  }
  async function shutdown() {
    const entries = [...slots.entries()];
    await bounded(
      entries
        .filter(([, s]) => s.deliveryId)
        .map(([id]) => stop(required("segments", id).taskId, id)),
      1500,
    );
    await bounded(
      entries.flatMap(([, s]) => (s.promise ? [s.promise] : [])),
      1500,
    );
    const handles: Promise<void>[] = [];
    for (const [, s] of entries) {
      s.controller.abort();
      if (s.handle) handles.push(s.handle.close());
    }
    await bounded(handles, 3000);
    await bounded(
      entries.flatMap(([, s]) => (s.promise ? [s.promise] : [])),
      1000,
    );
    if (closed) return;
    transaction(() => {
      for (const [id, s] of entries) {
        if (!s.deliveryId) continue;
        const d = required("deliveries", s.deliveryId);
        const seg = required("segments", id);
        const unsent = d.state === "pending";
        expire(d, "expired_on_restart");
        if (["pending", "dispatching"].includes(d.state)) {
          const state = unsent ? "rejected" : "uncertain";
          run("UPDATE deliveries SET state=? WHERE id=?", state, d.id);
          if (d.handoffId)
            run(
              "UPDATE handoffs SET state=? WHERE id=?",
              state === "uncertain" ? "delivery_uncertain" : "rejected",
              d.handoffId,
            );
          append(d.taskId, id, "delivery." + state, {
            dispatchId: d.id,
            reason: "shutdown_without_terminal_receipt",
          });
          if (unsent && (!d.handoffId || JSON.parse(d.envelope).silent))
            append(d.taskId, id, "delivery.draft_available", {
              dispatchId: d.id,
              reason: "shutdown_without_terminal_receipt",
            }, false);
        }
        if (unsent) {
          run("UPDATE segments SET status='interrupted',endedAt=? WHERE id=?", now(), id);
          append(d.taskId, id, "segment.interrupted", {
            dispatchId: d.id,
            reason: "restart_before_dispatch",
          });
          continue;
        }
        run("UPDATE segments SET status='status_uncertain' WHERE id=?", id);
        if (seg.branchId)
          run(
            "UPDATE branches SET health='uncertain',revision=revision+1 WHERE id=? AND health<>'uncertain'",
            seg.branchId,
          );
        if (seg.vendorSessionId)
          append(d.taskId, id, "segment.recovered_after_restart", {
            vendorSessionId: seg.vendorSessionId,
            requiresVerification: true,
          });
        append(d.taskId, id, "segment.status_uncertain", {
          reason: "shutdown_without_terminal_receipt",
          vendorSessionId: seg.vendorSessionId,
        });
      }
    });
  }
  function close() {
    closed = true;
    for (const p of waiting.values()) p.resolve(p.question ? {} : "deny");
    waiting.clear();
    for (const s of slots.values()) {
      clearTimeout(s.deltaTimer);
      clearTimeout(s.stopTimer);
      clearTimeout(s.idleTimer);
      clearTimeout(s.quietTimer);
      s.controller.abort();
      void s.handle?.close().catch(() => {});
    }
  }
  return {
    start,
    stop,
    steer,
    canSteer,
    retire,
    resolveApproval,
    recover,
    close,
    shutdown,
    activeDispatch: (id: string) => slots.get(id)?.deliveryId,
    hasHandle: (id: string) => !!slots.get(id)?.handle,
    busySegment: (id:string) => !!slots.get(id)?.deliveryId,
    activeCount: () => [...slots.values()].filter((s) => s.deliveryId).length,
    thinking: (id: string) => slots.get(id)?.thinking || "",
    draft: (id: string) => slots.get(id)?.draft || "",
    wait: async () => {
      while ([...slots.values()].some((s) => s.deliveryId))
        await Promise.all([...slots.values()].map((s) => s.promise));
    },
  };
}
