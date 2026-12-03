import { constants, createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  copyFile,
  lstat,
  link,
  open,
  readdir,
  readFile,
  stat,
  rename,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { hash } from "./parallel-files-diff.ts";
import {
  error,
  inspect,
  jsonWrite,
  missing,
  parentFor,
  readJson,
  safeDirectory,
  safeRel,
  same,
  syncDirectory,
  type Entry,
} from "./parallel-files-storage.ts";

export type Mutation = {
  path: string;
  before: Entry | null;
  after: Entry | null;
};
export type Journal = {
  mergeId: string;
  groupId: string;
  requestId: string;
  fingerprint: string;
  undoRequest?: string;
  status: "applying" | "applied" | "undoing" | "undone" | "rolled_back";
  files: Mutation[];
  dirs: string[];
  completed: string[];
  auxCleaned?: boolean;
};
export const journalName = (dir: string, id: string) =>
  join(dir, "journals", id + ".json");
export async function blob(
  dir: string,
  root: string,
  rel: string,
  expected: Entry,
) {
  const target = join(dir, "objects", expected.hash);
  if (
    await lstat(target).then(
      () => true,
      (e) => {
        if (missing(e)) return false;
        throw e;
      },
    )
  )
    return;
  const temp = join(dir, "objects", "tmp-" + randomUUID());
  try {
    const stamp = await inspect(root, rel, temp);
    if (!same(stamp, expected))
      throw error("STALE", "文件在保存合入记录时发生改变。");
    await installObject(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}
async function installObject(temp: string, target: string) {
  await link(temp, target).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  await syncDirectory(dirname(target));
}
export async function storeBytes(
  dir: string,
  bytes: Buffer,
  mode: number,
): Promise<Entry> {
  const h = hash(bytes);
  const temp = join(dir, "objects", "tmp-" + randomUUID());
  const fd = await open(temp, "wx", 0o600);
  try {
    await fd.writeFile(bytes);
    await fd.sync();
  } finally {
    await fd.close();
  }
  try {
    await installObject(temp, join(dir, "objects", h));
  } finally {
    await rm(temp, { force: true });
  }
  return { hash: h, size: bytes.length, mode };
}
export async function plannedDirs(root: string, changes: Mutation[]) {
  const out = new Set<string>();
  for (const c of changes)
    if (c.after) {
      let part = "";
      for (const name of parentFor(c.path).split("/").filter(Boolean)) {
        part = part ? part + "/" + name : name;
        const s = await lstat(join(root, part)).catch((e) => {
          if (missing(e)) return null;
          throw e;
        });
        if (!s) out.add(part);
        else if (!s.isDirectory() || s.isSymbolicLink())
          throw error("CONFLICT", "目标父路径不再是普通目录。");
      }
    }
  return [...out].sort((a, b) => a.length - b.length);
}
function aux(root: string, j: Journal, c: Mutation, direction: string) {
  const parent = dirname(join(root, safeRel(c.path))),
    prefix =
      ".glint-merge-" +
      hash(j.mergeId + "/" + c.path + "/" + direction).slice(0, 36);
  return {
    parent,
    target: join(root, c.path),
    old: join(parent, prefix + "-old"),
    staged: join(parent, prefix + "-new"),
  };
}
async function exists(p: string) {
  return lstat(p).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
}
async function owns(a: string, b: string) {
  const [x, y] = await Promise.all([exists(a), exists(b)]);
  return !!x && !!y && x.dev === y.dev && x.ino === y.ino;
}
async function restoreClaim(old: string, target: string) {
  if (await owns(old, target)) {
    await unlink(old);
    return;
  }
  await link(old, target).catch((e) => {
    if (e.code === "EEXIST")
      throw error(
        "CONFLICT",
        "原路径已出现其他文件，已保留原文件副本以便恢复。",
      );
    throw e;
  });
  await unlink(old);
}
async function replace(
  dir: string,
  root: string,
  j: Journal,
  c: Mutation,
  undo: boolean,
) {
  const { parent, old, target, staged } = aux(
    root,
    j,
    c,
    undo ? "undo" : "apply",
  );
  const before = undo ? c.after : c.before,
    after = undo ? c.before : c.after;
  await safeDirectory(root, parentFor(c.path), !!after);
  if ((await exists(old)) || (await exists(staged)))
    throw error("RECOVERY", "合入中断的临时文件仍在，请先恢复。");
  if (!same(await inspect(root, c.path), before))
    throw error("STALE", "主目录文件已改变，请刷新比较。");
  if (after) {
    const object = join(dir, "objects", after.hash);
    // copyFile inherits the object's permissions. A read-only backup must
    // stay read-only, so create a separate writable file in that case.
    const writableObject = !!((await lstat(object)).mode & 0o200);
    if (writableObject)
      await copyFile(object, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const flags = writableObject ? constants.O_RDWR : constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;
    const fd = await open(staged, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const entry = await fd.stat();
      if (!entry.isFile() || entry.nlink !== 1)
        throw error("PATH", "暂存路径不再是独立的普通文件。");
      if (!writableObject) {
        for await (const bytes of createReadStream(object))
          await fd.writeFile(bytes);
      }
      // Windows FlushFileBuffers requires a writable handle even when the
      // selected final permissions are read-only.
      await fd.chmod(after.mode);
      await fd.sync().catch((e: NodeJS.ErrnoException) => {
        if (e.code === "EACCES" || e.code === "EPERM")
          throw error("SYNC", "无法将暂存文件同步到磁盘（" + e.code + "）。");
        throw e;
      });
    } finally {
      await fd.close();
    }
    if (!same(await inspect(parent, basename(staged)), after))
      throw error("RECOVERY", "合入文件的内容校验失败。");
  }
  if (before) {
    await rename(target, old);
    const moved = await inspect(parent, basename(old));
    if (!same(moved, before)) {
      await restoreClaim(old, target);
      throw error("STALE", "提交前文件已被另一个写入者改变。");
    }
  }
  // Exclusive install never replaces an editor's concurrent creation.
  if (after) await link(staged, target);
  await syncDirectory(parent);
}
async function undoPartial(
  root: string,
  j: Journal,
  c: Mutation,
  backward: boolean,
) {
  const { old, target, staged, parent } = aux(
    root,
    j,
    c,
    backward ? "undo" : "apply",
  );
  const before = backward ? c.after : c.before;
  if (!(await exists(parent))) return;
  await safeDirectory(root, parentFor(c.path));
  if (await exists(staged)) {
    if (await owns(staged, target)) {
      // Detect external in-place modifications to the newly installed inode before removing it.
      const want = backward ? c.before : c.after;
      const fd = await open(staged, "r");
      let observed: string;
      try {
        const { createHash } = await import("node:crypto");
        const h = createHash("sha256");
        for await (const bytes of fd.createReadStream({ autoClose: false }))
          h.update(bytes);
        observed = h.digest("hex");
      } finally {
        await fd.close();
      }
      if (!want || observed !== want.hash)
        throw error(
          "CONFLICT",
          "已安装文件被另一个程序修改，保留现场并停止恢复。",
        );
      await unlink(target);
    }
    await unlink(staged);
  }
  if (await exists(old)) await restoreClaim(old, target);
  else if (
    j.completed.includes(c.path) &&
    !same(await inspect(root, c.path), before)
  )
    throw error("CONFLICT", "批次恢复遇到后来修改的文件，已保留现场。");
  await syncDirectory(parent);
}
async function cleanupAux(root: string, j: Journal, backward: boolean) {
  for (const c of j.files) {
    const a = aux(root, j, c, backward ? "undo" : "apply");
    if (!(await exists(a.parent))) continue;
    await safeDirectory(root, parentFor(c.path));
    const before = backward ? c.after : c.before;
    const claimed = await inspect(a.parent, basename(a.old));
    if (claimed && !same(claimed, before))
      throw error(
        "CONFLICT",
        "被移出的旧文件在操作期间又发生变化，已保留副本。",
      );
    // The staging hardlink belongs to this recorded operation. Removing it never removes a later target.
    for (const f of [a.staged, a.old]) await rm(f, { force: true });
    await syncDirectory(a.parent);
  }
}
async function finishJournal(dir: string, root: string, j: Journal) {
  if (j.auxCleaned) return;
  await cleanupAux(root, j, j.status === "undone");
  if (j.status === "undone") await prune(root, j.dirs);
  j.auxCleaned = true;
  await jsonWrite(journalName(dir, j.mergeId), j);
}
async function linuxProcWriters(targets: string[]) {
  const identity = (s: { dev: bigint; ino: bigint }) => `${s.dev}/${s.ino}`;
  const files = new Set(
    await Promise.all(
      targets.map(async (p) => identity(await stat(p, { bigint: true }))),
    ),
  );
  const uid = process.getuid!();
  const optional = async <T>(operation: Promise<T>): Promise<T | null> =>
    operation.catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ESRCH") return null;
      throw e;
    });
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const proc = join("/proc", pid);
    const owner = await optional(stat(proc));
    if (!owner || owner.uid !== uid) continue;
    const fds = await optional(readdir(join(proc, "fd")));
    for (const fd of fds ?? []) {
      const s = await optional(stat(join(proc, "fd", fd), { bigint: true }));
      if (!s || !files.has(identity(s))) continue;
      const info = await optional(readFile(join(proc, "fdinfo", fd), "utf8"));
      if (info === null) continue;
      const flags = /^flags:\s*([0-7]+)$/m.exec(info);
      if (!flags || parseInt(flags[1], 8) & 3)
        throw error(
          "FILE_BUSY",
          "目标存在写入句柄或当前无法核对它的打开模式。",
        );
    }
  }
}
async function checkOpenWriters(
  root: string,
  files: Mutation[],
  undo: boolean,
) {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const targets = files
    .filter((f) => (undo ? f.after : f.before))
    .map((f) => join(root, f.path));
  if (!targets.length) return;
  try {
    const { stdout } = await promisify(execFile)(
      process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof",
      ["-nP", "-Fpa", "--", ...targets],
      // Darwin queries system-wide open descriptors. It can take over 10 s even for an idle
      // file during a cold scan on a heavily loaded host. A timeout is still indeterminate.
      { timeout: process.platform === "darwin" ? 30_000 : 8000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (/^a[uw]$/m.test(stdout))
      throw error("FILE_BUSY", "有程序正以写模式打开目标，请关闭后重试。");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException & { code: unknown })
      .code as unknown;
    // lsof exit 1 with no matching descriptors is the ordinary idle result.
    if (code === 1 && !(e as { stdout?: string }).stdout) return;
    if (code === "ENOENT" && process.platform === "linux") {
      try {
        await linuxProcWriters(targets);
        return;
      } catch {
        throw error(
          "FILE_BUSY",
          "目标有活动写入句柄，或当前无法通过 /proc 核对此用户的句柄。",
        );
      }
    }
    if (code === "ERR_PARALLEL_FILE_BUSY") throw e;
    throw error("FILE_BUSY", "当前无法确认目标的写入占用情况，请稍后重试。");
  }
}
async function prune(root: string, dirs: string[]) {
  for (const d of [...dirs].reverse()) {
    try {
      await safeDirectory(root, d);
      await rmdir(join(root, d));
    } catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(c ?? "")) throw e;
    }
  }
}
export function receipt(j: Journal) {
  return {
    mergeId: j.mergeId,
    groupId: j.groupId,
    requestId: j.requestId,
    status: j.status,
    files: j.files.map((e) => ({
      path: e.path,
      before: e.before?.hash ?? null,
      after: e.after?.hash ?? null,
      beforeMode: e.before?.mode ?? null,
      afterMode: e.after?.mode ?? null,
    })),
  };
}

export async function recoverJournal(dir: string, root: string, j: Journal) {
  const file = journalName(dir, j.mergeId);
  if (j.status === "applied" || j.status === "undone") {
    await finishJournal(dir, root, j);
    return;
  }
  if (j.status === "rolled_back") return;
  const undo = j.status === "undoing";
  let firstFailure: unknown;
  for (const c of [...j.files].reverse()) {
    try {
      await undoPartial(root, j, c, undo);
    } catch (e) {
      firstFailure ??= e;
    }
  }
  if (firstFailure) throw firstFailure;
  j.status = undo ? "applied" : "rolled_back";
  j.completed = [];
  if (!undo) await prune(root, j.dirs);
  await jsonWrite(file, j);
}
export async function runBatch(
  dir: string,
  root: string,
  j: Journal,
  undo = false,
) {
  const file = journalName(dir, j.mergeId);
  // A preflight across the entire batch precedes all changes to the project.
  for (const c of j.files)
    if (!same(await inspect(root, c.path), undo ? c.after : c.before))
      throw error("STALE", "文件已被修改。整批操作尚未开始，请重新检查。");
  await checkOpenWriters(root, j.files, undo);
  j.auxCleaned = false;
  j.status = undo ? "undoing" : "applying";
  j.completed = [];
  await jsonWrite(file, j);
  try {
    for (const c of j.files) {
      await replace(dir, root, j, c, undo);
      j.completed.push(c.path);
      await jsonWrite(file, j);
    }
    // An external process can retain an open inode on Unix. Preserve any new edits and never discard a changed claim.
    for (const c of j.files) {
      const before = undo ? c.after : c.before;
      if (!before) continue;
      const a = aux(root, j, c, undo ? "undo" : "apply");
      if (!same(await inspect(a.parent, basename(a.old)), before))
        throw error("CONFLICT", "旧目标仍由其他程序写入，已停止提交。");
    }
    j.status = undo ? "undone" : "applied";
    await jsonWrite(file, j);
  } catch (e) {
    await recoverJournal(dir, root, j);
    const code = (e as NodeJS.ErrnoException).code;
    if (["EPERM", "EACCES", "EBUSY", "ETXTBSY"].includes(code ?? ""))
      throw error("FILE_BUSY", "文件正被占用或不可写，已回滚本批次。");
    throw e;
  }
  await finishJournal(dir, root, j);
  return receipt(j);
}
export async function groupJournals(dir: string) {
  const records: Journal[] = [];
  for (const name of (await readdir(join(dir, "journals")))
    .filter((n) => /^merge-[0-9a-f]{40}\.json$/.test(n))
    .sort()) {
    const j = await readJson<Journal>(join(dir, "journals", name));
    if (name !== j.mergeId + ".json" || j.groupId !== basename(dir) ||
        !["applying","applied","undoing","undone","rolled_back"].includes(j.status) ||
        !Array.isArray(j.files) || !Array.isArray(j.dirs))
      throw error("RECOVERY", "文件操作日志不完整，请保留现场。");
    for (const c of j.files) safeRel(c.path);
    records.push(j);
  }
  return records;
}

export async function recoverGroup(dir: string, root: string, assertWrites?: (paths: string[]) => void) {
  const records = await groupJournals(dir);
  const unfinished = records.filter(j => j.status !== "rolled_back" && !j.auxCleaned);
  assertWrites?.(unfinished.flatMap(j => j.files.map(c => c.path)));
  for (const j of records) await recoverJournal(dir, root, j);
  return records.map(receipt);
}
