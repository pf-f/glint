import { relayFiles } from "./relay-files.ts";
import { relative, sep } from "node:path";
import {
  digest,
  readAttachments,
  stable,
  workspacePath,
} from "../../../core/src/handoff.ts";
import { ulid } from "../../../core/src/ulid.ts";
import { collectChatHistory } from "./chat-history.ts";
import { TaskError, type FrozenAttachment } from "../../../protocol/src/tasks.ts";
import { parseAttachmentReference } from "../../../protocol/src/attachment-upload.ts";
import type { openStore, Row } from "./store.ts";
import { executionIdentity } from "./worktrees.ts";

function selectedText(events: Row[], paths: string[]) {
  return [
    ...events.map(e => e.type + " · " + e.seq + "\n" + e.text),
    ...paths.map(file => "路径：" + file),
  ].join("\n\n");
}

export function taskReferences(
  store: ReturnType<typeof openStore>,
  resolveAttachments: typeof readAttachments = readAttachments,
  materialScopeFor?: (cwd: string) => {
    materialPath: (path: string) => string;
    read: (input: unknown) => FrozenAttachment[];
    sourceAllowed: (path: string) => boolean;
  },
) {
  function projectForWorktree(sourceTaskId: string, cwd: string) {
    const source = store.required("tasks", sourceTaskId);
    const receipt = store.get(
      "SELECT json_extract(payload,'$.worktree.identity') AS identity FROM events WHERE taskId=? AND type='workspace.worktree_created' AND json_extract(payload,'$.worktree.cwd')=?",
      source.id, cwd,
    );
    if (!receipt || (receipt.identity && receipt.identity !== executionIdentity(cwd)))
      throw new TaskError("ERR_WORKTREE_UNAVAILABLE", "该工作树与来源会话不匹配。");
    return source.workspaceId as string;
  }
  function prepare(p: Row, live?: { liveText: string; liveDispatchId?: string }) {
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
          `SELECT e.id,e.seq,e.type,json_extract(e.payload,'$.text') AS text
            FROM events e LEFT JOIN deliveries d ON d.taskId=e.taskId AND d.id=json_extract(e.payload,'$.dispatchId')
            WHERE e.taskId=? AND e.id=? AND e.seq<=? AND e.type IN ('user.message','agent.message')
              AND (json_extract(e.payload,'$.dispatchId') IS NULL OR d.state='delivered')
              AND (json_extract(e.payload,'$.handoffId') IS NULL OR json_extract(e.payload,'$.silent'))
              AND NOT COALESCE(json_extract(e.payload,'$.parallelGenerated'),0)
              AND (COALESCE(json_extract(e.payload,'$.behavior'),'direct') NOT IN ('queue','interrupt')
                OR e.seq=? OR EXISTS (SELECT 1 FROM events sent WHERE sent.taskId=e.taskId AND sent.seq>e.seq
                  AND sent.seq<=? AND sent.type='delivery.dequeued' AND json_extract(sent.payload,'$.dispatchId')=d.id))`,
          source.id,
          id,
          seq,
          seq,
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
    const scope = materialScopeFor?.(source.cwd);
    const references = Array.from(new Set<string>(p.references ?? [])).map(
      (file) => scope ? scope.materialPath(file) : relative(source.cwd, workspacePath(source.cwd, file)),
    );
    const attachments = scope ? scope.read(p.attachments) : resolveAttachments(source.cwd, p.attachments);
    const throughHistory = p.throughHistory === true;
    let worktree: { cwd: string; identity: string; projectWorkspaceId: string } | undefined;
    if (throughHistory && typeof p.worktreeCwd === "string" && p.worktreeCwd) {
      const projectWorkspaceId = projectForWorktree(source.id, p.worktreeCwd);
      worktree = {
        cwd: p.worktreeCwd as string,
        identity: executionIdentity(p.worktreeCwd),
        projectWorkspaceId,
      };
    }
    if (!throughHistory && !events.length && !references.length && !attachments.length)
      throw new TaskError("ERR_INVALID", "请明确选择要引用的材料。");
    const curated = throughHistory ? collectChatHistory(store, source.id, seq, live) : "";
    if (throughHistory && !curated) throw new TaskError("ERR_INVALID", "此位置还没有可分叉的聊天内容。");
    const compiledPrompt = throughHistory ? curated : [
      selectedText(events, references),
      ...attachments.map((a) => "附件：" + a.name + " · " + a.sha256),
    ].filter(Boolean).join("\n\n");
    const envelope = {
      sourceTaskId: source.id,
      sourceSeq: seq,
      workspaceId: source.workspaceId,
      cwd: source.cwd,
      events,
      references,
      attachments,
      compiledPrompt,
      ...(throughHistory ? { throughHistory, relayFiles: relayFiles(store, source.id, seq, live?.liveDispatchId) } : {}),
      ...(worktree ? { worktree } : {}),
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
    const env = JSON.parse(r.envelope) as Row;
    const portableScratch = newScratch && !env.references.length && !!store.get(
      "SELECT 1 FROM tasks t JOIN workspaces w ON w.id=t.workspaceId WHERE t.id=? AND w.id=? AND w.cwd=? AND w.isScratch=1",
      r.sourceTaskId, env.workspaceId, env.cwd,
    );
    if (
      r.digest !== p.referenceDigest ||
      ((env.worktree?.cwd ?? env.cwd) !== cwd && !portableScratch) ||
      r.digest !== digest(r.envelope) ||
      (env.worktree && executionIdentity(cwd) !== env.worktree.identity)
    )
      throw new TaskError(
        "ERR_REFERENCE_STALE",
        "引用指纹或目标工作区不一致。",
      );
    const project = env.throughHistory && !portableScratch && store.get("SELECT cwd FROM workspaces WHERE id=?", env.workspaceId);
    const scope = materialScopeFor?.(env.cwd);
    if (scope && [...env.references, ...env.attachments.map((a: FrozenAttachment) => a.path)]
      .some(path => path && !parseAttachmentReference(path) && !scope.sourceAllowed(path.split(sep).join("/"))))
      throw new TaskError("ERR_HANDOFF_MATERIAL", "材料已被排除或受保护，请重新选择。");
    // A later receipt can change which files appear delivered at the same
    // cursor. The new task may only select files offered in the frozen fork.
    if (env.relayFiles && Array.isArray(p.relayFiles) && p.relayFiles.some((pick: Row) =>
      !env.relayFiles.some((file: Row) => file.path === pick?.path && file.sha256 === pick?.sha256)))
      throw new TaskError("ERR_RELAY_FILE_STALE", "请从分叉时已送达的附件中选择。");
    return {
      projectWorkspaceId: (env.worktree?.projectWorkspaceId || (project && project.cwd !== cwd
        ? env.workspaceId : undefined)) as string | undefined,
      attachments: env.attachments as FrozenAttachment[],
      compiledPrompt: env.compiledPrompt as string,
      selectedText: selectedText(env.events ?? [], env.references),
      sourceTaskId: env.sourceTaskId as string,
      sourceSeq: env.sourceSeq as number,
      throughHistory: env.throughHistory === true,
    };
  }
  return { prepare, load, projectForWorktree };
}
