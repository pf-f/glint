import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { Dict } from "./common.ts";

type Change = {
  path: string;
  kind: "add" | "delete" | "update";
  movePath?: string;
};
const key = (p: Dict, item: unknown) =>
  [p.threadId, p.turnId, item].every(
    (v) => typeof v === "string" && v.length > 0,
  )
    ? JSON.stringify([p.threadId, p.turnId, item])
    : undefined;

const filePath = (p: unknown): p is string =>
  typeof p === "string" && p.length > 0 && !/[\u0000-\u001f\u007f]/u.test(p);
function parseChanges(v: unknown): Change[] | undefined {
  if (!Array.isArray(v) || !v.length) return;
  const changes: Change[] = [];
  for (const change of v) {
    const kind = change?.kind;
    if (
      !filePath(change?.path) ||
      typeof change.diff !== "string" ||
      !kind ||
      !["add", "delete", "update"].includes(kind.type) ||
      Object.keys(change).some((k) => !["path", "kind", "diff"].includes(k)) ||
      Object.keys(kind).some(
        (k) => k !== "type" && !(kind.type === "update" && k === "move_path"),
      ) ||
      (kind.move_path != null && !filePath(kind.move_path))
    )
      return;
    changes.push({
      path: change.path,
      kind: kind.type,
      ...(kind.move_path ? { movePath: kind.move_path } : {}),
    });
  }
  return changes;
}
export const changedPaths = (c: Change[]) => [
  ...new Set(c.flatMap((v) => (v.movePath ? [v.path, v.movePath] : [v.path]))),
];

// Only one in-progress proposal can establish the scope of one native item.
// Conflicting/duplicate starts invalidate it until the next turn.
export function codexFileProposals() {
  const pending = new Map<string, Change[] | undefined>();
  return {
    clear: () => pending.clear(),
    started(p: Dict) {
      const id = key(p, p.item?.id);
      if (id && p.item?.type === "fileChange")
        pending.set(
          id,
          !pending.has(id) && p.item.status === "inProgress"
            ? parseChanges(p.item.changes)
            : undefined,
        );
    },
    completed(p: Dict) {
      const id = key(p, p.item?.id);
      if (id) pending.set(id, undefined);
    },
    get(p: Dict, thread: string, turn: string) {
      const id = key(p, p.itemId);
      if (id && thread === p.threadId && turn === p.turnId)
        return pending.get(id);
    },
  };
}
function inside(parent: string, child: string) {
  const r = relative(parent, child);
  return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep);
}

type Validation = "verified" | "protected" | "unverified";
async function validatePath(
  cwd: string,
  name: string,
  locks: string[],
  lockedIds: Set<string>,
): Promise<Validation> {
  // A native patch modifies regular files. Reject paths whose OS meaning
  // differs from an ordinary file under cwd, including Windows device names.
  const parts = name.split(sep === "\\" ? /[\\/]/ : "/");
  if (
    parts.includes("..") ||
    (process.platform === "win32" &&
      (name.startsWith("\\") ||
        (win32.parse(name).root && !/^[a-z]:[\\/]/i.test(name)) ||
        parts.some(
          (s, i) =>
            s !== "." &&
            !(!i && /^[a-z]:$/i.test(s)) &&
            (/[<>:"|?*]|[. ]$/u.test(s) ||
              /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(s)),
        )))
  )
    return "unverified";
  const target = resolve(cwd, name);
  if (target === cwd || !inside(cwd, target)) return "unverified";
  if (locks.some((p) => inside(p, target) || inside(target, p)))
    return "protected";
  let path = cwd;
  for (const component of relative(cwd, target).split(sep)) {
    path = join(path, component);
    try {
      const info = await lstat(path, { bigint: true });
      if (info.ino && lockedIds.has(info.dev + ":" + info.ino))
        return "protected";
      if (
        info.isSymbolicLink() ||
        relative(path, await realpath(path)) !== "" ||
        (path === target
          ? !info.isFile() || info.nlink !== 1n
          : !info.isDirectory())
      )
        return "unverified";
    } catch (e: any) {
      return e?.code === "ENOENT" ? "verified" : "unverified";
    }
  }
  return "verified";
}
export async function fileApprovalScope(
  cwd: string,
  locks: string[],
  request: Dict,
  changes?: Change[],
): Promise<Validation> {
  if (
    !changes?.length ||
    request.grantRoot != null ||
    Object.keys(request).some(
      (k) =>
        ![
          "threadId",
          "turnId",
          "itemId",
          "reason",
          "startedAtMs",
          "grantRoot",
        ].includes(k),
    )
  )
    return "unverified";
  const resolved = [];
  const lockedIds = new Set<string>();
  try {
    for (const lock of locks) {
      const path = await realpath(resolve(cwd, lock));
      resolved.push(path);
      const info = await lstat(path, { bigint: true });
      if (info.ino) lockedIds.add(info.dev + ":" + info.ino);
    }
  } catch {
    return "unverified";
  }
  for (const name of changedPaths(changes)) {
    const status = await validatePath(cwd, name, resolved, lockedIds);
    if (status !== "verified") return status;
  }
  return "verified";
}
