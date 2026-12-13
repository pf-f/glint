import { researchTurn } from "./research.ts";
import { researchCheck } from "./research-check.ts";
import { relayFiles, restoreRelayFiles, checkFileBudget } from "./relay-files.ts";
import { reviewEvidence, verifyWorkspaceFile } from "./review.ts";
import { taskBranches, type BranchChoice } from "./branches.ts";
import { taskReferences } from "./reference.ts";
import { ulid } from "../../../core/src/ulid.ts";
import { collectChatHistory, handoffHistory, originatingReference } from "./chat-history.ts";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  compileHandoff,
  digest,
  readAttachments,
  stable,
  withInstructions,
  workspacePath,
} from "../../../core/src/handoff.ts";
import { TaskError } from "../../../protocol/src/tasks.ts";
import { parseAttachmentReference } from "../../../protocol/src/attachment-upload.ts";
import type {
  FrozenLaunch,
  TaskAdapter,
  TaskEvent,
} from "../../../protocol/src/tasks.ts";
import { openStore, workspaceId } from "./store.ts";
import type { Row } from "./store.ts";
import { createRunner } from "./runner.ts";
import type { CaptureReview, ReviewInput } from "./review-diff.ts";
import { materialScope } from "./file-observation.ts";
import { handoffObservation, permittedLegacyPaths } from "./file-handoff.ts";
import { createWorktree, describeGitState, executionIdentity, listExisting, validateWorktree, validateBranchName } from "./worktrees.ts";
import { nativeHandoffs, type InspectNative } from "./native-handoff.ts";
import { workspacePathChecks } from "./workspace-paths.ts";
import { checkedTurnOptions } from "../providers/codex-turn.ts";
import { ensureScratchDirectory, scratchFolderName } from "./scratch.ts";
import { segmentDurations, type TurnEvent, type ApprovalSpan } from "./turn-timing.ts";
import { createParallelService, type ChildLaunch, type ParallelOptions } from "./parallel.ts";

type Params = Record<string, any>;
export interface TaskServiceOptions {
  parallel?: ParallelOptions;
  dataDir: string;
  adapter: TaskAdapter;
  publish?: (event: TaskEvent) => void;
  inspectNativeSession?: InspectNative;
  canArchiveTask?: (taskId: string) => boolean;
  captureReview?: CaptureReview;
  discardReview?: (input: ReviewInput) => Promise<void>;
  beforeFirstTurn?: (input: { taskId: string; cwd: string }) => unknown;
  fileChanges?: (taskId: string) => Promise<Record<string, any>>;
  changedFiles?: (taskId: string, cwd: string) => Promise<string[]> | string[];
  resolveLaunch?: (params: Params) => Promise<FrozenLaunch> | FrozenLaunch;
  resolveAttachments?: typeof readAttachments;
  attachmentDataDir?: string;
}
const terminal = ["completed", "interrupted", "failed"];
const now = () => new Date().toISOString();
function isProcessId(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}
function providerProcessExited(pid: number) {
  try {
    // The recorded PID identifies a detached POSIX group or the Windows
    // wrapper that owns the sole kill-on-close Job handle.
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}
function suggestedTitle(prompt: string) {
  const firstLine = prompt.trim().split(/[\r\n]/, 1)[0]
    .replace(/\b(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-f\d]{12,}|[0-9A-HJKMNP-TV-Z]{26})\b/gi, "…")
    .replace(/\s+/g, " ").trim();
  const chars = Array.from(firstLine);
  return chars.length > 36 ? chars.slice(0, 35).join("") + "…" : firstLine;
}
function text(value: unknown, message: string) {
  if (typeof value !== "string" || !value.trim())
    throw new TaskError("ERR_INVALID", message);
  return value;
}
function number(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new TaskError("ERR_INVALID", "游标或页长无效。");
  return Number(value);
}
function busy() {
  throw new TaskError(
    "ERR_HANDOFF_SOURCE_BUSY",
    "请先等待当前回合结束，或停止并核实当前工作段。",
  );
}
function directory(input: unknown) {
  const path = text(input, "请选择执行机上的工作目录。");
  if (!isAbsolute(path))
    throw new TaskError("ERR_INVALID", "工作目录必须是绝对路径。");
  const cwd = realpathSync(path);
  if (!statSync(cwd).isDirectory())
    throw new TaskError("ERR_INVALID", "请选择目录。");
  return cwd;
}
export function createTaskService(options: TaskServiceOptions) {
  let parallel: ReturnType<typeof createParallelService> | undefined;
  const store = openStore(options.dataDir, (event) => {
    if (event.type.startsWith("segment.")) parallel?.wake(event.segmentId,event.type);
    options.publish?.(event);
  });
  const { hostId, get, all, run, required, transaction, append } = store;
  const attachmentsFor = options.resolveAttachments ?? readAttachments;
  const branches = taskBranches(store),
    references = taskReferences(store, attachmentsFor, cwd => handoffMaterials(cwd, cwd));
  const native = nativeHandoffs(store, options.inspectNativeSession);
  const review = reviewEvidence(store);
  const restoring = new Set<string>();
  const restoreSignal = new AbortController();
  const runner = createRunner(
    store,
    options.adapter,
    options.publish,
    options.beforeFirstTurn,
    options.fileChanges,
    options.captureReview,
    (id,cwd,launch)=>{
      parallel?.assertMemberPolicy(id);
      const task=required("tasks",id);
      if (cwd!==task.cwd) throw new TaskError("ERR_HANDOFF_STALE","任务的执行工作树已变化。");
      if (memberStrategy(id)?.strategy!=="durableCopy" && task.cwd!==projectCwd(task) && (projectHasLocks(cwd) || projectHasLocks(projectCwd(task))))
        throw new TaskError("ERR_WORKTREE_PROTECTED","项目已设置保护，当前工作树不能继续运行。");
      checkConfig(cwd,launch);
    },
    options.discardReview,
  );
  runner.recover();
  const replayTaskId = String(
    get("SELECT value FROM metadata WHERE key='replayTaskId'")?.value || "",
  );
  const changing = new Set<string>();
  const creatingWorktrees = new Map<string,{taskId:string; cwd:string; op:Promise<Params>}>();
  const wsId = (cwd: string): string =>
    get("SELECT id FROM workspaces WHERE cwd=?", cwd)?.id ?? workspaceId(cwd);
  function projectCwd(task: Row): string {
    return task.projectCwd ?? get("SELECT cwd FROM workspaces WHERE id=?",task.workspaceId)?.cwd ?? task.cwd;
  }
  function memberStrategy(taskId: string) {
    return get("SELECT g.sourceTaskId AS parentTaskId, g.id AS parallelGroupId, g.setup, COALESCE(json_extract(g.envelope,'$.strategy'),'snapshot') AS strategy FROM parallelMembers m JOIN parallelGroups g ON g.id=m.groupId WHERE m.taskId=?",taskId);
  }
  function isGitWorkspace(cwd: string) {
    for (let dir = cwd; ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) return true;
      if (dirname(dir) === dir) return false;
    }
  }
  function workspaceView(w: Row) {
    return {
      ...w,
      paths: undefined,
      protectedPaths: JSON.parse(w.paths),
      pinned: !!w.pinned,
      archived: !!w.archived,
      isGitRepo: !!w.isGitRepo,
      isScratch: !!w.isScratch,
      isParallelMember: !!w.isParallelMember,
    };
  }
  function registerWorkspace(cwd: string, launch?: FrozenLaunch) {
    const stamp = now();
    run(
      "INSERT INTO workspaces(id,cwd,displayName,isGitRepo,defaultProfileId,defaultProviderId,defaultEnvKey,createdAt,lastOpenedAt) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(cwd) DO UPDATE SET lastOpenedAt=excluded.lastOpenedAt,isGitRepo=excluded.isGitRepo,defaultProfileId=COALESCE(?,defaultProfileId),defaultProviderId=COALESCE(?,defaultProviderId),defaultEnvKey=CASE WHEN ? THEN excluded.defaultEnvKey ELSE defaultEnvKey END",
      wsId(cwd),
      cwd,
      basename(cwd) || cwd,
      Number(isGitWorkspace(cwd)),
      launch?.profileId || "general",
      launch?.providerId ?? null,
      launch?.envKey ?? null,
      stamp,
      stamp,
      launch?.profileId ?? null,
      launch?.providerId ?? null,
      Number(!!launch),
    );
  }
  function protection(cwd: string): string[] {
    return JSON.parse(
      get("SELECT paths FROM workspaces WHERE cwd=?", cwd)?.paths || "[]",
    );
  }
  function projectHasLocks(cwd:string) {
    const paths=workspacePathChecks();
    return all("SELECT cwd FROM workspaces WHERE paths<>'[]'").some(w=>paths.overlaps(cwd,w.cwd));
  }
  function checkConfig(cwd: string, launch: FrozenLaunch) {
    if (launch.executionCwd && (launch.executionCwd!==cwd || launch.workspaceIdentity!==executionIdentity(cwd)))
      throw new TaskError("ERR_WORKTREE_UNAVAILABLE","任务执行目录身份已改变。");
    if (launch.collaborationProtection==="trusted" && (projectHasLocks(cwd) || projectHasLocks(String(launch.parallelSourceRoot))))
      throw new TaskError("ERR_PROTECTION_CHANGED","项目已设置目录保护，请重新选择严格保护的工作区。");
    if (
      changing.has(cwd) ||
      stable(launch.protectedPaths || []) !== stable(protection(cwd))
    )
      throw new TaskError(
        "ERR_PROTECTION_CHANGED",
        "目录保护已改变，请重新打开操作。",
      );
  }
  function locateWorkspace(p: Params) {
    if (p.taskId) return String(required("tasks", p.taskId).cwd);
    if (p.cwd) return directory(p.cwd);
    if (p.workspaceId) {
      const existing =
        get("SELECT cwd FROM workspaces WHERE id=?", p.workspaceId) ||
        all("SELECT DISTINCT cwd FROM tasks").find(
          (t) => wsId(t.cwd) === p.workspaceId,
        );
      if (existing) return String(existing.cwd);
    }
    throw new TaskError("ERR_INVALID", "请选择工作区。");
  }
  async function setProtection(p: Params) {
    const cwd = locateWorkspace(p);
    if (native.owners().some(row=>workspacePathChecks().overlaps(cwd,row.cwd)))
      throw new TaskError("ERR_NATIVE_SESSION_BUSY","请先从官方应用接回会话，再更改目录保护。");
    if(parallel?.ownsRoot(cwd)) throw new TaskError("ERR_GROUP_MEMBER_BOUND","成员保护范围在准备时已固定。");
    writable(p.taskId ? required("tasks", p.taskId) : { cwd });
    if (!Array.isArray(p.protectedPaths))
      throw new TaskError("ERR_INVALID", "需指定完整的保护目录清单。");
    const paths = [
      ...new Set<string>(
        p.protectedPaths.map((v: unknown) => {
          const path = workspacePath(cwd, text(v, "无效的保护目录。"));
          if (path === cwd || !statSync(path).isDirectory())
            throw new TaskError(
              "ERR_INVALID",
              "保护目标必须是工作区内的子目录。",
            );
          return path;
        }),
      ),
    ].sort();
    if (stable(paths) === stable(protection(cwd)))
      return { workspaceId: wsId(cwd), cwd, protectedPaths: paths };
    const checkProtectionChange=()=>{
      if (!paths.length) return;
      parallel?.assertProtectionChange(cwd);
      const checks=workspacePathChecks();
      if ([...creatingWorktrees.values()].some(v=>checks.overlaps(v.cwd,cwd))) busy();
      const others=all("SELECT s.config,t.cwd,w.cwd AS projectCwd FROM tasks t JOIN segments s ON s.id=t.activeSegmentId JOIN workspaces w ON w.id=t.workspaceId WHERE s.status NOT IN ('completed','interrupted','failed') OR EXISTS(SELECT 1 FROM queued_prompts q WHERE q.segmentId=s.id)");
      if (others.some(row=>{
        const launch=JSON.parse(row.config);
        return (launch.collaborationProtection==="trusted" || row.cwd!==row.projectCwd) &&
          [row.cwd,row.projectCwd,launch.parallelSourceRoot].some(path=>path && checks.overlaps(cwd,path));
      })) throw new TaskError("ERR_WORKSPACE_WRITER_BUSY","请先停止并核实关联工作树上的回合，然后启用目录保护。");
    }
    checkProtectionChange();
    if (changing.has(cwd)) busy();
    const current = all(
      "SELECT s.* FROM segments s JOIN tasks t ON s.taskId=t.id WHERE t.cwd=? AND s.active=1",
      cwd,
    );
    if (current.some((s) => !terminal.includes(s.status))) busy();
    changing.add(cwd);
    try {
      await Promise.all(current.map((s) => runner.retire(s.id)));
      transaction(() => {
        checkProtectionChange();
        registerWorkspace(cwd);
        run(
          "UPDATE workspaces SET paths=? WHERE cwd=?",
          JSON.stringify(paths),
          cwd,
        );
        for (const s of current) {
          const config = { ...JSON.parse(s.config), protectedPaths: paths };
          run(
            "UPDATE segments SET config=? WHERE id=?",
            JSON.stringify(config),
            s.id,
          );
          append(s.taskId, s.id, "workspace.protection_updated", {
            protectedPaths: paths,
          });
        }
      });
    } finally {
      changing.delete(cwd);
    }
    return { workspaceId: wsId(cwd), cwd, protectedPaths: paths };
  }

  const segmentView = (s: Row) => ({
    ...JSON.parse(s.config),
    ...s,
    cwd: JSON.parse(s.config).executionCwd ?? projectCwd(required("tasks",s.taskId)),
    active: !!s.active,
    ...(s.active && s.providerId === "codex" && s.vendorSessionId && s.branchId &&
      get("SELECT 1 FROM branches WHERE id=? AND health='unavailable' AND vendorSessionId IS NULL", s.branchId)
      ? { previousSessionRetired: true } : {}),
    outcome: review.outcome(s),
    config: undefined,
  });
  function summary(
    t: Row,
    cached?: {
      segment?: Row;
      pending: number;
      reason?: string;
      workspaceArchived: boolean;
      isScratch: boolean;
    },
  ) {
    const s = cached
      ? cached.segment
      : t.activeSegmentId
        ? required("segments", t.activeSegmentId)
        : undefined;
    const cfg = s ? JSON.parse(s.config) : {};
    const pending = cached
      ? cached.pending
      : Number(
          get(
            "SELECT COUNT(*) AS n FROM approvals WHERE taskId=? AND decision IS NULL",
            t.id,
          )!.n,
        );
    const unread = t.lastSeenSeq < t.lastEventSeq;
    const attentionState =
      pending || s?.status === "status_uncertain"
        ? "needs_you"
        : s?.status === "failed" && unread
          ? "failed"
          : ["working", "starting", "stopping", "paused_approval"].includes(
                s?.status,
              )
            ? "working"
            : unread && s?.status === "completed"
              ? "done_unread"
              : "idle";
    const membership = cached ? undefined : memberStrategy(t.id);
    const workspace = cached ?? get("SELECT archived AS workspaceArchived,isScratch FROM workspaces WHERE id=?", t.workspaceId);
    return {
      ...t,
      projectCwd: projectCwd(t),
      executionWorkspaceId: wsId(t.cwd),
      ...(membership ? {parallelGroupId: membership.parallelGroupId} : {}),
      ...(membership && ["worktree","durableCopy"].includes(membership.strategy) ? {parentTaskId:membership.parentTaskId} : {}),
      readOnly: t.id === replayTaskId || !!t.memberClosed || membership?.setup === "closed",
      ...(t.id === replayTaskId ? { isReplay: true } : {}),
      workspaceId: t.workspaceId ?? wsId(t.cwd),
      hostId,
      status: s?.status || "idle",
      providerId: s?.providerId,
      modelId: cfg.modelId,
      reasoningEffort: cfg.reasoningEffort,
      profileId: cfg.profileId,
      permissionMode: cfg.permissionMode,
      envKey: cfg.envKey,
      pinned: !!t.pinned,
      archived: !!t.archived,
      workspaceArchived: !!workspace?.workspaceArchived,
      isScratch: !!workspace?.isScratch,
      attentionReason: cached
        ? cached.reason
        : pending
          ? get(
              "SELECT title FROM approvals WHERE taskId=? AND decision IS NULL ORDER BY createdAt LIMIT 1",
              t.id,
            )?.title
          : s?.status === "status_uncertain"
            ? "需要核实上一次执行的状态。"
            : s?.status === "failed"
              ? get(
                  "SELECT json_extract(payload,'$.message') reason FROM events WHERE segmentId=? AND type='segment.failed' ORDER BY seq DESC LIMIT 1",
                  s.id,
                )?.reason
              : undefined,
      pendingCount: pending,
      attentionState,
    };
  }
  function listTasks(p: Params) {
    const ids = p.taskIds;
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length > 1000 ||
        ids.some((id: unknown) => typeof id !== "string" || !id))
    )
      throw new TaskError("ERR_INVALID", "每次最多查询 1000 个任务标识。");
    if (ids?.length === 0) return [];
    const rows = all(
      `SELECT t.*,pm.groupId AS parallelGroupId,pg.setup='closed' AS memberClosed,w.cwd AS projectCwd,CASE WHEN json_extract(pg.envelope,'$.strategy') IN ('worktree','durableCopy') THEN pg.sourceTaskId END AS parentTaskId,w.archived AS projectArchived,w.isScratch AS projectScratch,s.status AS currentStatus,s.config AS currentConfig,s.providerId AS currentProvider,
      (SELECT count(*) FROM approvals a WHERE a.taskId=t.id AND a.decision IS NULL) AS pendingApprovals,
      CASE WHEN EXISTS (SELECT 1 FROM approvals a WHERE a.taskId=t.id AND a.decision IS NULL)
        THEN (SELECT title FROM approvals a WHERE a.taskId=t.id AND a.decision IS NULL ORDER BY createdAt,id LIMIT 1)
        WHEN s.status='status_uncertain' THEN '需要核实上一次执行的状态。'
        WHEN s.status='failed' THEN (SELECT json_extract(e.payload,'$.message') FROM events e WHERE e.taskId=t.id AND e.segmentId=s.id AND e.type='segment.failed' ORDER BY seq DESC LIMIT 1)
      END AS pendingReason
      FROM tasks t LEFT JOIN parallelMembers pm ON pm.taskId=t.id LEFT JOIN parallelGroups pg ON pg.id=pm.groupId LEFT JOIN workspaces w ON w.id=t.workspaceId LEFT JOIN segments s ON s.id=t.activeSegmentId WHERE t.archived=?` +
        (p.workspaceId ? " AND t.workspaceId=?" : "") +
        (ids ? " AND t.id IN(" + ids.map(() => "?").join(",") + ")" : "") +
        " ORDER BY t.pinned DESC,t.updatedAt DESC,t.id DESC",
      Number(!!p.archived),
      ...(p.workspaceId ? [p.workspaceId] : []),
      ...(ids ?? []),
    );
    return rows.map(
      ({
        projectArchived,
        projectScratch,
        currentStatus,
        currentConfig,
        currentProvider,
        pendingApprovals,
        pendingReason,
        ...task
      }) =>
        summary(task, {
          segment: currentConfig
            ? {
                status: currentStatus,
                config: currentConfig,
                providerId: currentProvider,
              }
            : undefined,
          pending: pendingApprovals,
          reason: pendingReason ?? undefined,
          workspaceArchived: !!projectArchived,
          isScratch: !!projectScratch,
        }),
    );
  }
  function eventView(e: Row) {
    const payload = JSON.parse(e.payload);
    // Older Hosts stored the answer on the event. Keep existing databases
    // intact while withholding sensitive fields from timeline and replay.
    if (e.type === "approval.resolved" && payload.answerText && payload.approvalId) {
      const question = get("SELECT detail FROM approvals WHERE id=? AND kind='agent_question'", payload.approvalId);
      const detail = question && JSON.parse(question.detail);
      if (detail?.isSecret || detail?.is_secret) {
        delete payload.answerText;
        payload.privateAnswer = true;
      }
    }
    return { ...e, hostId, payload };
  }
  function page(taskId: string | undefined, p: Params) {
    const after = number(p.afterSeq, 0),
      limit = Math.max(1, Math.min(1000, number(p.limit, 500)));
    const cond = taskId ? "taskId=? AND " : "";
    const values = taskId ? [taskId] : [];
    const high = Number(
      get(
        "SELECT COALESCE(MAX(seq),0) n FROM events" +
          (taskId ? " WHERE taskId=?" : ""),
        ...values,
      )!.n,
    );
    const until = Math.min(number(p.untilSeq, high), high);
    if (p.tail === true || p.beforeSeq !== undefined) {
      const before = number(p.beforeSeq, Number.MAX_SAFE_INTEGER);
      const descending = all(
        "SELECT * FROM events WHERE " +
          cond +
          "seq<? AND seq<=? ORDER BY seq DESC LIMIT ?",
        ...values,
        before,
        until,
        limit + 1,
      );
      const events: Row[] = descending
        .slice(0, limit)
        .reverse()
        .map(eventView);
      return {
        events,
        hasMore: false,
        hasOlder: descending.length > limit,
        firstSeq: Number(events[0]?.seq ?? 0),
        nextSeq: Number(events.at(-1)?.seq ?? 0),
        highWater: high,
        untilSeq: until,
        hostId,
      };
    }
    const rows = all(
      "SELECT * FROM events WHERE " +
        cond +
        "seq>? AND seq<=? ORDER BY seq LIMIT ?",
      ...values,
      after,
      until,
      limit + 1,
    );
    const events: Row[] = rows
      .slice(0, limit)
      .map(eventView);
    return {
      events,
      hasMore: rows.length > limit,
      nextSeq: Number(events.at(-1)?.seq ?? after),
      highWater: high,
      untilSeq: until,
      hostId,
    };
  }
  async function resolveConfig(
    p: Params,
    noProbe = false,
    verifiedLegacy?: {
      nativeStorageRoute: "legacy_codex";
      vendorSessionId: string;
      modelId: string;
    },
    parallelContext?: {protectedPaths:string[],projectRoot:string,parallelIsolation?:boolean},
  ): Promise<FrozenLaunch> {
    if (!["codex", "antigravity", "opencode"].includes(p.providerId))
      throw new TaskError("ERR_INVALID", "请选择可用助理。");
    if (parallelContext?.parallelIsolation === false && (parallelContext.protectedPaths.length || projectHasLocks(p.cwd) || projectHasLocks(parallelContext.projectRoot)))
      throw new TaskError("ERR_PROTECTION_CHANGED", "受保护的工作区不能使用受信任工作树。");
    const cfg = {
      executionCwd: p.cwd,
      workspaceIdentity: executionIdentity(p.cwd),
      providerId: p.providerId,
      profileId: p.profileId || "general",
      modelId: verifiedLegacy?.modelId ?? p.modelId,
      permissionMode: p.permissionMode || "workspace_auto",
      reasoningEffort: p.reasoningEffort,
      envKey: p.envKey || undefined,
      protectedPaths: parallelContext?.protectedPaths ?? protection(p.cwd),
      ...(parallelContext ? {
        ...(parallelContext.parallelIsolation===false ? {} : {parallelIsolation:true}),
        parallelSourceRoot:parallelContext.projectRoot,
        collaborationProtection:parallelContext.parallelIsolation===false ? "trusted" : "strict"
      } : {}),
    };
    const resolver =
      options.resolveLaunch ??
      options.adapter.resolveLaunch?.bind(options.adapter);
    const result = resolver
      ? await resolver({ ...cfg, cwd: p.cwd, noProbe, ...verifiedLegacy })
      : cfg;
    const launch: FrozenLaunch = {
      ...cfg,
      ...(verifiedLegacy ? { nativeStorageRoute: "legacy_codex" } : {}),
    };
    for (const key of [
      "providerId",
      "modelId",
      "profileId",
      "profileVersion",
      "profileInstructions",
      "executionProfileDigest",
      "environmentDigest",
      "environmentInstructions",
      "envKey",
      "protectedPaths",
      "binaryPath",
      "permissionMode",
      "reasoningEffort",
      "version",
      "upstream",
      "capabilities",
      "protectInstallDelete",
      "billingRoute",
      "openCodeHistory",
      "interpreter",
      "pythonExecutable",
      "rExecutable",
      "envPath",
    ] as const) {
      if ((result as Params)[key] !== undefined)
        (launch as Params)[key] = (result as Params)[key];
    }
    if (
      !["workspace_auto", "read_only", "full_access"].includes(
        launch.permissionMode,
      )
    )
      throw new TaskError("ERR_INVALID", "权限档位无效。");
    return launch;
  }
  function writable(t: Row) {
    if (t.id && native.locked(t.id)) throw new TaskError("ERR_NATIVE_SESSION_BUSY","任务在官方应用中，请先接回 Glint。");
    if (parallel?.isMerging(t.cwd))
      throw new TaskError("ERR_GROUP_BUSY", "此工作目录正在合入或撤销文件。");
    if (
      t.archived || (t.workspaceId && get("SELECT archived FROM workspaces WHERE id=?", t.workspaceId)?.archived) ||
      get("SELECT archived FROM workspaces WHERE cwd=?", t.cwd)?.archived
    )
      throw new TaskError("ERR_ARCHIVED", "此任务或工作区已归档，请先还原。");
  }
  function prepareArchive(t: Row) {
    if (native.locked(t.id)) throw new TaskError("ERR_ARCHIVE_BUSY","请先从官方应用接回任务。");
    if ([...creatingWorktrees.values()].some(item=>item.taskId===t.id)) busy();
    if (parallel?.hasPending(t.id))
      throw new TaskError("ERR_ARCHIVE_BUSY", "请先结束或关闭活动的并行组。");
    if (options.canArchiveTask?.(t.id) === false)
      throw new TaskError("ERR_ARCHIVE_BUSY", "请先关闭此任务的终端，再归档。");
    if (
      get(
        `SELECT 1 FROM segments WHERE taskId=? AND active=1 AND status NOT IN ('completed','interrupted','failed')
      UNION ALL SELECT 1 FROM approvals WHERE taskId=? AND decision IS NULL
      UNION ALL SELECT 1 FROM deliveries WHERE taskId=? AND state IN ('pending','dispatching') LIMIT 1`,
        t.id,
        t.id,
        t.id,
      )
    )
      throw new TaskError(
        "ERR_ARCHIVE_BUSY",
        "请先结束运行、处理审批或核实上一次派发，再归档。",
      );
    run(
      "UPDATE handoffs SET state='stale',decidedAt=? WHERE taskId=? AND state='draft_preview'",
      now(),
      t.id,
    );
  }
  function checked(taskId: string, expected?: string) {
    const task = required("tasks", taskId);
    if (expected && expected !== task.activeSegmentId)
      throw new TaskError("ERR_STALE_SEGMENT", "当前助理已切换，请刷新任务。");
    return { task, segment: required("segments", task.activeSegmentId) };
  }
  function nativeRestricted(task: Row, segment: Row): boolean {
    const config = JSON.parse(segment.config);
    const project = projectCwd(task);
    return !!(memberStrategy(task.id) || projectHasLocks(task.cwd) ||
      (project !== task.cwd && projectHasLocks(project)) || config.parallelIsolation ||
      config.protectedPaths?.length || (segment.providerId === "opencode" && config.openCodeHistory !== "personal"));
  }
  async function restoreBranch(p: Params, startupProbe?: { verifyIdleOnResume: boolean }) {
    const { task, segment } = checked(p.taskId, text(p.expectedSegmentId, "请选择要接回的工作段。"));
    assertTaskExecutionPolicy(task.id);
    writable(task);
    if (p.confirmedStopped !== true || !segment.branchId || runner.busySegment(segment.id) || restoring.has(segment.id))
      throw new TaskError("ERR_STATUS_UNCERTAIN", "请先核实原回合及其写入进程已经停止。");
    const branch = required("branches", segment.branchId);
    if (!["status_uncertain", "interrupted"].includes(segment.status) || branch.health !== "uncertain" || !branch.vendorSessionId)
      throw new TaskError("ERR_BRANCH_UNAVAILABLE", "原会话身份不可验证。可用已有材料新开分支。");
    const config = JSON.parse(segment.config);
    if (config.nativeStorageRoute === "legacy_codex") throw new TaskError("ERR_BRANCH_UNAVAILABLE", "旧配置的身份需要从已核对材料重新接力。");
    const proc = get("SELECT payload FROM events WHERE segmentId=? AND type='provider.session' ORDER BY seq DESC LIMIT 1", segment.id);
    const pid = proc && JSON.parse(proc.payload).processId;
    if (isProcessId(pid) ? !providerProcessExited(pid) : startupProbe) busy();
    restoring.add(segment.id);
    try {
      checkConfig(task.cwd, config);
      const handle = await options.adapter.open({
        ...config, cwd: task.cwd, frozenLaunch: config, taskId: task.id, segmentId: segment.id,
        branchId: branch.id, storageScopeId: branch.storageScopeId, vendorSessionId: branch.vendorSessionId,
        ...(startupProbe ? { noProbe: true } : {}),
      }, { signal: restoreSignal.signal, onEvent: () => {}, onApproval: async () => "deny", onQuestion: async () => ({}) });
      const matched = handle.loadSession === true && handle.vendorSessionId === branch.vendorSessionId &&
        (!startupProbe?.verifyIdleOnResume || handle.verifiedIdle === true);
      await handle.close();
      if (restoreSignal.signal.aborted) throw new TaskError("ERR_HOST_STOPPING", "此主机正在停止。");
      if (!matched) throw new TaskError("ERR_BRANCH_UNAVAILABLE", "助理未确认相同会话。请用已有材料新开。");
      return transaction(() => {
        const current = checked(task.id, segment.id);
        assertTaskExecutionPolicy(task.id);
        writable(current.task);
        checkConfig(task.cwd, config);
        if (current.task.contentSeq !== task.contentSeq || required("branches", branch.id).revision !== branch.revision) busy();
        run("UPDATE branches SET health='healthy',revision=revision+1 WHERE id=?", branch.id);
        run("UPDATE segments SET status='interrupted',endedAt=COALESCE(endedAt,?) WHERE id=?", now(), segment.id);
        append(task.id, segment.id, "branch.restored", {
          branchId: branch.id, priorDelivery: "unchanged", nativeSessionVerified: true,
          ...(startupProbe ? { startupProbe: true } : {}),
        });
        return remember("task.restoreBranch", p, { branchId: branch.id, restored: true, task: summary(required("tasks", task.id)) });
      });
    } finally { restoring.delete(segment.id); }
  }
  async function recoverInterruptedBranches(): Promise<number> {
    const inspect = options.inspectNativeSession;
    if (!inspect || replayTaskId || restoreSignal.signal.aborted) return 0;
    const candidates = all(`SELECT s.taskId,s.id FROM segments s JOIN tasks t ON t.activeSegmentId=s.id
      JOIN branches b ON b.id=s.branchId
      WHERE s.active=1 AND s.status='status_uncertain' AND t.archived=0 AND b.health='uncertain'
        AND s.vendorSessionId IS NOT NULL AND s.vendorSessionId=b.vendorSessionId
        AND EXISTS(SELECT 1 FROM events e WHERE e.segmentId=s.id AND e.taskId=s.taskId
          AND e.type='segment.recovered_after_restart' AND json_extract(e.payload,'$.vendorSessionId')=s.vendorSessionId)
      ORDER BY t.lastEventSeq DESC LIMIT 8`);
    async function probe(candidate: Row) {
      if (restoreSignal.signal.aborted || !inspect) return 0;
      try {
        const { task, segment } = checked(candidate.taskId, candidate.id);
        const config = JSON.parse(segment.config);
        if (segment.status !== "status_uncertain" || nativeRestricted(task, segment) ||
            config.nativeStorageRoute === "legacy_codex" || restoring.has(segment.id)) return 0;
        assertTaskExecutionPolicy(task.id);
        writable(task);
        checkConfig(task.cwd, config);
        const branch = required("branches", segment.branchId);
        const lastUncertain = get(`SELECT seq,json_extract(payload,'$.reason') AS reason FROM events
          WHERE taskId=? AND segmentId=? AND type='segment.status_uncertain' ORDER BY seq DESC LIMIT 1`, task.id, segment.id);
        if (!lastUncertain || !["host_restart", "shutdown_without_terminal_receipt"].includes(lastUncertain.reason)) return 0;
        const recorded = get(`SELECT json_extract(payload,'$.processId') AS pid,
            json_extract(payload,'$.vendorSessionId') AS sessionId FROM events
          WHERE taskId=? AND segmentId=? AND type='provider.session' AND seq<? ORDER BY seq DESC LIMIT 1`,
          task.id, segment.id, lastUncertain.seq);
        if (!isProcessId(recorded?.pid) || recorded?.sessionId !== segment.vendorSessionId || !providerProcessExited(recorded.pid)) return 0;
        const view = await inspect(segment.providerId, segment.vendorSessionId, task.cwd);
        if (restoreSignal.signal.aborted || (!view.verifiedIdle && !view.requiresIdleConfirmation) || view.gap || !view.cursor ||
            (config.binaryPath && config.binaryPath !== view.binary)) return 0;
        const current = checked(task.id, segment.id);
        if (current.segment.status !== "status_uncertain" || current.task.contentSeq !== task.contentSeq ||
            required("branches", branch.id).revision !== branch.revision) return 0;
        await restoreBranch({ taskId: task.id, expectedSegmentId: segment.id, confirmedStopped: true }, {
          verifyIdleOnResume: segment.providerId === "codex" || !view.verifiedIdle,
        });
        return 1;
      } catch {
        // A failed proof leaves the task available for explicit recovery.
        return 0;
      }
    }
    let recovered = 0;
    for (let index = 0; index < candidates.length && !restoreSignal.signal.aborted; index += 2) {
      const results = await Promise.all(candidates.slice(index, index + 2).map(probe));
      recovered += results.filter(Boolean).length;
    }
    return recovered;
  }
  function newSegment(
    taskId: string,
    launch: FrozenLaunch,
    choice?: BranchChoice,
  ) {
    const id = ulid(),
      index = Number(
        get(
          "SELECT COALESCE(MAX(segmentIndex),0)+1 n FROM segments WHERE taskId=?",
          taskId,
        )!.n,
      );
    const branch = branches.bind(taskId, id, launch, choice);
    run(
      "INSERT INTO segments(id,taskId,segmentIndex,providerId,config,status,active,startedAt,branchId,vendorSessionId) VALUES(?,?,?,?,?,?,1,?,?,?)",
      id,
      taskId,
      index,
      launch.providerId,
      JSON.stringify(launch),
      "starting",
      now(),
      branch.id,
      branch.vendorSessionId,
    );
    run("UPDATE tasks SET activeSegmentId=? WHERE id=?", id, taskId);
    append(taskId, id, "segment.started", {
      segmentIndex: index,
      providerId: launch.providerId,
      modelId: launch.modelId,
      reasoningEffort: launch.reasoningEffort,
      profileId: launch.profileId,
      profileVersion: launch.profileVersion,
      cwd: launch.executionCwd,
      branchId: branch.id,
      branchMode: choice?.mode ?? "new",
    });
    return id;
  }
  function intent(
    taskId: string,
    segmentId: string,
    envelope: Params,
    handoffId?: string,
  ) {
    if (native.locked(taskId)) throw new TaskError("ERR_NATIVE_SESSION_BUSY","请先从官方应用接回任务。");
    if (envelope.launch.permissionMode !== "read_only") {
      // This and the new delivery commit in the same BEGIN IMMEDIATE transaction.
      const writers = all(
        `SELECT t.id,t.title,t.cwd,s.status FROM tasks t JOIN segments s ON s.id=t.activeSegmentId
         WHERE t.id<>? AND COALESCE(json_extract(s.config,'$.permissionMode'),'workspace_auto')<>'read_only'
           AND (s.status NOT IN ('completed','interrupted','failed')
             OR EXISTS (SELECT 1 FROM queued_prompts q WHERE q.segmentId=s.id))`,
        taskId,
      );
      const paths = workspacePathChecks();
      const owner = [...writers, ...native.owners()].find((other) => paths.overlaps(envelope.cwd, other.cwd));
      if (owner) {
        const action = owner.status === "status_uncertain"
          ? "请打开该任务，核实上一次回合已停止后再试。"
          : "请等它结束，或使用独立修改副本。";
        throw new TaskError("ERR_WORKSPACE_WRITER_BUSY", `任务「${owner.title}」占用写入目录 ${owner.cwd}。${action}`);
      }
    }
    const id = ulid();
    run(
      "INSERT INTO deliveries(id,taskId,segmentId,handoffId,state,envelope,createdAt) VALUES(?,?,?,?,?,?,?)",
      id,
      taskId,
      segmentId,
      handoffId || null,
      "pending",
      JSON.stringify(envelope),
      now(),
    );
    append(taskId, segmentId, "user.message", {
      text: envelope.displayText ?? envelope.compiledPrompt,
      ...(envelope.research ? { research: envelope.research } : {}),
      ...(envelope.parallelGenerated ? {parallelGenerated:true} : {}),
      behavior: envelope.behavior || "direct",
      ...(envelope.turnOptions ? { turnOptions: envelope.turnOptions } : {}),
      attachments: envelope.attachments.map(
        ({ name, path, size, sha256 }: Params) => ({ name, path, size, sha256 }),
      ),
      dispatchId: id,
      handoffId,
      ...(envelope.silent ? { silent: true } : {}),
      ...(envelope.sourceReference
        ? { sourceReference: envelope.sourceReference }
        : {}),
    });
    return id;
  }
  function prior(method: string, p: Params) {
    if (!p.requestId) return undefined;
    const old = get(
      "SELECT * FROM commands WHERE id=?",
      text(p.requestId, "请求标识无效。"),
    );
    if (!old) return undefined;
    if (old.fingerprint !== digest(stable({ method, p })))
      throw new TaskError(
        "ERR_REQUEST_CONFLICT",
        "同一请求标识不能承载不同内容。",
      );
    const result = JSON.parse(old.result);
    if (method === "task.create" && result.task && result.task.isScratch === undefined)
      result.task.isScratch = !!get(
        "SELECT w.isScratch FROM tasks t JOIN workspaces w ON w.id=t.workspaceId WHERE t.id=?", result.task.id,
      )?.isScratch;
    if (method === "task.sendPrompt" && result.dispatchId) {
      const d = required("deliveries", result.dispatchId);
      if (d.state === "uncertain")
        throw new TaskError(
          "ERR_DELIVERY_UNCERTAIN",
          "此前发送结果待核实，未重复发送。",
        );
      if (d.state === "rejected")
        throw new TaskError(
          "ERR_DELIVERY_REJECTED",
          "此前请求未成功送达，未重复发送。",
        );
      return { ...result, deliveryState: d.state };
    }
    if (method === "handoff.confirm" && result.handoff?.id)
      return {
        handoff: handoffView(required("handoffs", result.handoff.id)),
        newSegment: segmentView(required("segments", result.newSegment.id)),
      };
    if (
      ["handoff.preparePreview", "handoff.updatePreview"].includes(method) &&
      result.handoffDraft?.id
    )
      return {
        handoffDraft: handoffView(required("handoffs", result.handoffDraft.id)),
        digest: result.digest,
      };
    return result;
  }
  function remember(method: string, p: Params, result: Params) {
    if (p.requestId)
      run(
        "INSERT INTO commands VALUES(?,?,?)",
        p.requestId,
        digest(stable({ method, p })),
        JSON.stringify(result),
      );
    return result;
  }
  function handoffView(h: Row) {
    const env = JSON.parse(h.envelope);
    const delivery = get(
      `SELECT d.id,d.state,d.vendorSessionId,d.vendorTurnId,d.createdAt,
        (SELECT json_extract(e.payload,'$.confirmedReasoningEffort') FROM events e
          WHERE e.segmentId=d.segmentId AND e.type='provider.session' AND json_extract(e.payload,'$.dispatchId')=d.id
          ORDER BY e.seq DESC LIMIT 1) AS confirmedReasoningEffort
        FROM deliveries d WHERE d.handoffId=?`,
      h.id,
    );
    return {
      ...h,
      envelope: undefined,
      ...env,
      receipt: delivery || null,
      toProviderId: env.launch.providerId,
      toProfileId: env.launch.profileId,
      toModelId: env.launch.modelId,
      toReasoningEffort: env.launch.reasoningEffort ?? "",
      permissionMode: env.launch.permissionMode,
    };
  }
  function pending(taskId: string) {
    return all(
      "SELECT * FROM approvals WHERE taskId=? AND decision IS NULL ORDER BY createdAt",
      taskId,
    ).map((a) => ({
      ...a,
      detail: JSON.parse(a.detail),
      canAllowTask: !!a.scopeKey,
      canRememberBranchRead: !!a.scopeKey && !!required("segments", a.segmentId).branchId,
    }));
  }
  function createCall(
    method: string,
    p: Params,
    cwd: string,
    launch: FrozenLaunch,
    child?: ChildLaunch,
    scratch = false,
  ) {
    if (!child) {
      checkConfig(cwd, launch);
      if(parallel?.ownsRoot(cwd)) throw new TaskError("ERR_GROUP_MEMBER_BOUND","请在并行组中操作这个独立工作目录。");
      parallel?.checkAdmission();
    }
    const prompt = text(p.initialPrompt, "请输入第一条任务消息。"),
      attachments = child ? child.attachments : attachmentsFor(cwd, p.attachments);
    const ref = references.load(p, cwd, scratch);
    const linkedWorkspaceId = ref?.projectWorkspaceId ??
      (p.workspaceSourceTaskId && !scratch ? references.projectForWorktree(p.workspaceSourceTaskId, cwd) : undefined);
    if (linkedWorkspaceId) {
      const project = get("SELECT cwd,archived FROM workspaces WHERE id=?", linkedWorkspaceId);
      if (!project || project.archived || projectHasLocks(project.cwd) || projectHasLocks(cwd))
        throw new TaskError("ERR_WORKTREE_PROTECTED", "来源项目的保护配置已改变。");
    }
    const files = restoreRelayFiles(store, options.attachmentDataDir ?? options.dataDir, ref?.throughHistory ? ref.sourceTaskId : undefined,
      ref?.sourceSeq, p.relayFiles, ref ? [...ref.attachments, ...attachments] : attachments);
    checkFileBudget(files);
    let dispatch = "";
    const result = transaction(() => {
      const old = prior(method, p);
      if (old) return old;
      const id = ulid(),
        timestamp = now();
      const suggested = suggestedTitle(prompt);
      const fallback = scratch ? "无项目聊天" : basename(cwd);
      const title = p.title || (suggested === "…" ? fallback || suggested : suggested);
      writable({ cwd });
      registerWorkspace(cwd, child ? undefined : launch);
      if (scratch) run("UPDATE workspaces SET isScratch=1 WHERE cwd=?", cwd);
      if (child) {
        if (child.parallelIsolation===false && (projectHasLocks(cwd) || projectHasLocks(child.projectRoot)))
          throw new TaskError("ERR_PROTECTION_CHANGED","受保护的目录不能作为受信任工作树。");
        run("UPDATE workspaces SET paths=? WHERE cwd=?",JSON.stringify(child.protectedPaths),cwd);
        checkConfig(cwd, launch);
      }
      run(
        "INSERT INTO tasks(id,cwd,title,goal,createdAt,updatedAt,workspaceId) VALUES(?,?,?,?,?,?,?)",
        id,
        cwd,
        title,
        prompt,
        timestamp,
        timestamp,
        linkedWorkspaceId ?? wsId(cwd),
      );
      append(id, null, "task.created", {
        title,
        cwd,
        profileId: launch.profileId,
      });
      const segmentId = newSegment(id, launch);
      dispatch = intent(id, segmentId, {
        cwd,
        launch,
        firstTurn: true,
        ...checkedTurnOptions(p.turnOptions, launch),
        ...researchTurn(store, p.research, withInstructions(
          ref
            ? ref.throughHistory
              ? ref.compiledPrompt + "\n\n" + prompt
              : "以下是用户明确选择的历史材料。\n\n" +
                ref.compiledPrompt +
                "\n\n当前任务\n" +
                prompt
            : prompt,
          launch,
        )),
        ...(ref
          ? {
              sourceReference: {
                id: p.referenceId,
                digest: p.referenceDigest,
                taskId: ref.sourceTaskId,
                sourceSeq: ref.sourceSeq,
              },
            }
          : {}),
        displayText: prompt,
        ...(child?.frozenReview ? {frozenReview:child.frozenReview} : {}),
        ...(child && launch.providerId!=="antigravity" ? {parallelGenerated:true} : {}),
        attachments: files,
      });
      child?.bind(id,segmentId,dispatch);
      return remember(method, p, {
        task: summary(required("tasks", id)),
        segment: segmentView(required("segments", segmentId)),
        dispatchId: dispatch,
        initialEvents: page(id, {}).events,
      });
    });
    if (dispatch) runner.start(dispatch);
    return result;
  }
  function assertTaskExecutionPolicy(id:string) {
    const member=memberStrategy(id);
    if (member && !["worktree","durableCopy"].includes(member.strategy))
      throw new TaskError("ERR_GROUP_MEMBER_BOUND","成员回合仅接受组内核对的要求。请回到并行组或另建普通任务。");
    if (member) parallel!.assertMemberPolicy(id);
    const task=required("tasks",id);
    if (member?.strategy!=="durableCopy" && task.cwd!==projectCwd(task) && (projectHasLocks(task.cwd) || projectHasLocks(projectCwd(task))))
      throw new TaskError("ERR_WORKTREE_PROTECTED","项目已设置保护，当前工作树不能继续运行。");
  }
  function canPrepareWorktree(taskId:string) {
    const {task,segment}=checked(taskId);
    writable(task);
    if (!terminal.includes(segment.status) || pending(taskId).length) busy();
    if (memberStrategy(taskId) || projectHasLocks(task.cwd) || projectHasLocks(projectCwd(task)) || JSON.parse(segment.config).parallelIsolation)
      throw new TaskError("ERR_WORKTREE_PROTECTED","受保护的项目或并行成员不能创建关联 Git 工作树。");
    return task;
  }
  async function prepareWorktree(p:Params) {
    const task=canPrepareWorktree(p.taskId), git=await describeGitState(task.cwd);
    if (p.carryPaths!==undefined && (!Array.isArray(p.carryPaths) || p.carryPaths.some((v:unknown)=>typeof v!=="string") || p.carryPaths.length>1000))
      throw new TaskError("ERR_INVALID","请选择清单内可携带的改动。");
    const carryPaths=[...new Set<string>(p.carryPaths??[])].sort();
    if (carryPaths.some(path=>!git.changes.some(item=>item.path===path && !item.excluded)))
      throw new TaskError("ERR_WORKTREE_UNAVAILABLE","所选修改已变化或无法携带。");
    const id=ulid();
    const branch=await validateBranchName(task.cwd,p.branchName??("glint/task-"+id));
    const base=options.parallel?.managedWorktrees ?? join(dirname(options.dataDir),"worktrees");
    const payload={id,taskId:task.id,segmentId:task.activeSegmentId,sourceCwd:task.cwd,sourceIdentity:executionIdentity(task.cwd),sourceDigest:git.digest,head:git.head,branch,carryPaths,
      targetCwd:join(base,"task-"+id)};
    const preview={...payload,digest:digest(stable(payload))};
    return transaction(()=>{
      const old=prior("workspace.prepareWorktree",p); if(old)return old;
      const latest=canPrepareWorktree(task.id);
      if(latest.activeSegmentId!==task.activeSegmentId || latest.cwd!==task.cwd)
        throw new TaskError("ERR_HANDOFF_STALE","原工作段已切换，请重新预览。");
      append(task.id,task.activeSegmentId,"workspace.worktree_previewed",preview,false,false);
      return remember("workspace.prepareWorktree",p,{preview});
    });
  }
  async function confirmWorktree(p:Params):Promise<Params> {
    if (Object.keys(p).some(k=>!["taskId","previewId","digest","requestId","hostId"].includes(k)))
      throw new TaskError("ERR_HANDOFF_STALE","请先重新预览所选改动。");
    const row=get("SELECT payload FROM events WHERE taskId=? AND type='workspace.worktree_previewed' AND json_extract(payload,'$.id')=?",p.taskId,p.previewId);
    if (!row) throw new TaskError("ERR_WORKTREE_UNAVAILABLE","未找到这个任务的工作树预览。");
    const {digest:hash,...preview}=JSON.parse(row.payload);
    if (!p.digest || p.digest!==hash || hash!==digest(stable(preview))) throw new TaskError("ERR_HANDOFF_STALE","预览摘要已变化。");
    const done=()=>get("SELECT payload FROM events WHERE taskId=? AND type='workspace.worktree_created' AND json_extract(payload,'$.previewId')=?",p.taskId,p.previewId);
    const complete=done(); if(complete)return JSON.parse(complete.payload);
    const current=creatingWorktrees.get(preview.id); if(current)return current.op;
    const perform=async()=>{
      const task=canPrepareWorktree(p.taskId);
      if(task.activeSegmentId!==preview.segmentId || task.cwd!==preview.sourceCwd || executionIdentity(task.cwd)!==preview.sourceIdentity)
        throw new TaskError("ERR_HANDOFF_STALE","来源工作区已改变，请重新预览。");
      const state=await describeGitState(task.cwd);
      if(state.digest!==preview.sourceDigest) throw new TaskError("ERR_HANDOFF_STALE","来源 Git 状态已改变，请重新预览。");
      transaction(()=>{
        const latest=canPrepareWorktree(task.id);
        if(latest.activeSegmentId!==preview.segmentId) throw new TaskError("ERR_HANDOFF_STALE","工作段已切换，请重新预览。");
        if(get("SELECT 1 FROM events WHERE taskId=? AND type='workspace.worktree_creating' AND json_extract(payload,'$.previewId')=?",p.taskId,p.previewId))
          throw new TaskError("ERR_WORKTREE_RECOVERY_REQUIRED","曾开始创建，请核对已保留的工作树："+preview.targetCwd);
        append(task.id,task.activeSegmentId,"workspace.worktree_creating",{previewId:preview.id,targetCwd:preview.targetCwd},false,false);
      });
      await mkdir(dirname(preview.targetCwd),{recursive:true,mode:0o700});
      const result=await createWorktree(task.cwd,preview.targetCwd,{branch:preview.branch,base:preview.head,expectedDigest:preview.sourceDigest,carryChanges:preview.carryPaths});
      const receipt={previewId:preview.id,worktree:{cwd:result.cwd,identity:executionIdentity(result.cwd),branch:result.branch,head:result.head,dirty:result.dirty,changedPaths:result.changedPaths}};
      return transaction(()=>{
        append(task.id,preview.segmentId,"workspace.worktree_created",receipt,false,false);
        return remember("workspace.confirmWorktree",p,receipt);
      });
    };
    const op=perform().finally(()=>creatingWorktrees.delete(preview.id));
    creatingWorktrees.set(preview.id,{taskId:p.taskId,cwd:preview.sourceCwd,op});
    return op;
  }
  async function handoffWorktrees(task:Row, segment:Row, target:string) {
    const cfg = JSON.parse(segment.config);
    if (memberStrategy(task.id) || cfg.parallelIsolation || cfg.protectedPaths?.length ||
        projectHasLocks(task.cwd) || projectHasLocks(projectCwd(task)) || projectHasLocks(target))
      throw new TaskError("ERR_WORKTREE_PROTECTED","受保护的任务和并行成员只可留在当前工作区。");
    writable({cwd:target});
    if (parallel?.ownsRoot(target)) throw new TaskError("ERR_GROUP_MEMBER_BOUND","目标是另一成员的独立目录。");
    const source = await validateWorktree(projectCwd(task),task.cwd), destination = await validateWorktree(projectCwd(task),target);
    return {sourceCwd:task.cwd, targetCwd:destination.cwd, sourceHead:source.head, targetHead:destination.head,
      sourceBranch:source.branch, targetBranch:destination.branch, sourceDigest:source.digest,targetDigest:destination.digest,
      sourceIdentity:executionIdentity(task.cwd), targetIdentity:executionIdentity(destination.cwd)};
  }
  function appendHandoffCommit(taskId: string, segmentId: string, source: Row, h: Row, env: Params) {
    const from = JSON.parse(source.config);
    append(taskId, segmentId, "handoff.committed", {
      handoffId: h.id,
      digest: h.digest,
      summaryMarkdown: env.silent ? env.historySummary : env.compiledPrompt,
      fromProvider: source.providerId,
      fromModelId: from.modelId,
      fromReasoningEffort: from.reasoningEffort ?? null,
      toProvider: env.launch.providerId,
      toModelId: env.launch.modelId,
      toReasoningEffort: env.launch.reasoningEffort ?? null,
      sourceSeq: h.sourceSeq,
      ...(env.worktree ? { worktree: env.worktree } : {}),
      ...(env.silent ? { silent: true } : {}),
      branchId: env.branch?.id,
      branchMode: env.branch?.mode ?? "new",
    });
  }
  function promptTarget(p: Params, current: FrozenLaunch) {
    if (p.target === undefined) return;
    const target = p.target;
    if (!target || !["codex", "antigravity", "opencode"].includes(target.providerId))
      throw new TaskError("ERR_INVALID", "请选择可用助理。");
    if (target.modelId !== undefined) text(target.modelId, "请选择可用模型。");
    if (target.reasoningEffort !== undefined && typeof target.reasoningEffort !== "string")
      throw new TaskError("ERR_INVALID", "推理强度必须是已选档位或默认档位。");
    if (target.permissionMode !== undefined && !["workspace_auto", "read_only", "full_access"].includes(target.permissionMode))
      throw new TaskError("ERR_INVALID", "权限档位无效。");
    const modelId = target.modelId ?? (target.providerId === current.providerId ? current.modelId : undefined);
    const sameModel = target.providerId === current.providerId && modelId === current.modelId;
    const reasoningEffort = target.reasoningEffort === undefined
      ? (sameModel ? current.reasoningEffort : undefined)
      : target.reasoningEffort || undefined;
    const permissionMode = target.permissionMode ?? current.permissionMode;
    if (sameModel && reasoningEffort === (current.reasoningEffort || undefined) && permissionMode === current.permissionMode)
      return;
    return { providerId: target.providerId, modelId, reasoningEffort, permissionMode };
  }
  function handoffMaterials(sourceCwd: string, targetCwd: string, targetLocks: string[] = []) {
    const sourceAllowed = materialScope(sourceCwd, protection(sourceCwd));
    const allowed = materialScope(targetCwd, targetLocks);
    function materialPath(input: unknown) {
      const path = text(input, "缺少材料路径。");
      const lexical = relative(sourceCwd, resolve(sourceCwd, path)).split(sep).join("/");
      if (!sourceAllowed(lexical)) throw new TaskError("ERR_HANDOFF_MATERIAL", "该路径已排除，无法加入交接。");
      const actual = relative(sourceCwd, workspacePath(sourceCwd, path)).split(sep).join("/");
      if (!sourceAllowed(actual) || !allowed(actual)) throw new TaskError("ERR_HANDOFF_MATERIAL", "该路径已排除，无法加入交接。");
      const stamp = statSync(resolve(sourceCwd, actual));
      if (stamp.isFile() && stamp.nlink !== 1) throw new TaskError("ERR_HANDOFF_MATERIAL", "该文件存在其他链接，无法核实材料范围。");
      return actual;
    }
    function read(input: unknown) {
      if (Array.isArray(input)) {
        for (const entry of input) {
          const path = typeof entry === "string" ? entry : entry?.path;
          if (typeof path !== "string" || !parseAttachmentReference(path)) materialPath(path);
        }
      }
      return attachmentsFor(sourceCwd, input);
    }
    return { sourceAllowed, allowed, materialPath, read };
  }
  async function switchPrompt(method: string, p: Params, task: Row, segment: Row, current: FrozenLaunch, target: NonNullable<ReturnType<typeof promptTarget>>) {
    if (!terminal.includes(segment.status) || pending(task.id).length) busy();
    const prompt = text(p.prompt, "请输入消息。");
    const selection = {
      cwd: task.cwd,
      profileId: current.profileId,
      envKey: current.envKey,
      protectedPaths: protection(task.cwd),
      ...target,
    };
    const attachments = restoreRelayFiles(store, options.attachmentDataDir ?? options.dataDir, task.id, task.lastEventSeq, p.relayFiles,
      handoffMaterials(task.cwd, task.cwd, selection.protectedPaths).read(p.attachments));
    if (memberStrategy(task.id)?.strategy === "durableCopy" && !["workspace_auto", "read_only"].includes(selection.permissionMode))
      throw new TaskError("ERR_PERMISSION_UNSUPPORTED", "持续副本可在既定保护范围内只读或修改。");
    const context = typeof current.parallelSourceRoot === "string" ? {
      projectRoot: current.parallelSourceRoot,
      protectedPaths: selection.protectedPaths,
      parallelIsolation: current.collaborationProtection !== "trusted",
    } : undefined;
    let legacy = branches.legacyCandidate(task.id, selection);
    let launch = await resolveConfig(selection, true, legacy, context);
    if (legacy && branches.choose(task.id, launch, "auto", undefined, true).mode !== "resume") {
      legacy = undefined;
      launch = await resolveConfig(selection, true, undefined, context);
    }
    if (p.target.reasoningEffort === undefined && !selection.reasoningEffort) {
      const effort = branches.priorEffort(task.id, launch, "auto");
      if (effort) launch = await resolveConfig({ ...selection, reasoningEffort: effort }, true, legacy, context);
    }
    let dispatch = "";
    const result = transaction(() => {
      const previous = prior(method, p);
      if (previous) return previous;
      const { task: latest, segment: source } = checked(task.id, segment.id);
      assertTaskExecutionPolicy(task.id);
      writable(latest);
      parallel?.checkAdmission();
      if (!terminal.includes(source.status) || pending(task.id).length) busy();
      if (latest.contentSeq !== task.contentSeq)
        throw new TaskError("ERR_HANDOFF_STALE", "会话已有新内容，请核对后重新选择助理。");
      checkConfig(latest.cwd, launch);
      const branch = branches.choose(task.id, launch, "auto", undefined, true);
      if (legacy && (branch.mode !== "resume" || !branches.legacyCandidate(task.id, launch, "resume", branch.id)))
        throw new TaskError("ERR_HANDOFF_STALE", "助理历史会话身份已变化，请重试。");
      const sourceSeq = latest.contentSeq;
      const historySummary = collectChatHistory(store, task.id, sourceSeq, { afterSeq: branch.lastSeenSeq });
      const env = {
        hostId,
        cwd: latest.cwd,
        launch,
        silent: true,
        historySummary,
        ...checkedTurnOptions(p.turnOptions, launch),
        ...researchTurn(store, p.research, withInstructions([historySummary, prompt].filter(Boolean).join("\n\n"), launch), task.id),
        displayText: prompt,
        nextStepPrompt: prompt,
        attachments,
        branch,
        sourceSegmentId: source.id,
        sourceSeq,
      };
      const json = stable(env), hash = digest(json), handoffId = ulid(), stamp = now();
      run("UPDATE segments SET active=0 WHERE id=?", source.id);
      const segmentId = newSegment(task.id, launch, branch);
      run(
        "INSERT INTO handoffs(id,taskId,fromSegmentId,toSegmentId,state,envelope,digest,sourceSeq,createdAt,decidedAt) VALUES(?,?,?,?,'committed',?,?,?,?,?)",
        handoffId, task.id, source.id, segmentId, json, hash, sourceSeq, stamp, stamp,
      );
      appendHandoffCommit(task.id, segmentId, source, { id: handoffId, digest: hash, sourceSeq }, env);
      dispatch = intent(task.id, segmentId, env, handoffId);
      return remember(method, p, { accepted: true, modeApplied: "direct", dispatchId: dispatch, segmentId, handoffId });
    });
    if (dispatch) runner.start(dispatch, segment.id);
    return result;
  }
  async function prepare(
    p: Params,
    replacing?: Row,
    commandParams: Params = p,
  ) {
    const { task, segment } = checked(p.taskId, p.expectedSegmentId);
    writable(task);
    const cfg = JSON.parse(segment.config),
      baseSeq = task.contentSeq,
      archiveVersion = task.archiveVersion,
      workspaceVersion = get(
        "SELECT archiveVersion FROM workspaces WHERE id=?",
        task.workspaceId,
      )?.archiveVersion;
    if (
      replacing &&
      (replacing.sourceSeq !== baseSeq ||
        replacing.fromSegmentId !== segment.id)
    )
      throw new TaskError("ERR_HANDOFF_STALE", "来源已有更新，请重新预览。");
    const method = replacing
      ? "handoff.updatePreview"
      : "handoff.preparePreview";
    const requested = p.toWorktreeCwd !== undefined ? directory(p.toWorktreeCwd) : task.cwd;
    const worktree = requested !== task.cwd ? await handoffWorktrees(task,segment,requested) : undefined;
    if (p.toReasoningEffort !== undefined && typeof p.toReasoningEffort !== "string")
      throw new TaskError("ERR_INVALID", "推理强度必须是已选档位或默认档位。");
    const sameModel = p.toProviderId === cfg.providerId && (!p.toModelId || p.toModelId === cfg.modelId);
    const target = {
      cwd: requested,
      providerId: p.toProviderId,
      modelId: p.toModelId || (p.toProviderId === cfg.providerId ? cfg.modelId : undefined),
      reasoningEffort: p.toReasoningEffort === undefined
        ? (sameModel && requested === task.cwd && p.branchMode !== "resume" ? cfg.reasoningEffort : undefined)
        : p.toReasoningEffort || undefined,
      profileId: p.toProfileId || cfg.profileId,
      permissionMode: p.permissionMode || cfg.permissionMode,
      envKey: p.envKey ?? cfg.envKey,
      protectedPaths: cfg.protectedPaths,
    };
    if (memberStrategy(task.id)?.strategy === "durableCopy" && !["workspace_auto","read_only"].includes(target.permissionMode))
      throw new TaskError("ERR_PERMISSION_UNSUPPORTED", "持续副本可在既定保护范围内只读或修改。");
    const legacy = branches.legacyCandidate(
      task.id,
      target,
      p.branchMode,
      p.branchId,
    );
    const context = cfg.parallelSourceRoot ? {projectRoot:cfg.parallelSourceRoot,protectedPaths:protection(requested),parallelIsolation:cfg.collaborationProtection!=="trusted"} : undefined;
    let launch = await resolveConfig(target, true, legacy, context);
    if (p.toReasoningEffort === undefined && (!sameModel || requested !== task.cwd || p.branchMode === "resume")) {
      const prior = branches.priorEffort(task.id, launch, p.branchMode ?? "auto", p.branchId);
      if (prior) {
        target.reasoningEffort = prior;
        launch = await resolveConfig(target, true, legacy, context);
      }
    }
    let branch = branches.choose(task.id, launch, p.branchMode, p.branchId);
    if (legacy && branch.mode === "new") {
      launch = await resolveConfig(target, true, undefined, context);
      branch = branches.choose(task.id, launch, p.branchMode, p.branchId);
    }
    const { sourceAllowed, allowed, materialPath, read } = handoffMaterials(task.cwd, requested, launch.protectedPaths);
    const attachments = read(p.attachments);
    if (
      p.references !== undefined &&
      (!Array.isArray(p.references) || p.references.length > 100)
    )
      throw new TaskError("ERR_INVALID", "文件引用必须是路径列表。");
    const references: string[] = (p.references || []).map(materialPath);
    const { messages, notice } = handoffHistory(store, task.id, baseSeq, branch.lastSeenSeq);
    const changed = requested === task.cwd && options.changedFiles
      ? await options.changedFiles(task.id, task.cwd)
      : [];
    const reported = messages.filter((m) => m.type === "tool.finished").flatMap((m) => m.payload.touchedFiles || []);
    const selectedOnly = !!(replacing && p.references !== undefined);
    const legacyRows = requested === task.cwd && branch.mode === "resume"
      ? all("SELECT payload FROM events WHERE taskId=? AND type='files.snapshot_updated' AND seq IN " +
          "(SELECT MAX(seq) FROM events WHERE taskId=? AND type='files.snapshot_updated' UNION SELECT MAX(seq) FROM events WHERE taskId=? AND type='files.snapshot_updated' AND seq<=?)",
          task.id, task.id, task.id, branch.lastSeenSeq)
      : [];
    const candidates = [...new Set([...changed,...reported,...permittedLegacyPaths(legacyRows,allowed)])]
      .filter((p): p is string => typeof p === "string").map(p => p.split(sep).join("/")).filter(allowed);
    const fileObservation = options.captureReview
      ? await handoffObservation(store,{taskId:task.id,cwd:requested,
          branchId:branch.mode === "resume" ? branch.id : undefined,locks:launch.protectedPaths ?? [],
          references, attachments:attachments.flatMap(a => a.path ? [a.path.split(sep).join("/")] : []), observedPaths:candidates, selectedOnly}).catch(() => ({
            previousSeq:null, previousDispatchId:null, coverage:null, entries:[], omittedChanges:0,
            text:"本次无法核对工作区内容。已列出的路径仅供按需复查，不能据此判断文件是否变化。",
          }))
      : undefined;
    const materialChanges = fileObservation?.coverage
      ? fileObservation.entries.filter(c => c.kind !== "deleted").map(c => c.path) : candidates;
    for (const path of selectedOnly ? [] : [...materialChanges,...reported]) {
      if (references.length >= 100 || typeof path !== "string") continue;
      try {
        const rel = relative(requested,workspacePath(requested,path)).split(sep).join("/");
        if (allowed(rel) && !references.includes(rel)) references.push(rel);
      } catch { /* Deletions remain in the observation summary. */ }
    }
    const material = compileHandoff({
      // tasks.goal is the original draft and may never have reached a provider.
      goal: branch.mode === "resume" ? "" : messages.find(m => m.type === "user.message")?.payload.text ?? "",
      delta: branch.mode === "resume",
      messages: messages.filter(m => m.type !== "task.output_verified" ||
        (typeof m.payload.path === "string" && sourceAllowed(m.payload.path.split(sep).join("/")))),
      observationText: [notice, fileObservation?.text].filter(Boolean).join("\n"),
      extra: String(p.userExtraNote || ""),
      launch,
      hostId,
      cwd: requested,
      attachments,
      references,
    });
    const envelope = {
      hostId,
      cwd: requested,
      ...(worktree ? {sourceCwd:task.cwd,worktree,firstTurn:true} : {}),
      launch,
      ...material,
      fileObservation,
      sourcePromptDigest: digest(material.compiledPrompt),
      userExtraNote: String(p.userExtraNote || ""),
      attachments,
      references,
      branch,
      sourceSegmentId: segment.id,
      sourceSeq: baseSeq,
      visibility: {
        sent: ["compiledPrompt", ...attachments.map((a) => a.name)],
        pathReferences: references,
        workspace: requested,
        permission: launch.permissionMode,
        protectedPaths: launch.protectedPaths || [],
        history:
          branch.mode === "resume"
            ? "恢复所选分支的既有厂商历史，并补送这份增量。"
            : "仅附送此预览；新建厂商会话。",
        providerContext: "助理或项目自身加载的上下文可能无法枚举。",
      },
    };
    if (p.editedPrompt !== undefined)
      Object.assign(envelope, {
        compiledPrompt: text(p.editedPrompt, "发送正文不能为空。"),
        promptEdited: true,
      });
    const json = stable(envelope),
      hash = digest(json),
      id = ulid();
    return transaction(() => {
      const previous = prior(method, commandParams);
      if (previous) return previous;
      if (replacing) {
        const old = required("handoffs", replacing.id);
        if (old.state !== "draft_preview" || old.digest !== replacing.digest)
          throw new TaskError("ERR_HANDOFF_STALE", "原预览已经更新。");
        run(
          "UPDATE handoffs SET state='stale',decidedAt=? WHERE id=?",
          now(),
          old.id,
        );
      }
      const latest = required("tasks", task.id);
      assertTaskExecutionPolicy(latest.id);
      checkConfig(requested,launch);
      writable(latest);
      if (
        latest.archiveVersion !== archiveVersion ||
        get(
          "SELECT archiveVersion FROM workspaces WHERE id=?",
          latest.workspaceId,
        )?.archiveVersion !== workspaceVersion ||
        latest.contentSeq !== baseSeq ||
        latest.activeSegmentId !== segment.id ||
        !branches.valid(task.id, launch, branch)
      )
        throw new TaskError("ERR_HANDOFF_STALE", "来源已有更新，请重新预览。");
      run(
        "INSERT INTO handoffs(id,taskId,fromSegmentId,state,envelope,digest,sourceSeq,createdAt) VALUES(?,?,?,?,?,?,?,?)",
        id,
        task.id,
        segment.id,
        "draft_preview",
        json,
        hash,
        baseSeq,
        now(),
      );
      append(
        task.id,
        segment.id,
        "handoff.previewed",
        { handoffId: id, digest: hash },
        false,
      );
      return remember(method, commandParams, {
        handoffDraft: handoffView(required("handoffs", id)),
        digest: hash,
      });
    });
  }
  async function confirm(method: string, p: Params) {
    if (
      Object.keys(p).some(
        (k) =>
          !["handoffId", "requestId", "digest", "expectedDigest"].includes(k),
      )
    )
      throw new TaskError(
        "ERR_HANDOFF_STALE",
        "所有更改请先生成新的交接预览。",
      );
    const before = required("handoffs", p.handoffId),
      env = JSON.parse(before.envelope);
    if (
      (p.digest ?? p.expectedDigest) !== before.digest ||
      digest(before.envelope) !== before.digest
    )
      throw new TaskError("ERR_HANDOFF_STALE", "交接指纹不匹配，请重新预览。");
    const confirmed = (h: Row) => ({
      handoff: handoffView(h),
      newSegment: segmentView(required("segments", h.toSegmentId)),
    });
    if (before.toSegmentId) return confirmed(before);
    if (before.state !== "draft_preview")
      throw new TaskError("ERR_HANDOFF_STALE", "预览已失效或取消。");
    const legacy =
      env.launch.nativeStorageRoute === "legacy_codex" &&
      env.branch?.mode === "resume"
        ? branches.legacyCandidate(
            before.taskId,
            env.launch,
            "resume",
            env.branch.id,
          )
        : undefined;
    if (env.launch.nativeStorageRoute === "legacy_codex" && !legacy)
      throw new TaskError(
        "ERR_HANDOFF_STALE",
        "助理历史会话身份已变化，请重新预览。",
      );
    assertTaskExecutionPolicy(before.taskId);
    const currentConfig = await resolveConfig(
      { ...env.launch, cwd: env.cwd },
      true,
      legacy,
      env.launch.parallelSourceRoot ? {projectRoot:env.launch.parallelSourceRoot,protectedPaths:protection(env.cwd),parallelIsolation:env.launch.collaborationProtection!=="trusted"} : undefined,
    );
    if (!env.launch.executionCwd) { delete currentConfig.executionCwd; delete currentConfig.workspaceIdentity; }
    let stale = stable(currentConfig) !== stable(env.launch);
    try {
      if (env.worktree) {
        const {task,segment}=checked(before.taskId);
        stale ||= stable(await handoffWorktrees(task,segment,env.cwd))!==stable(env.worktree);
      }
      const files = attachmentsFor(env.sourceCwd ?? env.cwd, env.attachments);
      stale ||= files.some((f, i) => f.sha256 !== env.attachments[i].sha256);
    } catch {
      stale = true;
    }
    let dispatch = "";
    const result = transaction(() => {
      const h = required("handoffs", before.id);
      if (h.toSegmentId) return confirmed(h);
      parallel?.checkAdmission();
      if (h.state !== "draft_preview")
        throw new TaskError("ERR_HANDOFF_STALE", "预览已失效或取消。");
      const { task, segment } = checked(h.taskId);
      assertTaskExecutionPolicy(task.id);
      writable(task);
      if (
        stale ||
        task.contentSeq !== h.sourceSeq ||
        task.activeSegmentId !== h.fromSegmentId ||
        (env.branch && !branches.valid(task.id, env.launch, env.branch))
      ) {
        run("UPDATE handoffs SET state='stale' WHERE id=?", h.id);
        append(
          h.taskId,
          h.fromSegmentId,
          "handoff.stale",
          { handoffId: h.id },
          false,
        );
        return null;
      }
      checkConfig(env.cwd, env.launch);
      if (env.worktree) {
        checkConfig(task.cwd, JSON.parse(segment.config));
        if (projectHasLocks(projectCwd(task)) || projectHasLocks(task.cwd) || projectHasLocks(env.cwd)) throw new TaskError("ERR_WORKTREE_PROTECTED","工作区的保护配置已改变。");
      }
      if (!terminal.includes(segment.status) || pending(h.taskId).length)
        busy();
      run("UPDATE segments SET active=0 WHERE id=? AND active=1", segment.id);
      if (env.worktree) {
        registerWorkspace(env.cwd);
        run("UPDATE tasks SET cwd=? WHERE id=?", env.cwd, h.taskId);
      }
      const segmentId = newSegment(h.taskId, env.launch, env.branch);
      run(
        "UPDATE handoffs SET toSegmentId=?,state='committed',decidedAt=? WHERE id=? AND state='draft_preview'",
        segmentId,
        now(),
        h.id,
      );
      appendHandoffCommit(h.taskId, segmentId, segment, h, env);
      dispatch = intent(h.taskId, segmentId, env, h.id);
      return remember(method, p, confirmed(required("handoffs", h.id)));
    });
    if (!result)
      throw new TaskError(
        "ERR_HANDOFF_STALE",
        "文件、执行配置或任务内容已有变化，请重新预览。",
      );
    if (dispatch) runner.start(dispatch, before.fromSegmentId);
    return result;
  }
  async function call(method: string, p: Params = {}) {
    if (closed || shuttingDown)
      throw new TaskError("ERR_HOST_STOPPING", "此主机正在停止。");
    if (
      replayTaskId &&
      ![
        "workspace.list",
        "task.list",
        "task.branches",
        "task.open",
        "task.groupingStatus",
        "task.markSeen",
        "handoff.get",
        "events.list",
        "fs.getProtectedPaths",
      ].includes(method)
    )
      throw new TaskError(
        "ERR_REPLAY_READ_ONLY",
        "此独立演示是已完成任务的只读回放。请在日常 Glint 窗口新建任务。",
      );
    if (p.hostId && p.hostId !== hostId)
      throw new TaskError("ERR_HOST_MISMATCH", "请求的主机与连接不符。");
    if(method.startsWith("parallel.") || method==="overview.list")
      return parallel!.call(method,p);
    const scratch = method === "task.create" && !p.cwd;
    if (scratch) {
      const requestId = p.requestId || ulid();
      p = { ...p, requestId, cwd: join(dirname(options.dataDir), "drafts", scratchFolderName(text(requestId, "请求标识无效。"))) };
    }
    if ((method==="task.sendPrompt" || method==="handoff.preparePreview") && p.taskId) assertTaskExecutionPolicy(p.taskId);
    if (
      [
        "task.create",
        "task.verifyOutput",
        "task.recoverDraft",
        "task.restoreBranch",
        "task.sendPrompt",
        "handoff.confirm",
        "handoff.updatePreview",
        "handoff.preparePreview",
        "task.prepareReference",
        "task.update",
        "workspace.update",
        "workspace.prepareWorktree",
        "workspace.confirmWorktree",
      ].includes(method)
    ) {
      const old = prior(method, p);
      if (old) return old;
    }
    switch (method) {
      case "fs.getProtectedPaths": {
        const cwd = locateWorkspace(p);
        return { workspaceId: wsId(cwd), cwd, protectedPaths: protection(cwd) };
      }
      case "fs.setProtectedPaths":
        return setProtection(p);
      case "workspace.prepareWorktree": return prepareWorktree(p);
      case "workspace.confirmWorktree": return confirmWorktree(p);
      case "workspace.listWorktrees": {
        const {task,segment} = checked(p.taskId);
        const cfg=JSON.parse(segment.config), listing=await listExisting(task.cwd);
        const restricted=!!(memberStrategy(task.id) || projectHasLocks(task.cwd) || projectHasLocks(projectCwd(task)) || cfg.parallelIsolation || task.archived || task.id===replayTaskId);
        const current=listing.worktrees.find(w=>w.current);
        const source=current && listing.canCreate && !restricted ? await describeGitState(task.cwd) : undefined;
        return {...listing,head:current?.head,branch:current?.branch,digest:source?.digest,changes:source?.changes ?? [],canSwitch:!restricted && listing.worktrees.length>1,canCreate:!restricted && listing.canCreate};
      }
      case "workspace.list":
        return {
          workspaces: all(
            "SELECT w.*,EXISTS(SELECT 1 FROM tasks t JOIN parallelMembers m ON m.taskId=t.id WHERE t.workspaceId=w.id) AS isParallelMember FROM workspaces w ORDER BY w.pinned DESC,w.lastOpenedAt DESC",
          ).map(workspaceView),
        };
      case "workspace.update": {
        const cwd = locateWorkspace(p);
        return transaction(() => {
          registerWorkspace(cwd);
          const w = get("SELECT * FROM workspaces WHERE cwd=?", cwd)!;
          if (
            p.defaultProviderId != null &&
            !["codex", "antigravity", "opencode"].includes(p.defaultProviderId)
          )
            throw new TaskError("ERR_INVALID", "未知默认助理。");
          for (const key of ["pinned", "archived"])
            if (p[key] !== undefined && typeof p[key] !== "boolean")
              throw new TaskError("ERR_INVALID", "工作区状态无效。");
          if (p.archived !== undefined && Number(p.archived) !== w.archived) {
            if (p.archived)
              for (const task of all(
                "SELECT id FROM tasks WHERE workspaceId=?",
                w.id,
              ))
                prepareArchive(task);
            run(
              "UPDATE workspaces SET archiveVersion=archiveVersion+1 WHERE id=?",
              w.id,
            );
          }
          run(
            "UPDATE workspaces SET displayName=?,pinned=?,archived=?,defaultProfileId=?,defaultProviderId=?,defaultEnvKey=? WHERE id=?",
            p.displayName === undefined
              ? w.displayName
              : text(p.displayName, "工作区别名不能为空。"),
            Number(p.pinned ?? w.pinned),
            Number(p.archived ?? w.archived),
            p.defaultProfileId === undefined
              ? w.defaultProfileId
              : text(p.defaultProfileId, "场景不能为空。"),
            p.defaultProviderId === undefined
              ? w.defaultProviderId
              : p.defaultProviderId,
            p.defaultEnvKey === undefined
              ? w.defaultEnvKey
              : p.defaultEnvKey === null
                ? null
                : text(p.defaultEnvKey, "环境标识无效。"),
            w.id,
          );
          return remember(method, p, {
            workspace: workspaceView(
              get("SELECT * FROM workspaces WHERE id=?", w.id)!,
            ),
          });
        });
      }
      case "task.list":
        return {
          hostId,
          tasks: listTasks(p),
          highWater: Number(
            get("SELECT COALESCE(MAX(seq),0) n FROM events")!.n,
          ),
        };
      case "task.promptHistory": {
        if (p.taskId) return review.history(p);
        if (!p.cwd && !p.workspaceId) return {items:[], nextCursor:null};
        return review.history(p, wsId(locateWorkspace(p)));
      }
      case "task.recoverDraft": {
        const task = required("tasks", p.taskId);
        writable(task);
        return transaction(() => {
          const draft = review.drafts(task.id).find(item => item.dispatchId === p.dispatchId);
          if (!draft) throw new TaskError("ERR_DRAFT_UNAVAILABLE","这条指令已取回，或送达状态不允许取回。");
          append(task.id,draft.segmentId,"delivery.draft_recovered",{dispatchId:draft.dispatchId},false);
          return remember(method,p,{draft});
        });
      }
      case "task.verifyOutput": {
        const {task,segment}=checked(p.taskId,text(p.expectedSegmentId,"请选择工作段。"));
        writable(task);
        if(!terminal.includes(segment.status)) busy();
        const rev=task.contentSeq;
        const dispatchId = p.expectedDispatchId;
        if (dispatchId !== undefined && (!dispatchId || get(
          "SELECT json_extract(payload,'$.dispatchId') id FROM events WHERE taskId=? AND segmentId=? AND type IN ('segment.completed','segment.failed','segment.interrupted','segment.status_uncertain') ORDER BY seq DESC LIMIT 1",
          task.id,segment.id)?.id !== dispatchId))
          throw new TaskError("ERR_GROUP_CHANGED","指定回合的终态已变化，请重新核对。");
        const file=await verifyWorkspaceFile(task.cwd,text(p.path,"请选择文件。"));
        if(p.expectedSha256 && p.expectedSha256!==file.sha256) throw new TaskError("ERR_FILE_CHANGED","文件与预期摘要不同。");
        return transaction(()=>{
          const cached=prior(method,p); if(cached) return cached;
          if(checked(task.id,segment.id).task.contentSeq!==rev) throw new TaskError("ERR_FILE_CHANGED","任务状态有变，请重新核验。");
          append(task.id,segment.id,"task.output_verified",{...file,...(dispatchId ? {dispatchId} : {}),provenance:"host_read",matchesExpected:p.expectedSha256 ? true : null});
          return remember(method,p,{file});
        });
      }
      case "task.restoreBranch": return restoreBranch(p);
      case "task.branches":
        return branches.list(p.taskId, p.providerId, p.modelId);
      case "task.groupingStatus":
      case "task.retryGrouping": {
        const task = required("tasks", p.taskId);
        if (method === "task.retryGrouping") return options.adapter.retryGrouping?.(task.id) ?? {failed: false};
        return options.adapter.groupingStatus?.(task.id) ?? {failed: false};
      }
      case "task.prepareReference": {
        const live = p.throughHistory && p.includeLive
          ? checked(p.sourceTaskId, text(p.expectedSegmentId, "请选择当前工作段。"))
          : undefined;
        // The terminal event commits before the runner releases its draft.
        // During that interval the persisted message is already authoritative.
        const dispatchId = live && !terminal.includes(live.segment.status)
          ? runner.activeDispatch(live.segment.id) : undefined;
        const visible = dispatchId && live && get(
          `SELECT 1 FROM events WHERE taskId=? AND segmentId=? AND type='delivery.dispatching'
            AND json_extract(payload,'$.dispatchId')=? AND seq<=?`,
          live.task.id, live.segment.id, dispatchId, p.sourceSeq ?? live.task.lastEventSeq,
        );
        return transaction(() => remember(method, p, references.prepare(
          p, visible && live ? { liveText: runner.draft(live.segment.id), liveDispatchId: dispatchId } : undefined,
        )));
      }
      case "task.nativeLocation": {
        const {task, segment} = checked(p.taskId, text(p.expectedSegmentId, "请选择当前工作段。"));
        if (nativeRestricted(task, segment)) return {kind:"protected"};
        if (!segment.vendorSessionId) throw new TaskError("ERR_NATIVE_UNAVAILABLE", "当前工作段还没有官方会话。");
        if (segment.providerId === "antigravity") return {kind:"antigravity"};
        if (segment.providerId === "opencode" && options.inspectNativeSession) {
          const handedOff = native.current(task.id);
          if (handedOff?.segmentId === segment.id && handedOff.title)
            return {kind:"opencode", title:handedOff.title};
          const view = await options.inspectNativeSession("opencode", segment.vendorSessionId, task.cwd);
          return {kind:"opencode", title:view.title};
        }
        if (segment.providerId === "codex" && options.adapter.codexSection)
          return {kind:"codex", ...await options.adapter.codexSection(segment.vendorSessionId, task.cwd)};
        throw new TaskError("ERR_NATIVE_UNAVAILABLE", "执行机暂时无法核对官方会话的位置。");
      }
      case "task.nativeOpen": {
        const {task, segment} = checked(p.taskId, text(p.expectedSegmentId,"请选择当前工作段。"));
        writable(task);
        const validate = () => {
          checked(task.id, segment.id);
          if (nativeRestricted(task, segment))
            throw new TaskError("ERR_NATIVE_PROTECTED","此任务使用 Glint 的目录保护或协作权限。请在 Glint 继续。");
          const writers = all("SELECT t.cwd FROM tasks t JOIN segments s ON s.id=t.activeSegmentId WHERE t.id<>? AND s.status NOT IN ('completed','failed','interrupted') AND json_extract(s.config,'$.permissionMode')<>'read_only'",task.id);
          if ([...writers,...native.owners()].some(w=>workspacePathChecks().overlaps(task.cwd,w.cwd))) busy();
        };
        validate();
        return native.open(task, segment, () => runner.retire(segment.id), validate);
      }
      case "task.nativeReturn": {
        const {task, segment} = checked(p.taskId, text(p.expectedSegmentId,"请选择当前工作段。"));
        return native.resume(task,segment,p.confirmedStopped === true);
      }
      case "task.researchCheck":
        return researchCheck(store, options.attachmentDataDir ?? options.dataDir, p);
      case "task.open": {
        const t = required("tasks", p.taskId);
        const durations = segmentDurations(
          all(`SELECT segmentId, type, ts, json_extract(payload,'$.dispatchId') AS dispatchId
            FROM events WHERE taskId=? AND type IN ('delivery.dispatching','segment.completed',
              'segment.interrupted','segment.failed','segment.status_uncertain') ORDER BY seq`, t.id) as TurnEvent[],
          all("SELECT dispatchId,createdAt,decidedAt FROM approvals WHERE taskId=? ORDER BY createdAt", t.id) as ApprovalSpan[],
        );
        return {
          task: summary(t),
          relayFiles: relayFiles(store, t.id, t.lastEventSeq),
          externalNative: !!native.current(t.id),
          groupingStatus: options.adapter.groupingStatus?.(t.id) ?? {failed: false},
          segments: all(
            "SELECT * FROM segments WHERE taskId=? ORDER BY segmentIndex",
            t.id,
          ).map((row) => ({ ...segmentView(row), duration: durations.get(row.id) })),
          pendingApprovals: pending(t.id),
          queuedDrafts: review.drafts(t.id),
          handoffs: all(
            "SELECT id,state,digest,toSegmentId,fromSegmentId,createdAt FROM handoffs WHERE taskId=? ORDER BY createdAt",
            t.id,
          ),
          liveDispatchId: runner.activeDispatch(t.activeSegmentId) ?? null,
          liveDraftText: runner.draft(t.activeSegmentId),
          liveDraftThinking: runner.thinking(t.activeSegmentId),
          ...page(t.id, p),
        };
      }
      case "events.list":
        return page(p.taskId, p);
      case "task.create": {
        if (scratch) await ensureScratchDirectory(p.cwd);
        const cwd = directory(p.cwd);
        const workspace = get("SELECT * FROM workspaces WHERE cwd=?", cwd);
        if (!scratch && workspace?.isScratch)
          throw new TaskError("ERR_SCRATCH_WORKSPACE", "已有聊天正在使用此目录。请点「新建无项目聊天」使用独立目录。");
        if (scratch && workspace && !workspace.isScratch)
          throw new TaskError("ERR_INVALID", "该目录已有项目，请重新创建无项目聊天。");
        writable({ cwd });
        const launch = await resolveConfig({
          ...p,
          cwd,
          providerId: p.providerId ?? workspace?.defaultProviderId,
          profileId: p.profileId ?? workspace?.defaultProfileId,
          envKey: p.envKey === undefined ? workspace?.defaultEnvKey : p.envKey,
        });
        return createCall(method, p, cwd, launch, undefined, scratch);
      }
      case "task.sendPrompt": {
        const { task, segment } = checked(p.taskId, p.expectedSegmentId);
        writable(task);
        if (["stopping", "status_uncertain"].includes(segment.status)) busy();
        const launch: FrozenLaunch = JSON.parse(segment.config);
        const target = promptTarget(p, launch);
        if (target) return switchPrompt(method, p, task, segment, launch, target);
        if (p.relayFiles?.length) throw new TaskError("ERR_RELAY_FILE_STALE", "请重新选择目标助理。");
        const branch = segment.branchId
          ? required("branches", segment.branchId)
          : undefined;
        if (
          branch &&
          ((branch.health === "unknown" &&
            JSON.parse(branch.config).nativeStorageRoute === "legacy_codex" &&
            !runner.hasHandle(segment.id)) ||
            branch.health === "uncertain" ||
            (branch.health === "unavailable" &&
              !runner.hasHandle(segment.id)) ||
            !branches.compatible(
              JSON.parse(branch.config),
              JSON.parse(segment.config),
            ))
        )
          throw new TaskError(
            "ERR_BRANCH_UNAVAILABLE",
            "当前分支无法安全续接，请在切换助理中选择新会话。",
          );
        if(terminal.includes(segment.status)) parallel?.checkAdmission();
        const active = !terminal.includes(segment.status),
          steer = active && p.activeBehavior === "steer",
          interrupt = active && p.activeBehavior === "interrupt",
          queue = active && !steer;
        if (steer && p.research !== undefined) throw new TaskError("ERR_ACTIVE_BEHAVIOR", "分析请求需要单独排队。");
        if (steer && !runner.canSteer(segment.id))
          throw new TaskError(
            "ERR_STEER_UNSUPPORTED",
            "此助理未启用回合内引导，请选择排队或停止后发送。",
          );
        if (
          queue &&
          !interrupt &&
          p.activeBehavior &&
          p.activeBehavior !== "queue"
        )
          throw new TaskError(
            "ERR_ACTIVE_BEHAVIOR",
            "请先停止当前回合再发送。",
          );
        if (launch.envKey === "") delete launch.envKey;
        checkConfig(task.cwd, launch);
        if (
          (p.modelId && p.modelId !== launch.modelId) ||
          (p.permissionMode && p.permissionMode !== launch.permissionMode)
        )
          throw new TaskError(
            "ERR_HANDOFF_STALE",
            "更改模型或权限需要新工作段。",
          );
        const prompt = text(p.prompt, "请输入消息。");
        const retry = !active && get(`SELECT h.id,json_extract(h.envelope,'$.historySummary') AS summary
          FROM handoffs h WHERE h.toSegmentId=? AND h.state='rejected' AND json_extract(h.envelope,'$.silent')
          AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.segmentId=h.toSegmentId AND d.state='delivered')`, segment.id);
        const retryFirst = !active && segment.segmentIndex === 1 && !get(
          "SELECT 1 FROM deliveries WHERE segmentId=? AND state<>'rejected' LIMIT 1", segment.id,
        );
        const source = retryFirst && originatingReference(store, task.id, task.contentSeq);
        const reference = source ? references.load({
          referenceId: source.id, referenceDigest: source.digest,
        }, task.cwd, !!get("SELECT isScratch FROM workspaces WHERE id=?", task.workspaceId)?.isScratch) : undefined;
        // The caller can edit or remove recovered attachments. Only restore
        // frozen conversation text and explicitly selected path references.
        const history = reference?.throughHistory ? reference.compiledPrompt
          : reference?.selectedText ? "以下是用户明确选择的历史材料。\n\n" + reference.selectedText + "\n\n当前任务"
          : retry && retry.summary;
        const attachments = retry
          ? handoffMaterials(task.cwd, task.cwd, launch.protectedPaths).read(p.attachments)
          : attachmentsFor(task.cwd, p.attachments);
        let dispatch = "";
        const result = transaction(() => {
          assertTaskExecutionPolicy(task.id);
          if (!active)
            run(
              "UPDATE segments SET status='starting',endedAt=NULL WHERE id=?",
              segment.id,
            );
          dispatch = intent(task.id, segment.id, {
            cwd: task.cwd,
            launch,
            ...checkedTurnOptions(p.turnOptions, launch, steer),
            ...researchTurn(store, p.research, retry || retryFirst
              ? withInstructions([history, prompt].filter(Boolean).join("\n\n"), launch) : prompt, task.id),
            displayText: prompt,
            ...(retryFirst ? { firstTurn: true } : {}),
            ...(retry ? { retriedHandoffId: retry.id } : {}),
            attachments,
            behavior: interrupt
              ? "interrupt"
              : steer
                ? "steer"
                : queue
                  ? "queue"
                  : "direct",
          });
          if (queue)
            run(
              "INSERT INTO queued_prompts(dispatchId,segmentId) VALUES(?,?)",
              dispatch,
              segment.id,
            );
          return remember(method, p, {
            accepted: true,
            modeApplied: interrupt
              ? "interrupted"
              : steer
                ? "steered"
                : queue
                  ? "queued"
                  : "direct",
            dispatchId: dispatch,
          });
        });
        if (interrupt) await runner.stop(task.id, segment.id, dispatch);
        if (steer) return runner.steer(dispatch);
        if (!queue) runner.start(dispatch);
        return result;
      }
      case "task.stop": {
        const { task, segment } = checked(p.taskId, p.expectedSegmentId);
        return runner.stop(task.id, segment.id);
      }
      case "task.markSeen": {
        const t = required("tasks", p.taskId),
          seq = Math.min(number(p.upToSeq, t.lastEventSeq), t.lastEventSeq);
        if (replayTaskId) return { attentionState: "idle" };
        if (seq > t.lastSeenSeq)
          transaction(() => {
            const ev = append(
              t.id,
              null,
              "task.seen",
              { upToSeq: seq },
              false,
              false,
            );
            run(
              "UPDATE tasks SET lastSeenSeq=? WHERE id=?",
              seq === t.lastEventSeq ? ev.seq : seq,
              t.id,
            );
          });
        return {
          attentionState: summary(required("tasks", t.id)).attentionState,
        };
      }
      case "task.update": {
        const t = required("tasks", p.taskId);
        return transaction(() => {
          if (p.archived !== undefined && typeof p.archived !== "boolean")
            throw new TaskError("ERR_INVALID", "任务归档状态无效。");
          if (p.archived !== undefined && Number(p.archived) !== t.archived) {
            if (p.archived) prepareArchive(t);
            run(
              "UPDATE tasks SET archiveVersion=archiveVersion+1 WHERE id=?",
              t.id,
            );
          }
          run(
            "UPDATE tasks SET title=?,pinned=?,archived=? WHERE id=?",
            p.title ? text(p.title, "请输入标题。") : t.title,
            p.pinned === undefined ? t.pinned : Number(!!p.pinned),
            p.archived === undefined ? t.archived : Number(!!p.archived),
            t.id,
          );
          append(
            t.id,
            null,
            "task.updated",
            { archived: !!(p.archived ?? t.archived) },
            false,
          );
          return remember(method, p, {
            task: summary(required("tasks", t.id)),
          });
        });
      }
      case "task.reconcile": {
        const { task, segment } = checked(
          p.taskId,
          text(p.expectedSegmentId, "请确认待核实的工作段。"),
        );
        if (
          segment.status !== "status_uncertain" ||
          p.confirmedStopped !== true
        )
          throw new TaskError(
            "ERR_STATUS_UNCERTAIN",
            "请先亲自核实助理回合及写入进程均已停止。",
          );
        return transaction(() => {
          run(
            "UPDATE segments SET status='interrupted',endedAt=? WHERE id=?",
            now(),
            segment.id,
          );
          append(task.id, segment.id, "segment.interrupted", {
            reason: "user_verified_stopped",
          });
          return { task: summary(required("tasks", task.id)) };
        });
      }
      case "approval.resolve":
        return runner.resolveApproval(p);
      case "handoff.preparePreview":
        return prepare(p);
      case "handoff.updatePreview": {
        const old = required("handoffs", p.handoffId);
        if (old.state !== "draft_preview" || p.expectedDigest !== old.digest)
          throw new TaskError("ERR_HANDOFF_STALE", "原预览指纹已失效。");
        const env = JSON.parse(old.envelope);
        if (p.taskId !== undefined && p.taskId !== old.taskId)
          throw new TaskError("ERR_INVALID", "只能更新本任务的预览。");
        const bodyOnly =
          p.editedPrompt !== undefined &&
          Object.keys(p).every((k) =>
            [
              "handoffId",
              "expectedDigest",
              "requestId",
              "editedPrompt",
              "hostId",
              "taskId",
            ].includes(k),
          );
        if (bodyOnly) {
          const task = required("tasks", old.taskId);
          writable(task);
          if (
            task.contentSeq !== old.sourceSeq ||
            task.activeSegmentId !== old.fromSegmentId ||
            (env.branch && !branches.valid(task.id, env.launch, env.branch))
          )
            throw new TaskError(
              "ERR_HANDOFF_STALE",
              "任务已更新，请重新预览。",
            );
          const id = ulid(),
            body = stable({
              ...env,
              promptEdited: true,
              compiledPrompt: text(p.editedPrompt, "发送正文不能为空。"),
            }),
            hash = digest(body);
          return transaction(() => {
            run(
              "UPDATE handoffs SET state='stale',decidedAt=? WHERE id=?",
              now(),
              old.id,
            );
            run(
              "INSERT INTO handoffs(id,taskId,fromSegmentId,state,envelope,digest,sourceSeq,createdAt) VALUES(?,?,?,'draft_preview',?,?,?,?)",
              id,
              task.id,
              old.fromSegmentId,
              body,
              hash,
              old.sourceSeq,
              now(),
            );
            append(
              task.id,
              old.fromSegmentId,
              "handoff.previewed",
              { handoffId: id, replaces: old.id, digest: hash },
              false,
            );
            return remember(method, p, {
              handoffDraft: handoffView(required("handoffs", id)),
              digest: hash,
            });
          });
        }
        const newTarget =
          (p.toProviderId !== undefined &&
            p.toProviderId !== env.launch.providerId) ||
          (p.toModelId !== undefined && p.toModelId !== env.launch.modelId) ||
          (p.toWorktreeCwd !== undefined && p.toWorktreeCwd !== env.cwd);
        const changedEffort = p.toReasoningEffort !== undefined && p.toReasoningEffort !== (env.launch.reasoningEffort ?? "");
        const mode =
          p.branchMode ?? (newTarget || changedEffort ? "auto" : (env.branch?.mode ?? "new"));
        return prepare(
          {
            toProviderId: env.launch.providerId,
            toModelId: newTarget ? undefined : env.launch.modelId,
            toReasoningEffort: newTarget ? undefined : env.launch.reasoningEffort ?? "",
            toProfileId: env.launch.profileId,
            toWorktreeCwd: env.cwd,
            permissionMode: env.launch.permissionMode,
            envKey: env.launch.envKey ?? "",
            userExtraNote: env.userExtraNote ?? env.nextStepPrompt,
            references: env.references,
            attachments: env.attachments.map((a: Row) => ({
              path: a.path,
              mimeType: a.mimeType,
            })),
            ...p,
            branchMode: mode,
            branchId:
              mode === "resume" ? (p.branchId ?? env.branch?.id) : undefined,
            taskId: old.taskId,
            expectedSegmentId: old.fromSegmentId,
          },
          old,
          p,
        );
      }
      case "handoff.confirm":
        return confirm(method, p);
      case "handoff.get":
        return { handoff: handoffView(required("handoffs", p.handoffId)) };
      case "handoff.cancel": {
        const h = required("handoffs", p.handoffId);
        if (h.state === "cancelled") return { cancelled: true };
        if (h.state !== "draft_preview" && h.state !== "stale")
          throw new TaskError(
            "ERR_ALREADY_COMMITTED",
            "已确认的交接无法取消。",
          );
        transaction(() => {
          run(
            "UPDATE handoffs SET state='cancelled',decidedAt=? WHERE id=? AND state IN('draft_preview','stale')",
            now(),
            h.id,
          );
          append(
            h.taskId,
            h.fromSegmentId,
            "handoff.cancelled",
            { handoffId: h.id },
            false,
          );
        });
        return { cancelled: true };
      }
      default:
        throw new TaskError("ERR_METHOD_NOT_FOUND", "未知任务操作：" + method);
    }
  }
  let closed = false,
    shuttingDown: Promise<void> | undefined;
  parallel = createParallelService(store,options.parallel,{
    resolveAttachments: options.resolveAttachments,
    async createChild(child) {
      const launch=await resolveConfig({...child},false,undefined,{protectedPaths:child.protectedPaths,projectRoot:child.projectRoot,parallelIsolation:child.parallelIsolation});
      return createCall("task.create",{initialPrompt:child.initialPrompt,title:child.title},child.cwd,launch,child);
    },
    continueReview(taskId, segmentId, prompt, bind) {
      const {task,segment} = checked(taskId,segmentId);
      writable(task);
      const launch = JSON.parse(segment.config), branch = required("branches", segment.branchId);
      if (!terminal.includes(segment.status) || launch.permissionMode !== "read_only" || !segment.vendorSessionId ||
          branch.vendorSessionId !== segment.vendorSessionId || (!runner.hasHandle(segment.id) && branch.health !== "healthy"))
        throw new TaskError("ERR_BRANCH_UNAVAILABLE","原顾问会话无法安全续接，请重新发起评审。");
      checkConfig(task.cwd,launch);
      const dispatchId = transaction(() => {
        run("UPDATE segments SET status='starting',endedAt=NULL WHERE id=?", segment.id);
        const id = intent(task.id,segment.id,{cwd:task.cwd,launch,compiledPrompt:prompt,attachments:[],behavior:"direct"});
        bind(id);
        return id;
      });
      runner.start(dispatchId);
    },
    listTasks, activeCount:runner.activeCount, activeDispatch:runner.activeDispatch, stop:runner.stop, retire:runner.retire,
    hasTerminal:(id)=>options.canArchiveTask?.(id)===false,
  });
  function close() {
    if (closed) return;
    closed = true;
    restoreSignal.abort();
    parallel?.close();
    runner.close();
    store.db.close();
  }
  function taskLocation(taskId: string) {
    const row = get(
      `SELECT t.cwd, t.archived, w.cwd AS projectCwd, w.archived AS workspaceArchived, s.config AS segmentConfig
       FROM tasks t
       LEFT JOIN workspaces w ON w.id = t.workspaceId
       LEFT JOIN segments s ON s.id = t.activeSegmentId
       WHERE t.id = ?`,
      taskId,
    );
    if (!row)
      throw new TaskError("ERR_NOT_FOUND", "记录不存在或属于其他主机。");
    const cfg = row.segmentConfig ? JSON.parse(row.segmentConfig) : {};
    return {
      cwd: String(row.cwd),
      projectCwd: String(row.projectCwd ?? row.cwd),
      archived: !!row.archived,
      workspaceArchived: !!row.workspaceArchived,
      envKey: cfg.envKey ?? undefined,
    };
  }
  return {
    hostId,
    isReplay: !!replayTaskId,
    call,
    taskLocation,
    recoverInterruptedBranches,
    activeCount: () => runner.activeCount()+(parallel?.busy()??0)+creatingWorktrees.size,
    parallelCapabilities: () => parallel!.capabilities(),
    checkTerminal(taskId?: string, inputCwd?: string) {
      if (!taskId) {
        const cwd = directory(inputCwd);
        const data = dirname(options.dataDir);
        const memberRoot = join(dirname(data), ".glint-members-" + digest(realpathSync(data)).slice(0, 24));
        const privateRoots = [options.dataDir, join(data, "parallel-files"), memberRoot];
        const paths = workspacePathChecks();
        if (privateRoots.some(root => paths.contains(root, cwd)) || parallel?.ownsRoot(cwd))
          throw new TaskError("ERR_GROUP_MEMBER_BOUND", "此受管理目录不提供普通终端。");
        if (parallel?.isMerging(cwd)) throw new TaskError("ERR_GROUP_BUSY", "此项目正在合入或撤销文件。");
        return;
      }
      const task=required("tasks",taskId);
      assertTaskExecutionPolicy(taskId);
      if(parallel?.isMerging(task.cwd)) throw new TaskError("ERR_GROUP_BUSY","此项目正在合入或撤销文件。");
      if(memberStrategy(task.id) && memberStrategy(task.id)?.strategy!=="worktree")
        throw new TaskError("ERR_GROUP_MEMBER_BOUND","并行成员的隔离目录不提供普通终端。");
    },
    waitForIdle: runner.wait,
    close,
    shutdown() {
      if (!shuttingDown) {
        restoreSignal.abort();
        parallel?.close();
        shuttingDown = (async()=>{
          await Promise.allSettled([...creatingWorktrees.values()].map(item=>item.op));
          await parallel?.drain();
          await runner.shutdown();
        })().finally(close);
      }
      return shuttingDown;
    },
  };
}
