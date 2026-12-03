import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { TaskError } from "../../../protocol/src/tasks.ts";
import { stable } from "../../../core/src/handoff.ts";
import {
  exclusion,
  inspect,
  safeDirectory,
  safeRel,
} from "./parallel-files-storage.ts";
import { workspacePathChecks } from "./workspace-paths.ts";

const fail = (message: string) =>
  new TaskError("ERR_WORKTREE_UNAVAILABLE", message);
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
function git(cwd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((accept, reject) => {
    const proc = execFile(
      "git",
      [
        "--literal-pathspecs",
        "-c",
        "core.hooksPath=" +
          (process.platform === "win32" ? "NUL" : "/dev/null"),
        "-c",
        "core.fsmonitor=false",
        "-c",
        "submodule.recurse=false",
        "-C",
        cwd,
        ...args,
      ],
      {
        encoding: "buffer",
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: Object.fromEntries(
          Object.entries({
            ...process.env,
            GIT_OPTIONAL_LOCKS: "0",
            GIT_TERMINAL_PROMPT: "0",
          }).filter(
            ([k]) =>
              !/^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)$/i.test(
                k,
              ),
          ),
        ),
      },
      (err, stdout) =>
        err
          ? reject(fail("Git 无法完成 " + args[0] + "，请检查工作树状态。"))
          : accept(stdout),
    );
    proc.stdin?.on("error", () => {});
    proc.stdin?.end(input);
  });
}
export function executionIdentity(path: string) {
  const cwd = realpathSync.native(path);
  const info = statSync(cwd, { bigint: true });
  if (!info.isDirectory()) throw fail("工作目录已不存在。");
  return hash(stable([cwd, String(info.dev), String(info.ino)]));
}
type Worktree = {
  cwd: string;
  head: string;
  branch: string | null;
  current: boolean;
  locked: boolean;
  prunable: boolean;
};
export async function listExisting(cwd: string) {
  const currentCwd = await realpath(cwd);
  let root: string;
  try {
    root = await realpath(
      (await git(cwd, ["rev-parse", "--show-toplevel"])).toString().trimEnd(),
    );
  } catch {
    return {
      isGit: false,
      currentCwd,
      canCreate: false,
      worktrees: [] as Worktree[],
    };
  }
  const raw = (
    await git(cwd, ["worktree", "list", "--porcelain", "-z"])
  ).toString();
  const worktrees: Worktree[] = [];
  for (const rec of raw.split("\0\0").filter(Boolean)) {
    const fields = rec.split("\0"),
      read = (k: string) =>
        fields.find((f) => f.startsWith(k + " "))?.slice(k.length + 1);
    if (!read("worktree") || fields.includes("bare")) continue;
    const input = read("worktree")!,
      path = await realpath(input).catch(() => input);
    worktrees.push({
      cwd: path,
      head: read("HEAD") || "",
      branch: read("branch")?.replace(/^refs\/heads\//, "") || null,
      current: path === root,
      locked: fields.some((k) => k === "locked" || k.startsWith("locked ")),
      prunable: fields.some(
        (k) => k === "prunable" || k.startsWith("prunable "),
      ),
    });
  }
  const current = worktrees.find((t) => t.current);
  // A task opened in a repository subfolder must never gain the rest of the repository implicitly.
  return {
    isGit: true,
    currentCwd,
    canCreate:
      root === currentCwd &&
      !!current &&
      !!current.head &&
      !/^0+$/.test(current.head) &&
      !current.locked,
    worktrees: root === currentCwd ? worktrees : [],
  };
}
async function registeredWorktree(sourceCwd: string, targetCwd: string) {
  if (!isAbsolute(targetCwd))
    throw fail("请选择执行机上已登记的绝对工作树路径。");
  const list = await listExisting(sourceCwd),
    cwd = await realpath(targetCwd);
  const from = list.worktrees.find((t) => t.current),
    target = list.worktrees.find((t) => t.cwd === cwd);
  if (
    !from ||
    !target ||
    from.locked ||
    from.prunable ||
    target.locked ||
    target.prunable ||
    !target.head ||
    /^0+$/.test(target.head)
  )
    throw fail("工作树已锁定、失效或不属于当前仓库。");
  // A stale worktree registration may point to a completely different repository.
  const common = async (p: string) =>
    realpath(
      (
        await git(p, [
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ])
      )
        .toString()
        .trimEnd(),
    );
  if (
    (await common(sourceCwd)) !== (await common(cwd)) ||
    (await realpath(
      (await git(cwd, ["rev-parse", "--show-toplevel"])).toString().trimEnd(),
    )) !== cwd
  )
    throw fail("目标工作树的仓库身份已改变。");
  return target;
}
type Change = {
  path: string;
  status: string;
  hash?: string;
  mode?: number;
  excluded?: string;
};
async function gitState(tree: Worktree) {
  const cwd = tree.cwd;
  const status = (
    await git(cwd, [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ])
  ).toString();
  const changes: Change[] = [];
  for (const line of status.split("\0").filter(Boolean)) {
    const path = line.slice(3),
      status = line.slice(0, 2);
    let excluded = exclusion(path);
    try {
      safeRel(path);
    } catch {
      excluded = "unsupported_path";
    }
    if (status.includes("U") || ["AA", "DD"].includes(status))
      excluded = "conflict";
    if (excluded) {
      changes.push({ path, status, excluded });
      continue;
    }
    let entry;
    try {
      entry = await inspect(cwd, path);
    } catch (error: any) {
      if (error.code !== "ERR_PARALLEL_PATH") throw error;
      changes.push({ path, status, excluded: "unsupported_file" });
      continue;
    }
    changes.push({
      path,
      status,
      ...(entry ? { hash: entry.hash, mode: entry.mode } : {}),
    });
  }
  const indexDigest = hash(await git(cwd, ["ls-files", "--stage", "-z"]));
  return {
    ...tree,
    changes,
    changedPaths: changes.map((c) => c.path),
    dirty: changes.length > 0,
    indexDigest,
    digest: hash(stable([tree.head, tree.branch, indexDigest, changes])),
  };
}
export async function validateWorktree(sourceCwd: string, targetCwd: string) {
  return gitState(await registeredWorktree(sourceCwd, targetCwd));
}
export async function describeGitState(cwd: string) {
  return validateWorktree(cwd, cwd);
}
export async function validateBranchName(cwd: string, branch: string) {
  if (
    typeof branch !== "string" ||
    !branch ||
    branch.length > 220 ||
    branch.startsWith("-") ||
    branch === "HEAD" ||
    (await git(cwd, ["check-ref-format", "--branch", branch]))
      .toString()
      .trimEnd() !== branch
  )
    throw fail("新分支名称无效。");
  return branch;
}
export async function createWorktree(
  sourceCwd: string,
  targetCwd: string,
  options: {
    branch?: string;
    base?: string;
    carryChanges?: boolean | string[];
    expectedDigest?: string;
    expectedHead?: string;
  } = {},
) {
  const source = await describeGitState(sourceCwd);
  if (
    (options.expectedDigest && options.expectedDigest !== source.digest) ||
    ((options.expectedHead ?? options.base) &&
      (options.expectedHead ?? options.base) !== source.head)
  )
    throw new TaskError(
      "ERR_HANDOFF_STALE",
      "来源 Git 状态已变化，请重新预览。",
    );
  if (
    !isAbsolute(targetCwd) ||
    resolve(targetCwd) !== targetCwd ||
    !basename(targetCwd)
  )
    throw fail("新工作树必须使用新的绝对目录。");
  const parent = await realpath(dirname(targetCwd)),
    target = join(parent, basename(targetCwd));
  const listed = await listExisting(sourceCwd);
  if (
    listed.worktrees.some((w) => workspacePathChecks().overlaps(w.cwd, target))
  )
    throw fail("请选择现有工作树以外的独立位置。");
  if (
    await lstat(target).then(
      () => true,
      (e) => {
        if (e.code === "ENOENT") return false;
        throw e;
      },
    )
  )
    throw fail("新工作树的目标目录已存在。");
  if (options.branch) {
    await validateBranchName(sourceCwd, options.branch);
  }
  const selected = Array.isArray(options.carryChanges)
    ? new Set(options.carryChanges.map(safeRel))
    : new Set(
        options.carryChanges
          ? source.changes.filter((c) => !c.excluded).map((c) => c.path)
          : [],
      );
  const changes = source.changes.filter((c) => selected.has(c.path));
  if (changes.length !== selected.size || changes.some((c) => c.excluded))
    throw fail("所选改动未在可携带清单内。");
  const tracked = new Set(changes.filter((c) => c.status !== "??").map((c) => c.path));
  // Keep the staged blobs separate from the actual working bytes. A diff/apply
  // round trip can silently normalize CRLF or mixed endings, even when the
  // editor wrote LF, if autocrlf or attributes request a different checkout.
  async function selectedIndex(cwd: string, expectedDigest: string) {
    const raw = await git(cwd, ["ls-files", "--stage", "-z"]);
    if (hash(raw) !== expectedDigest || !Buffer.from(raw.toString()).equals(raw))
      throw fail("Git 索引已变化或路径编码不受支持。");
    return raw.toString().split("\0").filter((row) =>
      row && tracked.has(row.slice(row.indexOf("\t") + 1)),
    );
  }
  if (tracked.size && (await git(sourceCwd, [
    "config", "--bool", "--default", "false", "--get", "core.sparseCheckout",
  ])).toString().trim() === "true")
    throw fail("稀疏工作树无法安全地携带已跟踪改动，请在完整工作树中操作。");
  const staged = tracked.size ? await selectedIndex(sourceCwd, source.indexDigest) : [];
  await git(sourceCwd, [
    "worktree",
    "add",
    ...(tracked.size ? ["--no-checkout"] : []),
    ...(options.branch ? ["-b", options.branch] : ["--detach"]),
    "--",
    target,
    source.head,
  ]);
  try {
    if (tracked.size) {
      await git(target, ["read-tree", source.head]);
      // Shared object database, separate index. Mode 0 also handles staged
      // deletions. NUL-delimited stdin avoids command-line length/quoting limits.
      const remove = Array.from(tracked, (path) => "0 " + source.head + "\t" + path);
      await git(target, ["update-index", "-z", "--index-info"],
        Buffer.from([...remove, ...staged, ""].join("\0")));
      const entries = await git(target, ["ls-files", "-z"]);
      const rest = entries.toString().split("\0").filter((p) => p && !tracked.has(p));
      if (rest.length)
        await git(target, ["checkout-index", "-u", "-z", "--stdin"],
          Buffer.from(rest.join("\0") + "\0"));
    }
    // Selected files have never been checked out. inspect creates them with
    // exclusive open, never replacing an intervening edit; absent files stay absent.
    for (const item of changes.filter((c) => c.hash)) {
      const d = posix.dirname(item.path);
      await safeDirectory(target, d === "." ? "" : d, true);
      const copy = await inspect(sourceCwd, item.path, join(target, item.path), true);
      if (!copy || copy.hash !== item.hash)
        throw fail("源文件在携带期间发生变化。");
    }
    const after = await describeGitState(target);
    if (
      after.head !== source.head ||
      (tracked.size && stable(await selectedIndex(target, after.indexDigest)) !== stable(staged)) ||
      (changes.length && stable(after.changes) !== stable(changes)) ||
      (await describeGitState(sourceCwd)).digest !== source.digest
    )
      throw fail("源文件或目标改动在准备期间变化。");
    return after;
  } catch (e) {
    // Never force-remove a registered checkout. A human or IDE could already have edited it.
    throw fail(
      "工作树已建立，携带未完成，保留在 " +
        target +
        "。" +
        (e as Error).message,
    );
  }
}
