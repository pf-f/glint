import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, posix, relative, resolve, sep } from "node:path";
import { digest } from "../../../core/src/handoff.ts";
import { exclusion, gitInventory, locked, safeDirectory, safeRel } from "./parallel-files-storage.ts";
import { inside } from "./workspace-paths.ts";
import { executionIdentity } from "./worktrees.ts";

const maxEntries = 1200;
const maxFileBytes = 128 * 1024;
const maxBytes = 5 * 1024 * 1024;
export type Fingerprint = { hash?: string; mode: number; size: number; mtimeMs: number };
export type Observation = {
  cwdId: string; files: Record<string, Fingerprint>; absent: string[]; omitted: string[];
  partial: boolean; git: boolean; hashed: number; bytes: number; elapsedMs?: number;
};
export type ObservationPoint = { seq: number; dispatchId: string; observation: Observation };
export type ObserveInput = {
  cwd: string; protectedPaths?: string[]; priority?: string[]; previousPaths?: string[]; entryLimit?: number;
};

export function materialScope(cwd: string, protectedPaths: string[] = []) {
  const roots = protectedPaths.map((p) => resolve(cwd, p));
  const protectedRoot = roots.some((p) => inside(p, cwd));
  const locks = roots.map((p) => relative(cwd, p).split(sep).join("/"));
  return (path: string) => {
    try { safeRel(path); } catch { return false; }
    return !protectedRoot && !exclusion(path) && !locked(path, locks);
  };
}

// Content is retained only for the existing, writable-turn diff. Read-only
// audits and handoff previews use exactly the same scanner without bodies.
export async function observeWorkspace(input: ObserveInput, keepText = false) {
  const start = performance.now();
  const entryLimit = Math.min(maxEntries, input.entryLimit ?? maxEntries);
  const { cwd } = input, allowed = materialScope(cwd, input.protectedPaths);
  const cwdId = executionIdentity(cwd);
  const git = await gitInventory(cwd);
  const observation: Observation = {
    cwdId, files: Object.create(null), absent: [], omitted: [],
    partial: false, git: !!git, hashed: 0, bytes: 0,
  };
  const bodies: Record<string, string | null> = Object.create(null);
  const seen = new Set<string>();
  let entries = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  async function capture(name: string) {
    if (!allowed(name) || seen.has(name)) return;
    if (entries >= entryLimit) { observation.partial = true; return; }
    seen.add(name);
    entries++;
    try {
      const dir = posix.dirname(name);
      await safeDirectory(cwd, dir === "." ? "" : dir);
      const path = join(cwd, name), s = await lstat(path);
      // An old tracked file can become ignored. Its bytes and metadata must
      // never re-enter the new observation via a prior observation's path.
      if (git && !git.has(name)) { observation.omitted.push(name); return; }
      if (!s.isFile() || s.nlink !== 1) { observation.omitted.push(name); return; }
      const stamp: Fingerprint = { mode: s.mode & 0o777, size: s.size, mtimeMs: s.mtimeMs };
      if (s.size > maxFileBytes || observation.bytes + s.size > maxBytes) {
        observation.files[name] = stamp;
        return;
      }
      const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const before = await fd.stat();
        if (!before.isFile() || before.nlink !== 1 || before.dev !== s.dev || before.ino !== s.ino) {
          observation.omitted.push(name); return;
        }
        const content = Buffer.alloc(s.size);
        let offset = 0;
        while (offset < s.size) {
          const { bytesRead } = await fd.read(content, offset, s.size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const after = await fd.stat(), byName = await lstat(path);
        if (offset !== s.size || [before, after, byName].some((v) =>
          v.ino !== s.ino || v.dev !== s.dev || v.size !== s.size || v.nlink !== 1 ||
          v.mtimeMs !== s.mtimeMs || v.ctimeMs !== s.ctimeMs)) {
          observation.omitted.push(name); return;
        }
        observation.files[name] = { ...stamp, hash: digest(content) };
        observation.hashed++;
        observation.bytes += content.length;
        if (keepText) {
          bodies[name] = null;
          if (!content.includes(0)) {
            try { bodies[name] = decoder.decode(content); } catch { /* Binary. */ }
          }
        }
      } finally { await fd.close(); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") observation.absent.push(name);
      else observation.omitted.push(name);
    }
  }

  // Reserve the worst-case byte budget for a batch before issuing reads.
  // Near the limit, keep the original filename order for deciding which
  // bodies fit. Explicit user selections are captured first below.
  const batchSize = 8;
  async function captureBatch(names: string[]) {
    if (maxBytes - observation.bytes >= names.length * maxFileBytes)
      await Promise.all(names.map(capture));
    else
      for (const name of names) await capture(name);
  }
  async function walk(folder: string) {
    let children;
    try {
      await safeDirectory(cwd, folder);
      children = await readdir(join(cwd, folder), { withFileTypes: true });
    } catch { observation.partial = true; return; }
    const batch: string[] = [];
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entries >= entryLimit) { observation.partial = true; break; }
      const name = folder ? folder + "/" + child.name : child.name;
      if (!allowed(name)) continue;
      if (child.isDirectory()) {
        await captureBatch(batch.splice(0));
        if (entries >= entryLimit) { observation.partial = true; break; }
        entries++; await walk(name);
      } else {
        batch.push(name);
        if (batch.length === batchSize) await captureBatch(batch.splice(0));
      }
    }
    await captureBatch(batch);
  }
  for (const name of (input.priority ?? []).slice(0, 132)) await capture(name);
  if (git) {
    const names = [...git].sort();
    for (let start = 0; start < names.length; start += batchSize) {
      if (entries >= entryLimit) { observation.partial = true; break; }
      await captureBatch(names.slice(start, start + batchSize));
    }
  } else await walk("");
  // A missing entry in a partial inventory is not evidence of deletion.
  // Check formerly observed paths while the remaining scan budget permits.
  for (const path of input.previousPaths ?? []) {
    if (entries >= entryLimit) break;
    if (!seen.has(path)) await capture(path);
  }
  if (executionIdentity(cwd) !== cwdId) throw new Error("文件核对期间工作目录已更换。");
  observation.elapsedMs = Math.round(performance.now() - start);
  return { observation, bodies };
}

export type ObservedChange = { path: string; kind: "added" | "seen" | "modified" | "deleted" | "restored" | "metadata" };
export function observationChanges(before: Observation, after: Observation, allowed: (path: string) => boolean, initial?: Observation): ObservedChange[] {
  if (before.cwdId !== after.cwdId) return [];
  const changes: ObservedChange[] = [];
  const earlierAbsent = new Set(before.absent), laterAbsent = new Set(after.absent);
  const earlierOmissions = new Set(before.omitted);
  for (const path of [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort()) {
    if (!allowed(path)) continue;
    // Manifests reloaded from JSON have a normal Object prototype.
    const a = Object.hasOwn(before.files, path) ? before.files[path] : undefined;
    const b = Object.hasOwn(after.files, path) ? after.files[path] : undefined;
    if (!b) {
      if (a && laterAbsent.has(path)) changes.push({ path, kind: "deleted" });
    } else if (!a) {
      const knownAbsent = earlierAbsent.has(path) || (!before.git && !before.partial && !earlierOmissions.has(path));
      changes.push({ path, kind: knownAbsent ? "added" : "seen" });
    } else if (a.hash && b.hash) {
      if (a.hash === b.hash && a.mode === b.mode) continue;
      const origin = initial?.cwdId === after.cwdId && Object.hasOwn(initial.files, path) ? initial.files[path] : undefined;
      changes.push({ path, kind: origin?.hash === b.hash && origin?.mode === b.mode ? "restored" : "modified" });
    } else if (a.mtimeMs !== b.mtimeMs || a.size !== b.size || a.mode !== b.mode) {
      changes.push({ path, kind: "metadata" });
    }
  }
  return changes;
}

export const observationLabel = {
  added: "新增", seen: "首次观察到", modified: "已修改", deleted: "已移除", restored: "恢复到任务初态", metadata: "仅元数据变化",
};
export function summarizeObservation(o: Observation) {
  return { hashed: o.hashed, bytes: o.bytes, elapsedMs: o.elapsedMs, metadata: Object.keys(o.files).length - o.hashed, omitted: o.omitted.length, partial: o.partial };
}

export function observationKey(taskId: string, cwdId: string, branchId?: string) {
  return "files.observation.v1." + [taskId, cwdId, branchId ?? "initial"].join(".");
}
