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
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { TaskError } from "../../protocol/src/tasks.ts";
import type {
  FrozenAttachment,
  FrozenLaunch,
} from "../../protocol/src/tasks.ts";

import { attachmentLimits, attachmentText, supportedImage } from "./attachments.ts";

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
export function readAttachments(
  cwd: string,
  input: unknown,
): FrozenAttachment[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > attachmentLimits.count)
    throw new TaskError("ERR_ATTACHMENTS", "每次最多选择 32 个附件。");
  let total = 0;
  return input.map((item) => {
    const path = typeof item === "string" ? item : item?.path;
    if (typeof path !== "string" || !path)
      throw new TaskError("ERR_ATTACHMENTS", "附件缺少目标主机上的路径。");
    const real = workspacePath(cwd, path);
    if (!statSync(real).isFile())
      throw new TaskError("ERR_ATTACHMENTS", "附件须为普通文件。");
    const fd = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > attachmentLimits.fileBytes || total + stat.size > attachmentLimits.totalBytes)
        throw new TaskError(
          "ERR_ATTACHMENTS",
          "附件须为普通文件，单件最多 6 MiB，单次总计最多 16 MiB。可改为仅引用路径。",
        );
      const confirmed = statSync(workspacePath(cwd, path));
      if (confirmed.dev !== stat.dev || confirmed.ino !== stat.ino || confirmed.nlink !== 1)
        throw new TaskError(
          "ERR_ATTACHMENTS",
          "读取时附件路径已变化，请重新选择。",
        );
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const n = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (!n) break;
        offset += n;
      }
      if (offset !== stat.size)
        throw new TaskError(
          "ERR_ATTACHMENTS",
          "读取时附件大小已变化，请重新预览。",
        );
      const bytes = buffer.subarray(0, offset);
      const mimeType = typeof item?.mimeType === "string" ? item.mimeType : "application/octet-stream";
      if (!supportedImage(mimeType)) {
        try { attachmentText(bytes); }
        catch { throw new TaskError("ERR_ATTACHMENT_UNSUPPORTED", "附件须为 UTF-8 文本或支持的图片，可改为仅引用路径。"); }
      }
      total += bytes.length;
      return {
        name: basename(real),
        path: relative(cwd, resolve(cwd, path)),
        bytesBase64: bytes.toString("base64"),
        mimeType,
        sha256: digest(bytes),
        size: bytes.length,
      };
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
