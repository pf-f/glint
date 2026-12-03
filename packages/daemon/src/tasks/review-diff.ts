import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { digest, stable } from "../../../core/src/handoff.ts";
import { TaskError } from "../../../protocol/src/tasks.ts";
import { diffHunks } from "./parallel-files-diff.ts";
import { identifier, jsonWrite, readJson } from "./parallel-files-storage.ts";
import { materialScope, observeWorkspace, observationChanges, type Observation, type ObservedChange } from "./file-observation.ts";

export type ReviewInput = {
  taskId: string; dispatchId: string; cwd: string; protectedPaths?: string[];
  readOnly?: boolean; priority?: string[];
};
export type ReviewCapture = { observation: Observation; changes?: ObservedChange[] };
export type CaptureReview = (stage: "before" | "after", input: ReviewInput) => Promise<ReviewCapture | void>;
const limit = 96 * 1024;
export function boundedReview(text: string, sourceDigest = digest(text)) {
  const body = Buffer.from(text, "utf8");
  let outgoing = text;
  if (body.length > limit) {
    const suffix = "\n[冻结材料超出发送容量；本次只发送前面的内容。]\n";
    const available = limit - Buffer.byteLength(suffix);
    let boundary = available;
    while (boundary > 0 && (body[boundary] & 0xc0) === 0x80) boundary--;
    outgoing = body.subarray(0, boundary).toString("utf8") + suffix;
  }
  return { text: outgoing, digest: digest(outgoing), sourceDigest, bytes: Buffer.byteLength(outgoing), truncated: outgoing !== text };
}
type Captured = Awaited<ReturnType<typeof observeWorkspace>>;
function renderDiff(before: Captured, after: Captured, changes: ObservedChange[], input: ReviewInput) {
  const hashes = Object.entries(before.observation.files).map(([path,item]) => [path, item.hash ?? null]);
  const lines = ["Glint 回合差异", "回合：" + input.dispatchId, "基线 SHA-256：" + digest(stable(Object.fromEntries(hashes))), ""];
  if (before.observation.partial || after.observation.partial) lines.push("快照已达容量上限；仅列出有证据的变化。", "");
  for (const {path,kind} of changes) {
    const a = Object.hasOwn(before.observation.files,path) ? before.observation.files[path] : undefined;
    const b = Object.hasOwn(after.observation.files,path) ? after.observation.files[path] : undefined;
    const name = {added:"新增",modified:"修改",deleted:"删除",restored:"还原",metadata:"元数据变化",seen:"首次观察到"}[kind];
    lines.push(path + " [" + name + "]");
    const previous = Object.hasOwn(before.bodies,path) ? before.bodies[path] : null;
    const current = Object.hasOwn(after.bodies,path) ? after.bodies[path] : null;
    if ((a && previous === null) || (b && current === null)) {
      lines.push("内容未展开。SHA-256：" + (a?.hash ?? "—") + " → " + (b?.hash ?? "—"));
    } else {
      try {
        const {hunks} = diffHunks(path, Buffer.from(previous ?? ""), new Map([["after",Buffer.from(current ?? "")]]));
        for (const hunk of hunks) {
          lines.push(`@@ 原文件第 ${hunk.start + 1} 行 @@`);
          for (const [prefix, value] of [["-", hunk.base], ["+",hunk.variants[0].text]]) {
            if (value) lines.push(value.replace(/\r?\n$/, "").split("\n").map(line => prefix + line).join("\n"));
          }
        }
      } catch {
        lines.push("内容未展开。SHA-256：" + (a?.hash ?? "—") + " → " + (b?.hash ?? "—"));
      }
    }
    if (a && b && a.mode !== b.mode) lines.push(`权限：${a.mode.toString(8)} → ${b.mode.toString(8)}`);
    lines.push("");
  }
  const omitted = new Set([...before.observation.omitted,...after.observation.omitted,
    ...[before,after].flatMap(s => Object.entries(s.observation.files).filter(([,e]) => !e.hash).map(([p]) => p))]);
  if (omitted.size) lines.push("未展开文件：" + [...omitted].slice(0,80).join("、") + `（${omitted.size} 项）`);
  return boundedReview(lines.join("\n"));
}

export function createTurnReview(dataDir: string) {
  const dir = join(dataDir, "review-turns");
  const names = ({ taskId, dispatchId }: ReviewInput) => ({
    open: join(dir, identifier(taskId) + "-" + identifier(dispatchId) + ".before.json"),
    completed: join(dir, identifier(taskId) + ".json"),
  });
  const policy = (input: ReviewInput) => digest(stable([...(input.protectedPaths ?? [])].sort()));
  return {
    discard(input: ReviewInput) { return rm(names(input).open,{force:true}); },
    async capture(stage: "before" | "after", input: ReviewInput): Promise<ReviewCapture> {
      const name = names(input);
      if (stage === "before") {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const before = await observeWorkspace(input, !input.readOnly);
        await jsonWrite(name.open, before);
        return { observation: before.observation };
      }
      try {
        const before = await readJson<Captured>(name.open);
        const after = await observeWorkspace({ ...input, previousPaths: Object.keys(before.observation.files) }, !input.readOnly);
        if (before.observation.cwdId !== after.observation.cwdId) throw new Error("回合执行目录已更换，无法核对。");
        const changes = observationChanges(before.observation, after.observation, materialScope(input.cwd,input.protectedPaths));
        if (!input.readOnly) {
          const frozen = renderDiff(before,after,changes,input);
          await jsonWrite(name.completed, { cwd: input.cwd, dispatchId: input.dispatchId, policy: policy(input), ...frozen });
        }
        return { observation: after.observation, changes };
      } finally { await rm(name.open,{force:true}); }
    },
    async freeze(input: ReviewInput) {
      const value = await readJson<ReviewInput & ReturnType<typeof boundedReview> & {policy?:string}>(names(input).completed).catch(() => null);
      if (!value || value.cwd !== input.cwd || value.dispatchId !== input.dispatchId || value.digest !== digest(value.text) ||
          (value.policy ? value.policy !== policy(input) : !!input.protectedPaths?.length))
        throw new TaskError("ERR_REVIEW_SCOPE", "本回合没有适用当前目录保护的已核对差异。可选择当前项目快照。");
      if (value.sourceDigest && Buffer.byteLength(value.text) <= limit)
        return {text:value.text,digest:value.digest,sourceDigest:value.sourceDigest,bytes:Buffer.byteLength(value.text),truncated:!!value.truncated};
      return boundedReview(value.text);
    },
  };
}
