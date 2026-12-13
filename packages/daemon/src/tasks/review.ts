import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { relative } from "node:path";
import { workspacePath } from "../../../core/src/handoff.ts";
import { TaskError } from "../../../protocol/src/tasks.ts";
import type { openStore, Row } from "./store.ts";

type Store = ReturnType<typeof openStore>;
export function reviewEvidence(store: Store) {
  const { get, all, required } = store;
  function history(p: Row, projectId?: string) {
    if (p.taskId) required("tasks", p.taskId);
    const limit = p.limit ?? 20,
      cursor = p.cursor ?? Number.MAX_SAFE_INTEGER;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0
    )
      throw new TaskError("ERR_INVALID", "历史分页参数无效。");
    const manual =
      "e.type='user.message' AND (json_extract(e.payload,'$.handoffId') IS NULL OR json_extract(e.payload,'$.silent')) AND COALESCE(json_extract(e.payload,'$.parallelGenerated'),0)=0";
    const query = p.taskId
      ? `SELECT e.seq,e.id,e.ts,json_extract(e.payload,'$.text') text FROM events e WHERE e.taskId=? AND ${manual} AND e.seq<? ORDER BY e.seq DESC LIMIT ?`
      : `SELECT e.seq,e.id,e.ts,t.goal text FROM tasks t JOIN events e ON e.seq=(SELECT min(e.seq) FROM events e WHERE e.taskId=t.id AND ${manual}) WHERE t.workspaceId=? AND t.archived=0 AND NOT EXISTS(SELECT 1 FROM parallelMembers m WHERE m.taskId=t.id) AND e.seq<? ORDER BY e.seq DESC LIMIT ?`;
    const rows = all(query, p.taskId || projectId, cursor, limit + 1);
    return {
      items: rows
        .slice(0, limit)
        .map((r) => ({ id: r.id, at: r.ts, text: r.text })),
      nextCursor: rows.length > limit ? rows[limit - 1].seq : null,
    };
  }
  function outcome(segment: Row) {
    const terminal = get(
      "SELECT seq,type,payload FROM events WHERE taskId=? AND segmentId=? AND type IN ('segment.completed','segment.failed','segment.interrupted','segment.status_uncertain') ORDER BY seq DESC LIMIT 1",
      segment.taskId,
      segment.id,
    );
    if (
      !terminal ||
      !["completed", "failed", "interrupted", "status_uncertain"].includes(
        segment.status,
      )
    )
      return { kind: "unknown" };
    const payload = JSON.parse(terminal.payload);
    const file = get(
      "SELECT payload FROM events WHERE taskId=? AND segmentId=? AND type='task.output_verified' AND seq>? AND (json_extract(payload,'$.dispatchId') IS NULL OR json_extract(payload,'$.dispatchId')=?) ORDER BY seq DESC LIMIT 1",
      segment.taskId,
      segment.id,
      terminal.seq,
      payload.dispatchId ?? null,
    );
    if (file) {
      const artifact = JSON.parse(file.payload), turn = payload.outcome;
      return { ...turn, ...artifact, kind: turn?.kind === "partial" || segment.status !== "completed"
        ? turn?.kind ?? segment.status : "verified_file", turnStatus: segment.status };
    }
    if (payload.outcome) return payload.outcome;
    if (segment.status !== "completed")
      return {
        kind:
          segment.status === "status_uncertain" ? "unknown" : segment.status,
      };
    const msg =
      payload.dispatchId &&
      get(
        "SELECT id FROM events WHERE taskId=? AND type='agent.message' AND json_extract(payload,'$.dispatchId')=? AND trim(json_extract(payload,'$.text'))<>'' LIMIT 1",
        segment.taskId,
        payload.dispatchId,
      );
    return { kind: msg ? "reply" : "unknown" };
  }
  function drafts(taskId: string) {
    return all(
      `SELECT d.segmentId,d.id,d.envelope FROM events e
      JOIN deliveries d ON d.id=json_extract(e.payload,'$.dispatchId')
      WHERE e.taskId=? AND d.state='rejected'
      AND (d.handoffId IS NULL OR json_extract(d.envelope,'$.silent') OR (e.type='delivery.draft_available' AND json_extract(e.payload,'$.reason')='codex_writer_busy'))
      AND (e.type='delivery.draft_available' OR (e.type='delivery.rejected'
        AND json_extract(d.envelope,'$.behavior') IN ('queue','interrupt')
        AND json_extract(e.payload,'$.reason') IN ('previous_turn_ended','user_stop','host_restart','interrupt_unconfirmed')
        AND NOT EXISTS(SELECT 1 FROM events s WHERE s.taskId=e.taskId
          AND s.type='delivery.dispatching' AND json_extract(s.payload,'$.dispatchId')=d.id)))
      AND NOT EXISTS(SELECT 1 FROM events r WHERE r.taskId=e.taskId AND r.type='delivery.draft_recovered'
        AND json_extract(r.payload,'$.dispatchId')=d.id)
      GROUP BY d.id ORDER BY min(e.seq)`,
      taskId,
    ).map((r) => {
      const env = JSON.parse(r.envelope);
      return {
        dispatchId: r.id,
        segmentId: r.segmentId,
        text: env.displayText ?? env.compiledPrompt,
        state: "draft",
        attachments: env.attachments.map((a: Row) => ({
          name: a.name,
          path: a.path,
          sha256: a.sha256,
        })),
      };
    });
  }
  return { history, outcome, drafts };
}
export async function verifyWorkspaceFile(cwd: string, input: string) {
  const root = await realpath(cwd);
  const path = workspacePath(root, input);
  if (!(await stat(path)).isFile())
    throw new TaskError("ERR_INVALID", "请选择要核验的普通文件。");
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NONBLOCK || 0) |
      (constants.O_NOFOLLOW || 0),
  );
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile())
      throw new TaskError("ERR_INVALID", "请选择要核验的普通文件。");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false }))
      hash.update(chunk);
    const after = await stat(await realpath(workspacePath(root, input)), {
      bigint: true,
    });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new TaskError("ERR_FILE_CHANGED", "核验期间文件有变，请重新核对。");
    return {
      path: relative(root, path),
      size: Number(before.size),
      sha256: hash.digest("hex"),
    };
  } finally {
    await file.close();
  }
}
