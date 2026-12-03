import { TaskError, type ProviderId } from "../../../protocol/src/tasks.ts";
import type { NativeSnapshot } from "../providers/native-access.ts";
import type { openStore, Row } from "./store.ts";

export type InspectNative = (provider: ProviderId, id: string, cwd: string, after?: string | null) => Promise<NativeSnapshot & {binary:string}>;
export function nativeHandoffs(store: ReturnType<typeof openStore>, inspect?: InspectNative) {
  const { all, get, run, transaction, append } = store;
  const transitioning = new Set<string>();
  const key = (id: string) => "nativeHandoff:" + id;
  function current(id: string) {
    const row = get("SELECT value FROM metadata WHERE key=?", key(id));
    return row ? JSON.parse(row.value) : null;
  }
  const unavailable = () => new TaskError("ERR_NATIVE_UNAVAILABLE", "当前工作段没有可以在官方应用中接续的会话。");
  const pending = (id: string) => !!get("SELECT 1 FROM deliveries WHERE taskId=? AND state IN ('pending','dispatching')", id);
  async function open(task: Row, seg: Row, retire: () => Promise<void>, recheck: () => void) {
    if (!inspect || !seg.vendorSessionId) throw unavailable();
    if (transitioning.has(task.id) || current(task.id) || pending(task.id) || !["completed","failed","interrupted"].includes(seg.status))
      throw new TaskError("ERR_NATIVE_SESSION_BUSY","请先结束当前回合。");
    transitioning.add(task.id);
    try {
      // Retire the Glint client before the official app resumes. Coming back will reload persisted history.
      await retire();
      const view = await inspect(seg.providerId, seg.vendorSessionId, task.cwd);
      recheck();
      if (pending(task.id)) throw new TaskError("ERR_NATIVE_SESSION_BUSY","仍有等待发送的消息。");
      transaction(() => {
        run("INSERT INTO metadata(key,value) VALUES(?,?)", key(task.id), JSON.stringify({segmentId:seg.id,cursor:view.cursor, title:view.title}));
        append(task.id, seg.id, "session.external_opened", {}, false);
      });
      return {providerId:seg.providerId, vendorSessionId:seg.vendorSessionId, binary:view.binary, cwd:task.cwd};
    } finally { transitioning.delete(task.id); }
  }
  async function resume(task: Row, seg: Row, release: boolean) {
    const marker = current(task.id);
    if (!marker || !inspect || !seg.vendorSessionId || marker.segmentId !== seg.id) throw unavailable();
    if (transitioning.has(task.id)) throw new TaskError("ERR_NATIVE_SESSION_BUSY","官方会话正在同步。");
    transitioning.add(task.id);
    try {
      let view: NativeSnapshot;
      try { view = await inspect(seg.providerId, seg.vendorSessionId, task.cwd, marker.cursor); }
      catch (error) {
        if (!release || (error as {code?:string}).code === "ERR_NATIVE_SESSION_BUSY") throw error;
        view = { gap:true, cursor:null, messages:[] };
      }
      transaction(() => {
        for (const message of view.messages)
          append(task.id,seg.id,message.role === "user" ? "user.message" : "agent.message", {
            text:message.text, ...(message.turnId ? {nativeTurnId:message.turnId} : {nativeHistoryIndex:message.historyIndex}), source:"official",
          });
        const last = append(task.id,seg.id,"session.external_returned",{historyGap:view.gap, messages:view.messages.length});
        if (seg.branchId) run("UPDATE branches SET lastSeenSeq=MAX(lastSeenSeq,?),revision=revision+1 WHERE id=?",last.seq,seg.branchId);
        run("DELETE FROM metadata WHERE key=?", key(task.id));
      });
      return { historyGap:view.gap, messages:view.messages.length };
    } finally { transitioning.delete(task.id); }
  }
  return {
    current, open, resume,
    locked: (id:string) => transitioning.has(id) || !!current(id),
    // Held workspaces participate in the existing one-writer lease even when the Glint CLI has retired.
    owners: () => all("SELECT t.id,t.cwd,t.title FROM metadata m JOIN tasks t ON m.key='nativeHandoff:'||t.id WHERE m.key LIKE 'nativeHandoff:%'"),
  };
}
