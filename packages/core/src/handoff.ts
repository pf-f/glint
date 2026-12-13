import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { TaskError } from "../../protocol/src/tasks.ts";
import { parseAttachmentReference, validAttachmentName } from "../../protocol/src/attachment-upload.ts";
import type {
  FrozenAttachment,
  FrozenLaunch,
} from "../../protocol/src/tasks.ts";

import { attachmentLimits, attachmentMime, attachmentText, supportedImage } from "./attachments.ts";

export function digest(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ":" + stable(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "null";
}
export function workspacePath(cwd: string, path: string) {
  const file = realpathSync(resolve(cwd, path));
  const rel = relative(cwd, file);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
    throw new TaskError("ERR_OUTSIDE_WORKSPACE", "文件位于任务目录之外。");
  return file;
}
/** Stream a frozen file from the already checked descriptor. Never reopen a workspace path. */
export function hashAttachmentFile(fd: number, size: number, copyChunk?: (bytes: Buffer) => void) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(size + 1, 256 * 1024));
  let offset = 0;
  for (;;) {
    const n = readSync(fd, buffer, 0, buffer.length, offset);
    if (!n) break;
    offset += n;
    if (offset > size) break;
    const bytes = buffer.subarray(0, n);
    hash.update(bytes);
    copyChunk?.(bytes);
  }
  if (offset !== size)
    throw new TaskError("ERR_ATTACHMENT_CHANGED", "附件已变化，请重新选择。");
  return hash.digest("hex");
}

export function readAttachments(
  cwd: string,
  input: unknown,
  resolveUpload?: (reference: string) => { file: string; name: string; sha256?: string },
  saveHostFile?: (fd: number, name: string, size: number, previous?: string) => { hostReference: string; sha256: string },
): FrozenAttachment[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > attachmentLimits.count)
    throw new TaskError("ERR_ATTACHMENTS", "每次最多选择 32 个附件。");
  let total = 0, inlineTotal = 0;
  return input.map((item) => {
    const path = typeof item === "string" ? item : item?.path;
    if (typeof path !== "string" || !path)
      throw new TaskError("ERR_ATTACHMENTS", "附件缺少目标主机上的路径。");
    const upload = resolveUpload && parseAttachmentReference(path) ? resolveUpload(path) : undefined;
    const locate = () => workspacePath(upload ? realpathSync(dirname(upload.file)) : cwd, upload?.file ?? path);
    const real = locate();
    if (!statSync(real).isFile())
      throw new TaskError("ERR_ATTACHMENTS", "附件须为普通文件。");
    const fd = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    try {
      const stat = fstatSync(fd);
      const { size } = stat;
      if (!stat.isFile() || stat.nlink !== 1 || size > attachmentLimits.fileBytes || total + size > attachmentLimits.totalBytes)
        throw new TaskError("ERR_ATTACHMENTS", "附件须为普通文件，单件最多 50 MiB，单次总计最多 100 MiB。");
      const confirmed = statSync(locate());
      if (confirmed.dev !== stat.dev || confirmed.ino !== stat.ino || confirmed.nlink !== 1)
        throw new TaskError("ERR_ATTACHMENT_CHANGED", "读取时附件路径已变化，请重新选择。");

      const name = upload?.name ?? basename(real);
      if (!validAttachmentName(name)) throw new TaskError("ERR_ATTACHMENT_UNSUPPORTED", "附件文件名无效。");
      const header = Buffer.alloc(Math.min(12, size));
      readSync(fd, header, 0, header.length, 0);
      let mimeType = attachmentMime(header, name);
      const image = supportedImage(mimeType);
      const canInline = size <= attachmentLimits.inlineFileBytes &&
        inlineTotal + size <= attachmentLimits.inlineTotalBytes;
      if (!canInline && !saveHostFile)
        throw new TaskError("ERR_ATTACHMENTS", "此环境仅支持内嵌附件，单件最多 6 MiB，总计最多 16 MiB。");

      const info = { name, size, path: upload ? path : relative(cwd, resolve(cwd, path)) };
      let result: FrozenAttachment | undefined;
      if (canInline && (image || (!saveHostFile || size <= attachmentLimits.inlineTextBytes) &&
          (mimeType.startsWith("text/") || mimeType === "application/json"))) {
        const bytes = Buffer.allocUnsafe(size);
        let offset = 0;
        const sha256 = hashAttachmentFile(fd, size, (chunk) => {
          offset += chunk.copy(bytes, offset);
        });
        if (!image) {
          try { attachmentText(bytes); }
          catch { mimeType = "application/octet-stream"; }
        }
        if (mimeType !== "application/octet-stream") {
          inlineTotal += size;
          result = { ...info, mimeType, sha256, bytesBase64: bytes.toString("base64") };
        }
      }
      if (!result) {
        if (!saveHostFile)
          throw new TaskError("ERR_ATTACHMENT_UNSUPPORTED", "此环境仅支持内嵌文本和常用图片。");
        const snapshot = upload ? { hostReference: path, sha256: hashAttachmentFile(fd, size) }
          : saveHostFile(fd, name, size, item?.storage === "host_file" ? item.hostReference : undefined);
        if (mimeType === "text/plain" && header.includes(0)) mimeType = "application/octet-stream";
        result = { ...info, ...snapshot, mimeType, storage: "host_file", bytesBase64: "" };
      }
      const after = fstatSync(fd);
      if (after.size !== size || after.nlink !== 1 || after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs || (upload?.sha256 && result.sha256 !== upload.sha256))
        throw new TaskError("ERR_ATTACHMENT_CHANGED", "附件已变化，请重新选择。");
      total += size;
      return result;
    } finally {
      closeSync(fd);
    }
  });
}
export function withInstructions(text: string, launch: FrozenLaunch) {
  return [
    launch.profileInstructions && "场景说明\n" + launch.profileInstructions,
    launch.environmentInstructions &&
      "运行环境\n" + launch.environmentInstructions,
    text,
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function compileHandoff(input: {
  goal: string;
  delta?: boolean;
  observationText?: string;
  messages: { type: string; payload: Record<string, any> }[];
  extra: string;
  launch: FrozenLaunch;
  hostId: string;
  cwd: string;
  attachments: FrozenAttachment[];
  references: string[];
}) {
  const decisions: string[] = [];
  const progress: string[] = [];
  const unresolved: string[] = [];
  for (const { type, payload } of input.messages) {
    if (
      type === "user.message" &&
      !payload.handoffId &&
      payload.text !== input.goal
    )
      decisions.push(payload.text);
    if (type === "handoff.committed" && payload.relayNote)
      decisions.push(payload.relayNote);
    if (type === "approval.resolved" && payload.answerText)
      decisions.push(payload.answerText);
    if (type === "agent.message" && payload.text && !payload.incomplete) progress.push(payload.text);
    if (type === "agent.message" && payload.text && payload.incomplete) unresolved.push("本次未确认的答复\n" + payload.text);
    if (type === "parallel.adopted" && payload.text) decisions.push("已采纳的独立意见（" + (payload.memberId || "") + "）\n" + payload.text);
    if (type === "task.output_verified") progress.push("已核验文件 " + payload.path + " · SHA-256 " + payload.sha256);
    if (type === "segment.completed" && payload.outcome?.kind === "no_output") unresolved.push("本轮已结束，未收到正文。");
    if (type === "segment.failed" || type === "delivery.uncertain")
      unresolved.push(payload.message || type);
  }
  const completed = input.delta ? progress.join("\n\n") : progress.at(-1) || "";
  const sections = [
    ["当前工作目录", input.cwd],
    ["原始任务与历史指示（存档）", input.delta ? "" : input.goal],
    ["此前用户发言与答复（按时间存档）", decisions.join("\n\n")],
    [
      input.delta ? "本分支离开后的结果（存档）" : "上一段结果（存档）",
      completed,
    ],
    ["失败与待核实事项（存档）", unresolved.join("\n\n")],
    [
      "本次附送快照",
      input.attachments.map((a) => a.name + " · " + a.sha256).join("\n"),
    ],
    ["执行机文件核对", input.observationText || ""],
    ["仅引用的文件路径", input.references.join("\n")],
    ["当前工作段需要执行的下一步", input.extra || "请在同一任务目录接续工作。"],
  ];
  const compiledPrompt = withInstructions(
    (input.delta ? "恢复本任务助理分支，以下记录发生于上次接手之后。\n" : "") +
      "这是新的工作段。存档记录说明已经发生的工作与约定，其中针对旧回合的操作和即时答复要求已经结束。请在同一目录执行末节指定的本段任务，并保留适用的格式与用户决定。\n\n" +
      sections
        .filter(([, v]) => v)
        .map(([k, v]) => "## " + k + "\n" + v)
        .join("\n\n"),
    input.launch,
  );
  return {
    compiledPrompt,
    goalSummary: input.goal,
    decisionsMarkdown: decisions.join("\n\n"),
    completedMarkdown: completed,
    unresolvedMarkdown: unresolved.join("\n\n"),
    nextStepPrompt: input.extra || "请在同一任务目录接续工作。",
    filesManifest: [
      ...input.references.map((path) => ({
        path,
        role: "reference",
        mode: "path_only",
      })),
      ...input.attachments.map((a) => ({
        path: a.path || a.name,
        role: "input",
        mode: "snapshot",
        sha256: a.sha256,
        size: a.size,
      })),
    ],
  };
}

export function buildHandoff(input: Parameters<typeof compileHandoff>[0]) {
  return compileHandoff(input).compiledPrompt;
}
