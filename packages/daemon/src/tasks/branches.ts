import { stable } from "../../../core/src/handoff.ts";
import { ulid } from "../../../core/src/ulid.ts";
import { TaskError, type FrozenLaunch } from "../../../protocol/src/tasks.ts";
import type { openStore, Row } from "./store.ts";

type Store = ReturnType<typeof openStore>;
export type BranchChoice = {
  id: string;
  mode: "new" | "resume";
  revision: number;
  lastSeenSeq: number;
  previousSegmentId?: string;
  health: string;
};

function sameEnvironment(config: FrozenLaunch, target: FrozenLaunch) {
  const profileMatches = config.executionProfileDigest && target.executionProfileDigest
    ? config.executionProfileDigest === target.executionProfileDigest
    : config.profileVersion === target.profileVersion;
  return profileMatches && [
    "providerId",
    "openCodeHistory",
    "billingRoute",
    "upstream",
    "binaryPath",
    "profileId",
    "environmentDigest",
    "parallelIsolation",
    "collaborationProtection",
    "parallelSourceRoot",
    "permissionMode",
    "protectedPaths",
    "envKey",
    "pythonExecutable",
    "rExecutable",
    "protectInstallDelete",
    "nativeStorageRoute",
  ].every((key) => stable(config[key] ?? null) === stable(target[key] ?? null));
}

export function taskBranches(store: Store) {
  function projectCwd(taskId: string) {
    return String(store.get("SELECT w.cwd FROM tasks t JOIN workspaces w ON w.id=t.workspaceId WHERE t.id=?",taskId)?.cwd ?? store.required("tasks",taskId).cwd);
  }
  function sameWorktree(taskId: string, left: Record<string, any>, right: Record<string, any>) {
    const a = left.executionCwd ?? left.cwd ?? projectCwd(taskId);
    const b = right.executionCwd ?? right.cwd ?? projectCwd(taskId);
    return a === b && (!left.workspaceIdentity || !right.workspaceIdentity || left.workspaceIdentity === right.workspaceIdentity);
  }
  function list(taskId: string, providerId?: string, modelId?: string) {
    store.required("tasks", taskId);
    const rows = store.all(
      "SELECT id,taskId,providerId,modelId,health,lastUsedSeq,lastSeenSeq,lastSegmentId,createdAt,json_extract(config,'$.reasoningEffort') AS reasoningEffort,COALESCE(json_extract(config,'$.executionCwd'),(SELECT w.cwd FROM tasks t JOIN workspaces w ON w.id=t.workspaceId WHERE t.id=branches.taskId)) AS cwd FROM branches WHERE taskId=? AND (? IS NULL OR providerId=?) AND (? IS NULL OR modelId=?) ORDER BY lastUsedSeq DESC,id DESC",
      taskId,
      providerId ?? null,
      providerId ?? null,
      modelId ?? null,
      modelId ?? null,
    );
    return {
      branches: rows,
      recentBranchId:
        rows.find((r) => r.health === "healthy" && r.lastUsedSeq)?.id ?? null,
    };
  }
  function priorEffort(taskId: string, launch: FrozenLaunch, mode: string, id?: string) {
    if (mode === "new") return;
    const rows = store.all(
      `SELECT b.id,s.config FROM segments s JOIN branches b ON s.branchId=b.id
       WHERE s.taskId=? AND s.providerId=? AND json_extract(s.config,'$.modelId')=?
       AND b.vendorSessionId IS NOT NULL AND s.status='completed'
       AND (b.health='healthy' OR (b.health='unknown' AND b.id=?))
       ORDER BY s.segmentIndex DESC`,
      taskId, launch.providerId, launch.modelId ?? null, mode === "resume" ? id ?? null : null);
    for (const row of rows) {
      if (mode === "resume" && row.id !== id) continue;
      const config: FrozenLaunch = JSON.parse(row.config);
      if (sameWorktree(taskId, config, launch) &&
        sameEnvironment(config, launch))
        return config.reasoningEffort;
    }
  }
  function choose(
    taskId: string,
    launch: FrozenLaunch,
    mode: string = "auto",
    id?: string,
    healthyOnly = false,
  ): BranchChoice {
    if (!["auto", "new", "resume"].includes(mode) || (id && mode !== "resume"))
      throw new TaskError(
        "ERR_INVALID",
        "请选择最近分支、新会话或明确的历史分支。",
      );
    let row: Row | undefined;
    if (mode === "resume") {
      if (!id) throw new TaskError("ERR_INVALID", "请选择要恢复的本任务分支。");
      row = store.get(
        "SELECT * FROM branches WHERE taskId=? AND id=?",
        taskId,
        id,
      );
      if (
        !row ||
        !row.vendorSessionId ||
        !["healthy", "unknown"].includes(row.health) ||
        (!sameWorktree(taskId, JSON.parse(row.config), launch) || !sameEnvironment(JSON.parse(row.config), launch))
      )
        throw new TaskError(
          "ERR_BRANCH_UNAVAILABLE",
          "此分支与当前执行配置不兼容，或尚无法恢复。请选择新会话。",
        );
    } else if (mode === "auto") {
      row = store
        .all(
          "SELECT * FROM branches WHERE taskId=? AND providerId=? AND vendorSessionId IS NOT NULL ORDER BY lastUsedSeq DESC,id DESC",
          taskId,
          launch.providerId,
        )
        .find((r) => (!healthyOnly || r.health === "healthy") &&
          sameWorktree(taskId, JSON.parse(r.config), launch) && sameEnvironment(JSON.parse(r.config), launch));
      if (row && row.health !== "healthy")
        throw new TaskError("ERR_BRANCH_UNAVAILABLE", "上次的会话需要核实。请在交接设置中选择恢复或新开会话。");
    }
    return row
      ? {
          id: row.id,
          mode: "resume",
          revision: row.revision,
          lastSeenSeq: row.lastSeenSeq,
          previousSegmentId: row.lastSegmentId,
          health: row.health,
        }
      : { id: ulid(), mode: "new", revision: 0, lastSeenSeq: 0, health: "new" };
  }
  function legacyCandidate(
    taskId: string,
    target: Record<string, any>,
    mode = "auto",
    id?: string,
  ) {
    if (target.providerId !== "codex" || mode === "new") return;
    const rows =
      mode === "resume" && id
        ? store.all(
            "SELECT * FROM branches WHERE taskId=? AND id=? AND providerId='codex' AND health IN ('healthy','unknown')",
            taskId,
            id,
          )
        : mode === "auto"
          ? store.all(
              "SELECT * FROM branches WHERE taskId=? AND providerId='codex' AND health='healthy' ORDER BY lastUsedSeq DESC,id DESC",
              taskId,
            )
          : [];
    const candidate = rows.find((r) => {
      const conf = JSON.parse(r.config);
      return (
        r.vendorSessionId && sameWorktree(taskId, conf, target) &&
        ["profileId", "permissionMode", "envKey", "protectedPaths"].every(
          (k) => stable(target[k] || null) === stable(conf[k] || null),
        )
      );
    });
    if (
      candidate &&
      JSON.parse(candidate.config).nativeStorageRoute === "legacy_codex"
    )
      return {
        vendorSessionId: String(candidate.vendorSessionId),
        modelId: String(target.modelId || candidate.modelId),
        nativeStorageRoute: "legacy_codex" as const,
      };
  }
  function valid(taskId: string, launch: FrozenLaunch, choice: BranchChoice) {
    if (choice.mode === "new")
      return !store.get("SELECT 1 FROM branches WHERE id=?", choice.id);
    const r = store.get(
      "SELECT * FROM branches WHERE taskId=? AND id=?",
      taskId,
      choice.id,
    );
    return (
      !!r &&
      r.revision === choice.revision &&
      !!r.vendorSessionId &&
      ["healthy", "unknown"].includes(r.health) &&
      sameWorktree(taskId, JSON.parse(r.config), launch) && sameEnvironment(JSON.parse(r.config), launch)
    );
  }
  function bind(
    taskId: string,
    segmentId: string,
    launch: FrozenLaunch,
    choice?: BranchChoice,
  ) {
    const id = choice?.id ?? segmentId;
    if (choice && !valid(taskId, launch, choice))
      throw new TaskError("ERR_HANDOFF_STALE", "分支已变化，请重新预览。");
    if (choice?.mode !== "resume") {
      store.run(
        "INSERT INTO branches(id,taskId,providerId,modelId,storageScopeId,config,health,createdAt) VALUES(?,?,?,?,?,?,'new',?)",
        id,
        taskId,
        launch.providerId,
        launch.modelId ?? null,
        id,
        JSON.stringify(launch),
        new Date().toISOString(),
      );
    }
    return {
      id,
      vendorSessionId:
        choice?.mode === "resume"
          ? store.required("branches", id).vendorSessionId
          : null,
    };
  }
  return {
    list,
    priorEffort,
    choose,
    valid,
    bind,
    legacyCandidate,
    compatible: sameEnvironment,
  };
}
