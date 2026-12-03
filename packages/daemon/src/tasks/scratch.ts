import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TaskError } from "../../../protocol/src/tasks.ts";

export function scratchFolderName(requestId: string) {
  return createHash("sha256").update(requestId).digest("hex").slice(0, 32);
}

export async function ensureScratchDirectory(path: string) {
  const root = dirname(path);
  const canonicalRoot = join(await realpath(dirname(root)), basename(root));
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (await realpath(root) !== canonicalRoot)
    throw new TaskError("ERR_INVALID", "无项目聊天的存储目录已被重定向。");
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (await realpath(path) !== join(canonicalRoot, basename(path)))
    throw new TaskError("ERR_INVALID", "无项目聊天的工作目录已被重定向。");
}

// 1.6.1 assigned the first 32 hex digits of sha256(create request ID) under
// the host's drafts directory. Require the original creation receipt as well
// as the exact canonical path, so user folders with similar names stay put.
export function recognizeLegacyScratch(db: DatabaseSync, root: string) {
  const parent = join(realpathSync(dirname(root)), basename(root));
  const candidates = new Map(db.prepare(
    "SELECT id,cwd FROM workspaces WHERE length(cwd)=length(?)+33 AND substr(cwd,1,length(?))=?",
  ).all(parent, parent, parent).map(w => [String(w.cwd), w.id]));
  if (!candidates.size) return;
  const mark = db.prepare("UPDATE workspaces SET isScratch=1 WHERE id=?");
  for (const cmd of db.prepare(`
    SELECT c.id, t.workspaceId, json_extract(c.result,'$.task.cwd') AS originalCwd
    FROM commands c JOIN tasks t ON t.id=json_extract(c.result,'$.task.id')
    WHERE json_type(c.result,'$.initialEvents')='array'
      AND json_type(c.result,'$.dispatchId')='text'
  `).iterate()) {
    const path = join(parent, scratchFolderName(String(cmd.id)));
    if (cmd.originalCwd === path && candidates.get(path) === cmd.workspaceId)
      mark.run(cmd.workspaceId);
  }
}
