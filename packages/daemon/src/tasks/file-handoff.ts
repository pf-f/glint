import type { Row, openStore } from "./store.ts";
import { executionIdentity } from "./worktrees.ts";
import {
  materialScope, observeWorkspace, observationChanges, observationKey, observationLabel,
  summarizeObservation, type ObservationPoint, type ObservedChange,
} from "./file-observation.ts";

type Store = ReturnType<typeof openStore>;
type HandoffInput = {
  taskId: string; cwd: string; branchId?: string; locks: string[];
  references: string[]; attachments?: string[]; observedPaths: string[]; selectedOnly: boolean;
};

export async function handoffObservation(store: Store, input: HandoffInput) {
  const {taskId,cwd,branchId} = input;
  const allowed = materialScope(cwd,input.locks);
  const cwdId = executionIdentity(cwd);
  function point(branch?: string): ObservationPoint | undefined {
    const row = store.get("SELECT value FROM metadata WHERE key=?", observationKey(taskId,cwdId,branch));
    return row ? JSON.parse(row.value) : undefined;
  }
  const initial = point(), previous = branchId ? point(branchId) : initial;
  const selected = new Set([...input.references,...(input.attachments ?? [])].filter(allowed));
  const candidates = [...new Set([...selected, ...input.observedPaths])].filter(allowed);
  const {observation} = await observeWorkspace({
    cwd, protectedPaths: input.locks, priority: candidates, entryLimit: 192,
    previousPaths: previous ? Object.keys(previous.observation.files) : [],
  });
  const changes: {path:string; kind:ObservedChange["kind"] | "legacy"}[] = previous
    ? observationChanges(previous.observation,observation,allowed, initial?.observation)
    : candidates.map(path => ({ path,kind:"legacy" }));
  const included = changes.filter(c => !input.selectedOnly || selected.has(c.path));
  const entries = [];
  let bytes = 0;
  for (const change of included) {
    const n = Buffer.byteLength(change.path) + 64;
    if (entries.length >= 100 || bytes + n > 24 * 1024) break;
    bytes += n;
    entries.push(change);
  }
  const coverage = summarizeObservation(observation);
  const selectedFiles = [...selected].map(path => {
    const file = Object.hasOwn(observation.files,path) ? observation.files[path] : undefined;
    return { path, status: file?.hash ? "内容已核对" : file ? "仅元数据" : observation.absent.includes(path) ? "路径已不存在" : "未覆盖" };
  });
  const lines = [
    previous
      ? (branchId ? "相较于本分支上次回合的执行机文件观察" : "相较于任务初始文件观察") + "（事件 " + previous.seq + "）。"
      : "缺少可比较的历史文件指纹；已知路径可能已多次编辑，依赖时请重新核对。",
    ...selectedFiles.map(f => "选中材料 · " + f.path + " · " + f.status),
    ...entries.map(c => (c.kind === "legacy" ? "历史路径，变化待核实" : observationLabel[c.kind]) + " · " + c.path),
    "本次已核对 " + coverage.hashed + " 个文件的内容，" + coverage.metadata + " 个仅记录元数据，" +
      coverage.omitted + " 项无法核对。" + (coverage.partial ? "扫描达到范围上限。" : "") +
      "受保护、凭据及忽略项不采集。文件观察不代表助理已读取内容。",
  ];
  if (entries.length < included.length) lines.push("还有 " + (included.length - entries.length) + " 项未列入本次交接。");
  return { coverage, selected:selectedFiles, previousSeq: previous?.seq ?? null, previousDispatchId: previous?.dispatchId ?? null,
    entries, omittedChanges:included.length - entries.length, text:lines.join("\n") };
}

export function saveObservation(store: Store, taskId: string, branchId: string | undefined, point: ObservationPoint, initial = false) {
  const key = observationKey(taskId,point.observation.cwdId,branchId);
  store.run(initial
    ? "INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)"
    : "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  key, JSON.stringify(point));
}

export function permittedLegacyPaths(rows: Row[], allowed: (p:string)=>boolean) {
  const paths = new Set<string>();
  for (const row of rows) {
    const files = JSON.parse(row.payload).changedFiles;
    if (!Array.isArray(files)) continue;
    for (const item of files)
      if (typeof item.path === "string" && allowed(item.path)) paths.add(item.path);
  }
  return [...paths];
}
