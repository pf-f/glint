import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";

import { stable } from "../../../core/src/handoff.ts";
import { workspacePathChecks } from "./workspace-paths.ts";
import {
  diffHunks,
  hash,
  selectedText,
  type Hunk,
  type HunkChoice,
} from "./parallel-files-diff.ts";
import {
  assertSpace,
  error,
  exclusion,
  gitInventory,
  identifier,
  inspect,
  inventory,
  jsonWrite,
  locked,
  makeWritableForCleanup,
  memberCopy,
  missing,
  readJson,
  relLock,
  safeDirectory,
  safeRel,
  same,
  syncDirectory,
  type Entry,
  type Manifest,
} from "./parallel-files-storage.ts";
import {
  blob,
  groupJournals,
  journalName,
  plannedDirs,
  receipt,
  recoverGroup,
  runBatch,
  storeBytes,
  type Journal,
  type Mutation,
} from "./parallel-files-journal.ts";

type Branch = { id: string; cwd: string; protectedPaths: string[]; identity?: string };
export type GroupFileInfo = {
  groupId: string;
  projectRoot: string;
  baselineDigest: string;
  branches: Branch[];
  protectedPaths: string[];
  filesCount: number;
  bytes: number;
  git: boolean;
  excluded: Manifest["excluded"];
};
type Stored = GroupFileInfo & { manifest: Manifest; sourceIdentity: string };
export type ParallelFileView = {
  path: string;
  kind: "text" | "csv" | "binary" | "whole";
  baseHash: string | null;
  currentHash: string | null;
  branches: {
    id: string;
    hash: string | null;
    mode: number | null;
    change: "added" | "modified" | "removed" | "unchanged";
    renamedFrom?: string;
  }[];
  hunks: Hunk[];
  reason?: string;
  protected: boolean;
};
export type ParallelSelection = {
  path: string;
  source?: string;
  hunks?: HunkChoice[];
  saveAs?: string;
  modeSource?: string;
};
type CompareInputs = {
  views: ParallelFileView[];
  current: Manifest;
  members: Map<string, Manifest>;
  baseLines: Map<string, string[]>;
  digest: string;
  groupId: string;
};
export type PrepareParallelFiles = {
  groupId: string;
  projectRoot: string;
  branchIds: string[];
  protectedPaths?: string[];
};
const record = (files: Record<string, Entry>, p: string) =>
  Object.hasOwn(files, p) ? files[p] : null;
const identity = (s: { dev: number; ino: number }) => s.dev + ":" + s.ino;
function publicInfo({
  manifest: _,
  sourceIdentity: _identity,
  ...result
}: Stored): GroupFileInfo {
  return result;
}
async function exists(file: string) {
  return lstat(file).then(
    () => true,
    (e) => {
      if (missing(e)) return false;
      throw e;
    },
  );
}
function requestKey(value: string) {
  if (typeof value !== "string" || !value || value.length > 256)
    throw error("REQUEST", "操作标识无效。");
  return hash(value).slice(0, 40);
}
async function privateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const s = await lstat(dir);
  if (
    s.isSymbolicLink() ||
    !s.isDirectory() ||
    (process.getuid && s.uid !== process.getuid())
  )
    throw error("PATH", "隔离存储目录的所有者或路径不可信。");
  if (process.platform !== "win32" && (s.mode & 0o077) !== 0)
    throw error("PATH", "隔离存储须为当前用户私有目录。");
}
async function boundedBytes(root: string, path: string, entry: Entry) {
  if (entry.size > 512 * 1024)
    throw error("LIMIT", "文件超过逐段显示上限，可按整份处理。");
  const fd = await open(
    join(root, safeRel(path)),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const s = await fd.stat();
    if (!s.isFile() || s.nlink !== 1 || s.size !== entry.size)
      throw error("STALE", "文件已改变。");
    const bytes = Buffer.alloc(entry.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const r = await fd.read(bytes, n, bytes.length - n, n);
      if (!r.bytesRead) break;
      n += r.bytesRead;
    }
    const b = bytes.subarray(0, n);
    if (n !== entry.size || hash(b) !== entry.hash)
      throw error("STALE", "文件内容在比较期间发生变化。");
    return b;
  } finally {
    await fd.close();
  }
}
export function createParallelFiles(dataDir: string) {
  async function roots() {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const data = await realpath(dataDir),
      vault = join(data, "parallel-files"),
      memberRoot = join(
        dirname(data),
        ".glint-members-" + hash(data).slice(0, 24),
      );
    await privateDir(vault);
    await privateDir(memberRoot);
    return { data, vault, memberRoot };
  }
  async function withLock<T>(
    fn: (r: Awaited<ReturnType<typeof roots>>) => Promise<T>,
  ) {
    const r = await roots(),
      db = new DatabaseSync(join(r.vault, "operation-lock.sqlite"));
    try {
      try {
        db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      } catch (e) {
        if (/locked|busy/i.test(String(e)))
          throw error("BUSY", "另一个工作区文件操作正在进行。");
        throw e;
      }
      return await fn(r);
    } finally {
      db.close();
    }
  }
  async function load(groupId: string, skipSourceCheck = false) {
    const r = await roots(),
      id = identifier(groupId),
      dir = await safeDirectory(r.vault, id);
    const file = join(dir, "group.json");
    const s = await lstat(file);
    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)
      throw error("PATH", "隔离组清单已变化。");
    const g = await readJson<Stored>(file);
    if (g.baselineDigest !== hash(stable([g.manifest.files, g.manifest.directories, g.protectedPaths])))
      throw error("RECOVERY", "共同基线记录已变化，请保留现场。");
    const rootsCheck = workspacePathChecks();
    if (
      g.groupId !== id ||
      rootsCheck.overlaps(g.projectRoot, r.data) ||
      rootsCheck.overlaps(g.projectRoot, r.memberRoot)
    )
      throw error("PATH", "根目录身份不一致。");
    if (!skipSourceCheck && (
      (await realpath(g.projectRoot)) !== g.projectRoot ||
      identity(await lstat(g.projectRoot)) !== g.sourceIdentity
    ))
      throw error("STALE", "原项目目录已移动或被替换。");
    for (const b of g.branches)
      if (b.cwd !== join(r.memberRoot, id, identifier(b.id)))
        throw error("PATH", "成员目录不属于本组。");
    return { g, dir, r };
  }
  async function prepare(p: PrepareParallelFiles) {
    return withLock(async (r) => {
      const id = identifier(p.groupId),
        projectRoot = await realpath(p.projectRoot),
        source = await lstat(projectRoot);
      const rootsCheck = workspacePathChecks();
      if (
        !source.isDirectory() ||
        dirname(projectRoot) === projectRoot ||
        rootsCheck.overlaps(projectRoot, r.data) ||
        rootsCheck.overlaps(projectRoot, r.memberRoot)
      )
        throw error("PATH", "项目、Host 私有存储和成员目录必须相互独立。");
      if (
        !Array.isArray(p.branchIds) ||
        p.branchIds.length < 1 ||
        p.branchIds.length > 8 ||
        new Set(p.branchIds).size !== p.branchIds.length
      )
        throw error("MEMBERS", "成员列表无效。");
      const ids = p.branchIds.map(identifier);
      if (ids.some((b) => ["base", "current", "manual"].includes(b)))
        throw error("MEMBERS", "保留的成员标识。");
      const locks = [
        ...new Set(
          (p.protectedPaths ?? []).map((s) => relLock(projectRoot, s)),
        ),
      ].sort();
      for (const l of locks) {
        if (exclusion(l))
          throw error("PROTECTED", "保护目录与默认排除的私人数据范围重叠。");
        await safeDirectory(projectRoot, l);
      }
      const dir = join(r.vault, id),
        members = join(r.memberRoot, id);
      if (await exists(dir)) {
        const { g } = await load(id);
        if (
          projectRoot !== g.projectRoot ||
          stable(ids) !== stable(g.branches.map((b) => b.id)) ||
          stable(locks) !== stable(g.protectedPaths)
        )
          throw error("REQUEST", "同一组的准备参数已变化。");
        return publicInfo(g);
      }
      const temp = join(r.vault, "preparing-" + randomUUID());
      await privateDir(temp);
      // A process may have died before publishing its first manifest. Only this group's deterministic private directory is eligible for cleanup.
      if (await exists(members)) {
        await safeDirectory(r.memberRoot, id);
        await makeWritableForCleanup(members);
        await rm(members, { recursive: true });
      }
      let prepared = false;
      try {
        const base = join(temp, "base");
        await privateDir(base);
        await privateDir(join(temp, "objects"));
        await privateDir(join(temp, "journals"));
        const gitFiles = await gitInventory(projectRoot);
        const manifest = await inventory(projectRoot, {
          captureDir: base,
          gitFiles,
          protectedPaths: locks,
        });
        for (const e of manifest.excluded)
          if (locked(e.path, locks))
            throw error("PROTECTED", "受保护输入含无法安全准备的条目。");
        const verify = await inventory(projectRoot, {
          gitFiles: await gitInventory(projectRoot),
          protectedPaths: locks,
        });
        if (
          stable([manifest.files, manifest.directories]) !==
          stable([verify.files, verify.directories])
        )
          throw error("STALE", "原项目在建立共同基线时发生变化，请重试。");
        await assertSpace(r.memberRoot, manifest.bytes * ids.length);
        await privateDir(members);
        const branches: Branch[] = ids.map((id) => ({
          id,
          cwd: join(members, id),
          protectedPaths: locks,
        }));
        for (const b of branches) {
          await memberCopy(base, b.cwd, manifest, locks);
          b.identity = identity(await lstat(b.cwd));
        }
        const g: Stored = {
          groupId: id,
          projectRoot,
          sourceIdentity: identity(source),
          baselineDigest: hash(
            stable([manifest.files, manifest.directories, locks]),
          ),
          branches,
          protectedPaths: locks,
          filesCount: Object.keys(manifest.files).length,
          bytes: manifest.bytes,
          git: manifest.git,
          excluded: manifest.excluded,
          manifest,
        };
        await jsonWrite(join(temp, "group.json"), g);
        await rename(temp, dir);
        prepared = true;
        await syncDirectory(r.vault);
        return publicInfo(g);
      } finally {
        if (!prepared) {
          await makeWritableForCleanup(members);
          await rm(members, { recursive: true, force: true });
          await rm(temp, { recursive: true, force: true });
        }
      }
    });
  }
  async function compareInner(g: Stored, dir: string): Promise<CompareInputs> {
    const current = await inventory(g.projectRoot, {
      gitFiles: await gitInventory(g.projectRoot),
      protectedPaths: g.protectedPaths,
    });
    const members = new Map<string, Manifest>();
    for (const b of g.branches) {
      if ((await realpath(b.cwd)) !== b.cwd || (b.identity && identity(await lstat(b.cwd)) !== b.identity))
        throw error("PATH", "成员目录已变化。");
      const snapshot = await inventory(b.cwd, {
        protectedPaths: g.protectedPaths,
      });
      for (const p of Object.keys(g.manifest.files).filter((p) =>
        locked(p, g.protectedPaths),
      )) {
        const e = record(snapshot.files, p),
          original = g.manifest.files[p];
        if (e?.hash !== original.hash)
          throw error("PROTECTED", "成员的受保护数据与冻结基线不同。");
        e.mode = original.mode;
      }
      for (const p of [
        ...Object.keys(snapshot.files),
        ...snapshot.excluded.map((e) => e.path),
      ])
        if (locked(p, g.protectedPaths) && !record(g.manifest.files, p))
          throw error("PROTECTED", "成员改变了受保护数据的范围。");
      members.set(b.id, snapshot);
    }
    const paths = new Set(Object.keys(g.manifest.files));
    for (const m of members.values())
      for (const p of Object.keys(m.files)) paths.add(p);
    const newPaths = [...paths].filter(
      (p) => !record(g.manifest.files, p) && !locked(p, g.protectedPaths),
    );
    if (g.git)
      for (let i = 0; i < newPaths.length; i += 30) {
        const chunk = newPaths.slice(i, i + 30);
        const output = await new Promise<string>((done, reject) => {
          const child = execFile(
            "git",
            ["check-ignore", "--stdin", "-z"],
            {
              cwd: g.projectRoot,
              timeout: 10000,
              maxBuffer: 1024 * 1024,
              env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
            },
            (e, stdout) => (e && e.code !== 1 ? reject(e) : done(stdout)),
          );
          child.stdin?.on("error", reject);
          child.stdin?.end(chunk.join("\0") + "\0");
        });
        for (const path of output.split("\0").filter(Boolean))
          paths.delete(path);
      }
    const views: ParallelFileView[] = [],
      baseLines = new Map<string, string[]>();
    let budget = 8 * 1024 * 1024;
    for (const p of [...paths].sort()) {
      const base = record(g.manifest.files, p),
        local = record(current.files, p);
      const branches = g.branches.map((b) => {
        const x = record(members.get(b.id)!.files, p);
        return {
          id: b.id,
          hash: x?.hash ?? null,
          mode: x?.mode ?? null,
          change: (same(base, x)
            ? "unchanged"
            : !base
              ? "added"
              : !x
                ? "removed"
                : "modified") as ParallelFileView["branches"][number]["change"],
        };
      });
      if (branches.every((b) => b.change === "unchanged")) continue;
      const row: ParallelFileView = {
        path: p,
        baseHash: base?.hash ?? null,
        currentHash: local?.hash ?? null,
        branches,
        kind: "whole",
        hunks: [],
        protected: locked(p, g.protectedPaths),
      };
      const entries = [
        { id: "current", root: g.projectRoot, entry: local },
        ...g.branches.map((b) => ({
          id: b.id,
          root: b.cwd,
          entry: record(members.get(b.id)!.files, p),
        })),
      ];
      const binary =
        /\.(?:png|jpe?g|gif|bmp|tiff?|webp|svg|pdf|xlsx?|docx?|zip|gz|zst|bz2|parquet|feather|h5|hdf5|fcs|sqlite3?|db|bin|exe|dylib|so|dll|rds|rdata)$/i.test(
          p,
        );
      if (binary) row.kind = "binary";
      const total =
        (base?.size ?? 0) +
        entries.reduce((n, e) => n + (e.entry?.size ?? 0), 0);
      if (
        !binary &&
        base &&
        entries.every((e) => e.entry) &&
        total <= budget &&
        [base, ...entries.map((e) => e.entry!)].every(
          (e) => e.size <= 512 * 1024,
        )
      ) {
        try {
          const bs = await boundedBytes(join(dir, "base"), p, {
            ...base,
            mode: 0o600,
          });
          const variants = new Map<string, Buffer>();
          for (const e of entries)
            variants.set(e.id, await boundedBytes(e.root, p, e.entry!));
          const diff = diffHunks(p, bs, variants);
          row.kind = diff.kind;
          row.hunks = diff.hunks;
          baseLines.set(p, diff.baseLines);
          budget -= total;
        } catch (e) {
          if (
            e instanceof Error &&
            "code" in e &&
            (String(e.code).startsWith("ERR_PARALLEL") ||
              (String(e.code).startsWith("E") &&
                !String(e.code).startsWith("CSV_") &&
                e.code !== "ERR_ENCODING_INVALID_ENCODED_DATA"))
          )
            throw e;
          row.kind = /\.[ct]sv$/i.test(p) ? "whole" : "binary";
          row.reason = "无法无损定位文本或表格记录，可选择整份或另存。";
        }
      } else
        row.reason = "新建、删除、大文件或预览容量限制，请选择整份或另存。";
      views.push(row);
    }
    // An unambiguous byte-identical move is shown as linked add/delete entries; each path remains independently protected.
    for (const b of g.branches) {
      const removed = new Map<string, string[]>(),
        added = new Map<string, string[]>();
      for (const r of views) {
        const m = r.branches.find((v) => v.id === b.id)!;
        const target =
          m.change === "removed"
            ? removed
            : m.change === "added"
              ? added
              : null;
        const h = m.change === "removed" ? r.baseHash : m.hash;
        if (target && h) target.set(h, [...(target.get(h) ?? []), r.path]);
      }
      for (const [h, ps] of added) {
        const src = removed.get(h);
        if (ps.length === 1 && src?.length === 1)
          views
            .find((v) => v.path === ps[0])!
            .branches.find((v) => v.id === b.id)!.renamedFrom = src[0];
      }
    }
    const digest = hash(
      stable([
        g.baselineDigest,
        views.map((v) => [
          v.path,
          v.baseHash,
          record(current.files, v.path),
          v.branches,
          v.hunks.map((h) => h.id),
        ]),
      ]),
    );
    return { views, current, members, baseLines, digest, groupId: g.groupId };
  }
  async function describe(groupId: string) {
    return publicInfo((await load(groupId)).g);
  }
  type WriteCheck = (paths: string[]) => void;
  async function compare({ groupId }: { groupId: string; assertWrites?: WriteCheck }) {
    return withLock(async () => {
      const { g, dir } = await load(groupId);
      if ((await groupJournals(dir)).some(j => j.status !== "rolled_back" && !j.auxCleaned))
        throw error("RECOVERY", "上次文件操作尚未完成，请先恢复文件操作，再重新比较。");
      const c = await compareInner(g, dir);
      return { groupId, digest: c.digest, files: c.views };
    });
  }
  async function apply(p: {
    groupId: string;
    expectedDigest: string;
    requestId: string;
    selections: ParallelSelection[];
    assertWrites?: WriteCheck;
  }) {
    return withLock(async () => {
      const { g, dir } = await load(p.groupId);
      await recoverGroup(dir, g.projectRoot, p.assertWrites);
      const mergeId = "merge-" + requestKey(p.requestId),
        file = journalName(dir, mergeId),
        fingerprint = hash(stable({groupId: p.groupId, expectedDigest: p.expectedDigest, requestId: p.requestId, selections: p.selections}));
      if (await exists(file)) {
        const j = await readJson<Journal>(file);
        if (j.fingerprint !== fingerprint)
          throw error("REQUEST", "同一操作标识已用于不同采纳内容。");
        return receipt(j);
      }
      if (
        !Array.isArray(p.selections) ||
        !p.selections.length ||
        p.selections.length > 500
      )
        throw error("SELECTION", "请选择本次采纳的文件（最多 500 个）。");
      const c = await compareInner(g, dir);
      if (c.digest !== p.expectedDigest)
        throw error("STALE", "基线、候选或原文件已改变，请重新比较。");
      const changes: Mutation[] = [],
        targets = new Set<string>();
      for (const s of p.selections) {
        const sourcePath = safeRel(s.path),
          target = safeRel(s.saveAs ?? s.path),
          row = c.views.find((v) => v.path === sourcePath);
        if (
          !row ||
          targets.has(target.normalize("NFC").toLowerCase()) ||
          exclusion(target) ||
          locked(target, g.protectedPaths) ||
          locked(sourcePath, g.protectedPaths)
        )
          throw error(
            "SELECTION",
            "目标重复、在保护范围内或不在本次比较清单内。",
          );
        targets.add(target.normalize("NFC").toLowerCase());
        const before = await inspect(g.projectRoot, target);
        if (s.saveAs && before)
          throw error("CONFLICT", "另存目标已存在，请选择新名称。");
        if (!s.saveAs && !same(before, record(c.current.files, sourcePath)))
          throw error("STALE", "原文件已改变，请重新比较。");
        const locate = (key: string) => {
          if (key === "base")
            return {
              root: join(dir, "base"),
              entry: record(g.manifest.files, sourcePath),
            };
          if (key === "current")
            return {
              root: g.projectRoot,
              entry: record(c.current.files, sourcePath),
            };
          const b = g.branches.find((x) => x.id === key);
          if (!b) throw error("SELECTION", "未知的文件来源。");
          return {
            root: b.cwd,
            entry: record(c.members.get(b.id)!.files, sourcePath),
          };
        };
        let after: Entry | null;
        if (s.hunks !== undefined) {
          if (s.source !== undefined || !["csv", "text"].includes(row.kind))
            throw error("SELECTION", "该文件不能按段采纳。");
          const mode = locate(s.modeSource ?? "current").entry?.mode;
          if (mode === undefined) throw error("SELECTION", "目标模式不明确。");
          const bytes = selectedText(
            sourcePath,
            c.baseLines.get(sourcePath)!,
            row.hunks,
            s.hunks,
          );
          after = await storeBytes(dir, bytes, mode);
        } else {
          const selected = locate(s.source ?? "");
          after = selected.entry;
          if (after) {
            const actual = await inspect(selected.root, sourcePath);
            if (
              !actual ||
              actual.hash !== after.hash ||
              (s.source !== "base" && !same(actual, after))
            )
              throw error("STALE", "候选文件已改变。");
            await blob(dir, selected.root, sourcePath, actual);
          }
        }
        if (s.saveAs && !after) throw error("SELECTION", "删除操作不能另存。");
        if (same(before, after)) continue;
        if (before) await blob(dir, g.projectRoot, target, before);
        changes.push({ path: target, before, after });
      }
      const j: Journal = {
        mergeId,
        groupId: g.groupId,
        requestId: p.requestId,
        fingerprint,
        status: "applying",
        files: changes,
        dirs: await plannedDirs(g.projectRoot, changes),
        completed: [],
      };
      p.assertWrites?.(changes.map(c => c.path));
      return runBatch(dir, g.projectRoot, j);
    });
  }
  async function undo(p: {
    groupId: string;
    mergeId: string;
    requestId: string;
    assertWrites?: WriteCheck;
  }) {
    return withLock(async () => {
      requestKey(p.requestId);
      const { g, dir } = await load(p.groupId);
      await recoverGroup(dir, g.projectRoot, p.assertWrites);
      if (!/^merge-[0-9a-f]{40}$/.test(p.mergeId))
        throw error("REQUEST", "无效的采纳批次。");
      const j = await readJson<Journal>(journalName(dir, p.mergeId));
      if (j.status === "undone") return receipt(j);
      if (j.status !== "applied")
        throw error("CONFLICT", "只有已应用的批次可撤回。");
      p.assertWrites?.(j.files.map(c => c.path));
      await verifyUndoObjects(dir, j);
      j.undoRequest = p.requestId;
      return runBatch(dir, g.projectRoot, j, true);
    });
  }
  async function verifyReviewMember(groupId: string, memberId: string, baselineDigest: string) {
    return withLock(async () => {
      // Latest-turn reviews use a disposable source. Verify the frozen manifest
      // and the allocated member directory independently of that source.
      const { g, r } = await load(groupId, true);
      const branch = g.branches.find(item => item.id === memberId);
      if (!branch || g.baselineDigest !== baselineDigest ||
          hash(stable([g.manifest.files, g.manifest.directories, g.protectedPaths])) !== baselineDigest)
        throw error("STALE", "评审基线已变化，请重新创建评审。");
      const root = await safeDirectory(r.memberRoot, groupId + "/" + memberId);
      if (branch.cwd !== root) throw error("STALE", "顾问的工作目录已变化。");
      const current = await inventory(root, { protectedPaths: g.protectedPaths });
      if (current.excluded.length || stable(current.directories) !== stable(g.manifest.directories) ||
          Object.keys(current.files).length !== Object.keys(g.manifest.files).length)
        throw error("STALE", "评审工作副本已变化，请重新确认材料。");
      for (const [name, baseline] of Object.entries(g.manifest.files)) {
        const observed = record(current.files, name);
        const mode = locked(name, g.protectedPaths) ? baseline.mode & 0o555 : baseline.mode;
        if (observed?.hash !== baseline.hash || observed.mode !== mode)
          throw error("STALE", "评审文件与冻结材料不一致，请重新确认材料。");
      }
    });
  }
  async function recover(groupId: string, assertWrites?: WriteCheck) {
    return withLock(async () => {
      const { g, dir } = await load(groupId);
      return { groupId, merges: await recoverGroup(dir, g.projectRoot, assertWrites) };
    });
  }
  async function verifyUndoObjects(dir: string, j: Journal) {
    const objects = await safeDirectory(dir, "objects");
    for (const {before} of j.files) {
      if (!before) continue;
      if (!/^[0-9a-f]{64}$/.test(before.hash) || (await inspect(objects, before.hash))?.hash !== before.hash)
        throw error("RECOVERY", "撤回所需的原文件备份缺失或变化，请保留现场。");
    }
  }
  async function verifyMemberDirectories(root: string, id: string, branches: Branch[], partiallyRemoved = false) {
    const names = new Map(branches.map(b => [identifier(b.id), b]));
    if (partiallyRemoved && !(await exists(join(root,id)))) return;
    const dir = await safeDirectory(root,id);
    const children = await readdir(dir);
    if (!partiallyRemoved && children.length !== names.size)
      throw error("RECOVERY", "成员目录库存与清单不一致，请保留现场。");
    for (const name of children) {
      const b = names.get(name);
      if (!b) throw error("RECOVERY", "副本目录中出现未分配的成员，请保留现场。");
      const actual = await safeDirectory(dir,name);
      if (actual !== b.cwd || (b.identity && identity(await lstat(actual)) !== b.identity))
        throw error("STALE", "成员工作目录身份已变化，请恢复原目录。");
    }
  }
  // Report what is physically recoverable. Older closed groups may already be gone.
  async function storage(groupId: string, disposableSource = false) {
    const r = await roots(), id = identifier(groupId), dir = join(r.vault, id);
    try {
      if (await exists(join(r.vault, ".purging-" + id))) return {state: "purging", batches: []};
      if (!(await exists(dir))) {
        if (await exists(join(r.memberRoot, id))) throw error("RECOVERY", "副本尚在，文件清单缺失。");
        return {state: "released", batches: []};
      }
      const {g} = await load(id, disposableSource);
      const records = await groupJournals(dir);
      if (disposableSource && records.length) throw error("RECOVERY", "评审副本包含异常文件操作日志。");
      if (records.some(j => j.status !== "rolled_back" && !j.auxCleaned))
        return {state:"recoveryRequired", reason:"先恢复中断的文件操作，再核对可撤回批次。", batches:[]};
      for (const j of records) {
        if (j.groupId !== id) throw error("RECOVERY", "文件日志与任务组不匹配。");
        if (j.status === "applied") await verifyUndoObjects(dir, j);
      }
      await verifyMemberDirectories(r.memberRoot,id,g.branches);
      return {state: "retained", batches: records.filter(j => j.status === "applied").map(j => j.mergeId)};
    } catch (e) {
      return {state: "unverified", reason: e instanceof Error ? e.message : "无法核实存储。", batches: []};
    }
  }
  async function cleanup(groupId: string, assertWrites?: WriteCheck, disposableSource = false) {
    return withLock(async (r) => {
      const id = identifier(groupId);
      const members = join(r.memberRoot, id), tomb = join(r.vault, ".purging-" + id);
      if (await exists(join(r.vault,id))) {
        if (await exists(tomb)) throw error("RECOVERY", "清理记录冲突，请保留现场。");
        const {g, dir} = await load(id, disposableSource);
        if (disposableSource && (await groupJournals(dir)).length)
          throw error("RECOVERY", "评审副本出现未知写入日志。");
        await verifyMemberDirectories(r.memberRoot,id,g.branches);
        await recoverGroup(dir, g.projectRoot, assertWrites);
        await rename(dir, tomb);
        await syncDirectory(r.vault);
      } else if (!(await exists(tomb))) {
        if (await exists(members)) throw error("RECOVERY", "副本清单缺失，请保留现有文件。");
        return { groupId: id, removed: true };
      }
      await safeDirectory(r.vault, ".purging-" + id);
      if (await exists(members)) {
        const info = await readJson<Stored>(join(tomb, "group.json"));
        if (info.groupId !== id) throw error("RECOVERY", "清理记录与任务组不匹配。");
        await verifyMemberDirectories(r.memberRoot,id,info.branches,true);
      }
      await makeWritableForCleanup(members);
      await rm(members, { recursive: true, force: true });
      await syncDirectory(r.memberRoot);
      await rm(tomb, { recursive: true, force: true });
      await syncDirectory(r.vault);
      return { groupId: id, removed: true };
    });
  }
  return { prepare, describe, compare, apply, undo, recover, verifyReviewMember, storage, cleanup };
}
