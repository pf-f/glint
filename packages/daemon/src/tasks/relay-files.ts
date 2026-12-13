import { attachmentLimits } from "../../../core/src/attachments.ts";
import { digest } from "../../../core/src/handoff.ts";
import { parseAttachmentReference } from "../../../protocol/src/attachment-upload.ts";
import { TaskError, type FrozenAttachment } from "../../../protocol/src/tasks.ts";
import { verifyHostAttachment } from "../attachment-upload.ts";
import { userPayload, userTurn } from "./chat-history.ts";
import type { openStore } from "./store.ts";

type Store = ReturnType<typeof openStore>;
type Candidate = { path: string; name: string; sha256: string; selected: boolean; seq: number; position: number; size?: number };

// Only user uploads are portable. Never infer permission to re-read a workspace
// file, a rejected message, or the contents of a manually edited handoff.
function* candidates(store: Store, taskId: string, through: number, liveDispatchId?: string) {
  // A manual handoff or official-app turn counts as the latest turn even
  // though it offers no reusable uploads. Older files must stay opt-in.
  const messages = store.db.prepare(`SELECT e.seq,d.id,
    CASE WHEN d.state='delivered' AND (d.handoffId IS NULL OR json_extract(e.payload,'$.silent'))
      THEN json_extract(${userPayload},'$.attachments') END AS files
    FROM events e LEFT JOIN deliveries d ON d.id=json_extract(e.payload,'$.dispatchId') AND d.taskId=e.taskId
    WHERE e.taskId=? AND e.seq<=? AND ${userTurn}
    AND (d.state='delivered' OR json_extract(e.payload,'$.dispatchId') IS NULL
      OR (d.state='dispatching' AND d.id=?))
    ORDER BY e.seq DESC LIMIT 64`);
  let latest = true;
  const seen = new Set<string>();
  for (const row of messages.iterate(taskId, through, through, liveDispatchId ?? null)) {
    const files = JSON.parse(String(row.files || "[]"));
    if (!Array.isArray(files)) continue;
    for (const [index, file] of files.entries()) {
      const ref = typeof file?.path === "string" && parseAttachmentReference(file.path);
      if (!ref || ref.name !== file.name || !file.sha256) continue;
      const key = JSON.stringify([ref.name, file.sha256]);
      if (seen.has(key)) continue;
      seen.add(key);
      const item: Candidate = {
        path: file.path, name: ref.name, sha256: file.sha256, selected: latest, seq: Number(row.seq),
        position: index + 1, size: file.size,
      };
      yield { item, dispatch: String(row.id) };
      if (seen.size >= attachmentLimits.count) return;
    }
    latest = false;
  }
}

export function relayFiles(store: Store, taskId: string, through: number, liveDispatchId?: string) {
  return Array.from(candidates(store, taskId, through, liveDispatchId), ({ item }) => item);
}

const unavailable = () => new TaskError("ERR_RELAY_FILE_STALE", "历史附件不可用，请取消勾选或重新添加。");

export function checkFileBudget(files: Pick<FrozenAttachment, "size" | "storage">[]) {
  const total = files.reduce((n, f) => n + f.size, 0);
  const inline = files.reduce((n, f) => n + (f.storage ? 0 : f.size), 0);
  if (files.length > attachmentLimits.count || total > attachmentLimits.totalBytes || inline > attachmentLimits.inlineTotalBytes)
    throw new TaskError("ERR_ATTACHMENTS", "引用与新增附件超出单次发送限制，请减少文件。");
}

// Resolve selected files against the original delivery, never a path supplied
// by the client. Small files survive expiry of the transient upload directory.
export function restoreRelayFiles(store: Store, dataDir: string, taskId: string | undefined, through: number | undefined,
  selection: unknown, added: FrozenAttachment[]) {
  if (selection === undefined || (Array.isArray(selection) && !selection.length)) return added;
  if (!Array.isArray(selection) || selection.length > attachmentLimits.count || !taskId || through == null) throw unavailable();
  const choices = Array.from(candidates(store, taskId, through));
  const files = [...added];
  let lastId = "", original: FrozenAttachment[] = [];
  for (const pick of selection) {
    const match = choices.find(({ item }) => item.path === pick?.path && item.sha256 === pick.sha256);
    if (!match) throw unavailable();
    // An explicit fresh upload takes precedence over an identical automatic
    // selection. Different revisions of the same filename remain distinct.
    if (added.some(f => f.name === match.item.name && f.sha256 === match.item.sha256)) continue;
    if (files.some(f => f.path === pick.path)) throw unavailable();
    if (lastId !== match.dispatch) {
      lastId = match.dispatch;
      original = JSON.parse(store.required("deliveries", lastId).envelope).attachments;
    }
    const file = original.find(f => f.path === pick.path && f.sha256 === pick.sha256 && f.name === match.item.name);
    if (!file) throw unavailable();
    if (file.storage === "host_file") verifyHostAttachment(dataDir, file);
    else if (digest(Buffer.from(file.bytesBase64, "base64")) !== file.sha256) throw unavailable();
    files.push(file);
    checkFileBudget(files);
  }
  return files;
}
