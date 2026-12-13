import {
  attachmentNotice,
  chatHistoryLimit,
  curateChatHistory,
  mentionsAttachments,
  unpackChatHistory,
} from "../../../core/src/activity-curator.ts";
import { digest } from "../../../core/src/handoff.ts";
import type { openStore, Row } from "./store.ts";

type Store = ReturnType<typeof openStore>;
type HistoryOptions = { liveDispatchId?: string; mode?: "advanced" | "decisions" };
type Entry = { seq: number; type: string; payload: Row };

// Queueing writes a user.message immediately. Count it at dequeue time so
// forking at the previous reply cannot inherit a future prompt or its files.
// Selecting the delivered user message itself is an explicit exception.
export const userTurn = `(e.type='delivery.dequeued' OR (e.type='user.message'
  AND (e.seq=? OR COALESCE(json_extract(e.payload,'$.behavior'),'direct') NOT IN ('queue','interrupt'))))`;
export const userPayload = `CASE WHEN e.type='delivery.dequeued' THEN (
  SELECT m.payload FROM events m WHERE m.taskId=e.taskId AND m.seq<e.seq AND m.type='user.message'
    AND json_extract(m.payload,'$.dispatchId')=d.id ORDER BY m.seq DESC LIMIT 1
) ELSE e.payload END`;

function relayNote(store: Store, taskId: string, payload: Row) {
  const handoff = store.get(
    `SELECT json_extract(envelope,'$.promptEdited') AS edited,
      json_extract(envelope,'$.userExtraNote') AS note
      FROM handoffs WHERE taskId=? AND id=?`, taskId, payload.handoffId,
  );
  if (!handoff?.edited) return handoff?.note;
  // A preview can be edited in place, or replaced entirely. Never replay the
  // generated archive or the pre-edit instructions as another user turn.
  const prompt = String(payload.text ?? "").replace(/\r\n?/g, "\n");
  const heading = "## 当前工作段需要执行的下一步\n";
  const at = prompt.lastIndexOf(heading);
  if (at >= 0) return prompt.slice(at + heading.length);
  if (!prompt.includes("## 当前工作目录\n") && !prompt.includes("这是新的工作段。")) return prompt;
}

export function originatingReference(store: Store, taskId: string, throughSeq: number, afterSeq = 0) {
  // The frozen source belongs to the fork even when the first prompt was
  // rejected. Looking up the source task would leak later private messages.
  const first = store.get(
    `SELECT seq,json_extract(payload,'$.sourceReference') AS ref FROM events
      WHERE taskId=? AND seq<=? AND seq>? AND type='user.message' ORDER BY seq LIMIT 1`,
    taskId, throughSeq, afterSeq,
  );
  if (!first?.ref) return;
  const ref = JSON.parse(first.ref);
  return { seq: first.seq as number, ...ref };
}

function originatingFork(store: Store, taskId: string, throughSeq: number, afterSeq: number) {
  const ref = originatingReference(store, taskId, throughSeq, afterSeq);
  if (!ref) return;
  const row = store.get(
    "SELECT envelope FROM referenceSnapshots WHERE id=? AND sourceTaskId=? AND sourceSeq=? AND digest=?",
    ref.id, ref.taskId, ref.sourceSeq, ref.digest,
  );
  if (!row || digest(row.envelope) !== ref.digest) return;
  const snapshot = JSON.parse(row.envelope);
  if (snapshot.throughHistory === true && typeof snapshot.compiledPrompt === "string")
    return { seq: ref.seq as number, summary: snapshot.compiledPrompt as string };
}

/** Newest first. A user.message records intent before dispatch, including
 * rejected and queued drafts. Native imports without a dispatch are already
 * part of the conversation. The only in-flight exception is a live fork. */
export function* historyActivity(
  store: Store, taskId: string, throughSeq: number, afterSeq = 0, options: HistoryOptions = {},
): Generator<Entry> {
  // Keep raw tool input/output and reasoning out of both the recap and the
  // in-memory list of materials prepared for an editable handoff.
  const rows = store.db.prepare(`SELECT e.seq,e.type,
    CASE e.type
      WHEN 'tool.finished' THEN json_object(
        'name',e.payload->'name','title',e.payload->'title',
        'ok',e.payload->'ok','success',e.payload->'success','touchedFiles',e.payload->'touchedFiles')
      WHEN 'agent.message' THEN json_object('text',e.payload->'text','incomplete',e.payload->'incomplete')
      WHEN 'approval.resolved' THEN json_object(
        'question',a.title,'decision',a.decision,'answerText',a.answerText)
      WHEN 'delivery.uncertain' THEN json_object('message','上次消息的送达状态未确认。')
      WHEN 'segment.failed' THEN CASE WHEN d.state='delivered' THEN e.payload
        ELSE json_object('message','此前有一条消息未送达。') END
      ELSE ${userPayload}
    END AS payload FROM events e
    LEFT JOIN approvals a ON e.type='approval.resolved' AND a.taskId=e.taskId AND a.id=json_extract(e.payload,'$.approvalId')
    LEFT JOIN deliveries d ON d.taskId=e.taskId AND d.id=COALESCE(a.dispatchId,json_extract(e.payload,'$.dispatchId'))
    WHERE e.taskId=? AND e.seq<=? AND e.seq>?
      AND (${userTurn} OR e.type='approval.resolved'
        OR (? AND e.type IN ('agent.message','tool.finished'))
        OR (? AND e.type IN ('task.output_verified','parallel.adopted','segment.completed','segment.failed','delivery.uncertain')))
      AND (e.type<>'approval.resolved' OR (a.kind='agent_question' AND a.decision='answered'
        AND a.answerText IS NOT NULL AND COALESCE(json_extract(a.detail,'$.isSecret'),0)=0
        AND COALESCE(json_extract(a.detail,'$.is_secret'),0)=0))
      AND (e.type NOT IN ('user.message','delivery.dequeued','agent.message','tool.finished','approval.resolved')
        OR COALESCE(a.dispatchId,json_extract(e.payload,'$.dispatchId')) IS NULL
        OR d.state='delivered' OR (d.state='dispatching' AND d.id=?))
    ORDER BY e.seq DESC`);
  for (const row of rows.iterate(taskId, throughSeq, afterSeq,
    options.mode === "decisions" ? -1 : throughSeq,
    Number(options.mode !== "decisions"), Number(options.mode === "advanced"), options.liveDispatchId ?? null)) {
    if (!row.payload) continue;
    const seq = Number(row.seq), type = row.type === "delivery.dequeued" ? "user.message" : String(row.type);
    const payload: Row = JSON.parse(String(row.payload));
    if (type === "user.message" && payload.handoffId && !payload.silent)
      payload.relayNote = relayNote(store, taskId, payload);
    yield { seq, type, payload };
  }
  const fork = originatingFork(store, taskId, throughSeq, afterSeq);
  if (fork) {
    const text = unpackChatHistory(fork.summary);
    if (text) yield { seq: fork.seq, type: "source.history", payload: { text } };
  }
}

export function collectChatHistory(
  store: Store, taskId: string, throughSeq: number,
  options: { afterSeq?: number; liveText?: string; liveDispatchId?: string } = {},
) {
  function* chat() {
    if (options.liveText) yield { type: "agent.message", payload: { text: options.liveText, live: true } };
    let replyChars = options.liveText?.trim().length ?? 0;
    for (const event of historyActivity(store, taskId, throughSeq, options.afterSeq, options)) {
      yield event;
      if (event.type !== "agent.message" || typeof event.payload.text !== "string") continue;
      replyChars += event.payload.text.trim().length;
      // The replies alone already fill the entire budget. Earlier results
      // cannot fit, but the user's opening request and decisions still matter.
      if (replyChars >= chatHistoryLimit) {
        yield* historyActivity(store, taskId, event.seq - 1, options.afterSeq, { ...options, mode: "decisions" });
        return;
      }
    }
  }
  return curateChatHistory(chat());
}

export function handoffHistory(store: Store, taskId: string, throughSeq: number, afterSeq: number) {
  const events = [...historyActivity(store, taskId, throughSeq, afterSeq, { mode: "advanced" })];
  const notice = events.some(mentionsAttachments) ? attachmentNotice.trim() : "";
  const messages = events.reverse().map(({ type, payload }): Omit<Entry, "seq"> => {
    if (type === "approval.resolved" && payload.question)
      return { type, payload: { answerText: "问题：" + payload.question + "\n用户答复：" + payload.answerText } };
    if (type === "source.history")
      return { type: "handoff.committed", payload: { relayNote: payload.text.replace(attachmentNotice, "") } };
    if (type === "user.message" && payload.handoffId) {
      if (payload.silent) return { type, payload: { text: payload.text } };
      return { type: "handoff.committed", payload: { relayNote: payload.relayNote } };
    }
    return { type, payload };
  });
  return { messages, notice };
}
