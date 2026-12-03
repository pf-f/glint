import { relative } from "node:path";
import {
  digest,
  readAttachments,
  stable,
  workspacePath,
} from "../../../core/src/handoff.ts";
import { ulid } from "../../../core/src/ulid.ts";
import { TaskError } from "../../../protocol/src/tasks.ts";
import type { openStore, Row } from "./store.ts";

export function taskReferences(store: ReturnType<typeof openStore>) {
  function prepare(p: Row) {
    const source = store.required("tasks", p.sourceTaskId);
    const seq = p.sourceSeq ?? source.lastEventSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > source.lastEventSeq)
      throw new TaskError("ERR_INVALID", "来源游标无效。");
    for (const k of ["eventIds", "references", "attachments"])
      if (
        p[k] !== undefined &&
        (!Array.isArray(p[k]) ||
          p[k].length > 100 ||
          p[k].some((v: unknown) => typeof v !== "string" || !v))
      )
        throw new TaskError("ERR_INVALID", "请选择有效的消息与文件。");
    const events = Array.from(new Set<string>(p.eventIds ?? []))
      .map((id) => {
        const row = store.get(
          "SELECT id,seq,type,json_extract(payload,'$.text') AS text FROM events WHERE taskId=? AND id=? AND seq<=? AND type IN ('user.message','agent.message')",
          source.id,
          id,
          seq,
        );
        if (!row || typeof row.text !== "string")
          throw new TaskError(
            "ERR_INVALID",
            "所选事件不是该来源任务的可引用消息。",
          );
        return row;
      })
      .sort((a, b) => a.seq - b.seq);
    const references = Array.from(new Set<string>(p.references ?? [])).map(
      (file) => relative(source.cwd, workspacePath(source.cwd, file)),
    );
    const attachments = readAttachments(source.cwd, p.attachments);
    if (!events.length && !references.length && !attachments.length)
      throw new TaskError("ERR_INVALID", "请明确选择要引用的材料。");
    const compiledPrompt = [
      ...events.map((e) => e.type + " · " + e.seq + "\n" + e.text),
      ...references.map((file) => "路径：" + file),
      ...attachments.map((a) => "附件：" + a.name + " · " + a.sha256),
    ].join("\n\n");
    const envelope = {
      sourceTaskId: source.id,
      sourceSeq: seq,
      workspaceId: source.workspaceId,
      cwd: source.cwd,
      events,
      references,
      attachments,
      compiledPrompt,
    };
    const bytes = stable(envelope),
      hash = digest(bytes),
      id = ulid();
    store.run(
      "INSERT INTO referenceSnapshots(id,sourceTaskId,sourceSeq,envelope,digest,createdAt) VALUES(?,?,?,?,?,?)",
      id,
      source.id,
      seq,
      bytes,
      hash,
      new Date().toISOString(),
    );
    return {
      reference: {
        ...envelope,
        attachments: attachments.map(({ bytesBase64, ...a }) => a),
        id,
        digest: hash,
      },
    };
  }
  function load(p: Row, cwd: string, newScratch: boolean) {
    if (!p.referenceId && !p.referenceDigest) return;
    if (
      typeof p.referenceId !== "string" ||
      typeof p.referenceDigest !== "string"
    )
      throw new TaskError("ERR_REFERENCE_STALE", "缺少引用标识或指纹。");
    const r = store.required("referenceSnapshots", p.referenceId);
    const env = JSON.parse(r.envelope);
    const portableScratch = newScratch && !env.references.length && !!store.get(
      "SELECT 1 FROM tasks t JOIN workspaces w ON w.id=t.workspaceId WHERE t.id=? AND w.id=? AND w.cwd=? AND w.isScratch=1",
      r.sourceTaskId, env.workspaceId, env.cwd,
    );
    if (
      r.digest !== p.referenceDigest ||
      (env.cwd !== cwd && !portableScratch) ||
      r.digest !== digest(r.envelope)
    )
      throw new TaskError(
        "ERR_REFERENCE_STALE",
        "引用指纹或目标工作区不一致。",
      );
    return env;
  }
  return { prepare, load };
}
