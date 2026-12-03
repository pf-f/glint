import { constants, type Stats } from "node:fs";
import {
  open,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  copyFile,
  chmod,
  readFile,
  statfs,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { posix } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TaskError } from "../../../protocol/src/tasks.ts";

const exec = promisify(execFile);
export const error = (code: string, message: string) =>
  new TaskError("ERR_PARALLEL_" + code, message);
export const missing = (e: unknown) =>
  (e as NodeJS.ErrnoException)?.code === "ENOENT";
export function identifier(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value)
  )
    throw error("PATH", "标识无效。");
  return value;
}
export function safeRel(value: unknown) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4096 ||
    isAbsolute(value) ||
    win32.isAbsolute(value) ||
    /[\\\u0000-\u001f:]/.test(value) ||
    value
      .split("/")
      .some(
        (p) =>
          !p ||
          p === "." ||
          p === ".." ||
          /[ .]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    throw error("PATH", "文件路径必须是可核对的项目相对路径。");
  return value;
}
export { inside } from "./workspace-paths.ts";
export function locked(path: string, locks: string[]) {
  const key = path.normalize("NFC").toLowerCase();
  return locks.some((p) => {
    const lock = p.normalize("NFC").toLowerCase();
    return key === lock || key.startsWith(lock + "/");
  });
}
const cachedNames = new Set([
  ".git",
  ".svn",
  ".hg",
  ".glint",
  ".glint-build",
  "node_modules",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".ipynb_checkpoints",
  ".rproj.user",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".tox",
  ".ds_store",
]);
const secretNames = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".codex",
  ".opencode",
  ".gemini",
  ".antigravity",
  ".sshconfig",
  ".htpasswd",
  ".password-store",
  "tokens.json",
  "secrets.json",
  "service-account.json",
  "application_default_credentials.json",
  ".git-credentials",
  "credentials.json",
  "auth.json",
  "id_rsa",
  "id_ed25519",
]);
export function exclusion(path: string) {
  const parts = path.toLowerCase().split("/");
  if (
    parts.some(
      (p) =>
        secretNames.has(p) ||
        /^\.env(?:$|\.)/.test(p) ||
        /\.(?:p12|pfx|pem|key|kdbx|jks)$/.test(p),
    )
  )
    return "credential";
  if (
    parts.some(
      (p) =>
        cachedNames.has(p) ||
        p.startsWith(".glint-merge-") ||
        p.startsWith(".glint-members-"),
    )
  )
    return "metadata_or_cache";
  return undefined;
}
export async function safeDirectory(root: string, rel: string, create = false) {
  let cursor = root;
  for (const part of rel === "" ? [] : safeRel(rel).split("/")) {
    cursor = join(cursor, part);
    if (create)
      await mkdir(cursor, { mode: 0o700 }).catch((e) => {
        if (e.code !== "EEXIST") throw e;
      });
    const s = await lstat(cursor);
    if (!s.isDirectory() || s.isSymbolicLink())
      throw error("PATH", "路径包含链接、非目录或已变化。");
  }
  return cursor;
}
export type Entry = { hash: string; size: number; mode: number };
export const same = (
  a: Entry | null | undefined,
  b: Entry | null | undefined,
) =>
  (a?.hash ?? null) === (b?.hash ?? null) &&
  (a?.mode ?? null) === (b?.mode ?? null);
function identity(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs
  );
}
export async function inspect(
  root: string,
  rel: string,
  saveTo?: string,
  preserveMode = false,
): Promise<Entry | null> {
  const file = join(root, safeRel(rel)),
    parent = posix.dirname(rel);
  try {
    await safeDirectory(root, parent === "." ? "" : parent);
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
  const initial = await lstat(file).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
  if (!initial) return null;
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1)
    throw error("PATH", "文件存在链接或不是单一普通文件。");
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await fd.stat();
    if (!identity(initial, before)) throw error("STALE", "读取时文件已变化。");
    const h = createHash("sha256"),
      buf = Buffer.allocUnsafe(256 * 1024);
    const out = saveTo ? await open(saveTo, "wx", 0o600) : undefined;
    try {
      let pos = 0;
      for (;;) {
        const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        h.update(buf.subarray(0, bytesRead));
        if (out) {
          let n = 0;
          while (n < bytesRead) {
            const w = await out.write(buf, n, bytesRead - n, pos + n);
            if (!w.bytesWritten) throw error("IO", "文件写入未完成。");
            n += w.bytesWritten;
          }
        }
        pos += bytesRead;
      }
      const end = await fd.stat(),
        byName = await lstat(file);
      if (
        pos !== before.size ||
        !identity(before, end) ||
        !identity(before, byName)
      )
        throw error("STALE", "快照读取期间文件已变化，请重试。");
      if (out && preserveMode) await out.chmod(before.mode & 0o777);
      if (out) await out.sync();
      return { size: pos, hash: h.digest("hex"), mode: before.mode & 0o777 };
    } finally {
      await out?.close();
    }
  } finally {
    await fd.close();
  }
}
export async function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const fd = await open(dir, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
export async function jsonWrite(file: string, value: unknown) {
  const tmp = join(dirname(file), "." + randomUUID() + ".tmp");
  const fd = await open(tmp, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify(value));
    await fd.sync();
  } finally {
    await fd.close();
  }
  try {
    await rename(tmp, file);
    await syncDirectory(dirname(file));
  } finally {
    await rm(tmp, { force: true });
  }
}
export async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8"));
}
export type Manifest = {
  files: Record<string, Entry>;
  directories: string[];
  excluded: { path: string; reason: string; size: number | null }[];
  bytes: number;
  git: boolean;
};
export async function gitInventory(root: string) {
  const options = {
    cwd: root,
    encoding: "utf8" as const,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  };
  try {
    const r = await exec(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      options,
    );
    if (r.stdout.trim() !== "true") return undefined;
  } catch (e) {
    const exists = await lstat(join(root, ".git")).catch(() => null);
    if (exists) throw error("GIT", "无法核实 Git 工作区的当前文件。");
    return undefined;
  }
  const r = await exec(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."],
    options,
  );
  return new Set(r.stdout.split("\0").filter(Boolean));
}
export async function inventory(
  root: string,
  options: {
    captureDir?: string;
    gitFiles?: Set<string>;
    protectedPaths: string[];
  },
) {
  const files: Record<string, Entry> = Object.create(null),
    directories: string[] = [],
    excluded: Manifest["excluded"] = [];
  const gitDirs = options.gitFiles ? new Set<string>() : undefined;
  for (const file of options.gitFiles ?? []) {
    let d = posix.dirname(file);
    while (d !== ".") {
      gitDirs?.add(d);
      d = posix.dirname(d);
    }
  }
  // Count excluded content from metadata only. Private namespaces and very large caches
  // are deliberately left with an unknown size instead of reporting zero bytes.
  let metadataBudget = 5000;
  async function omittedBytes(path: string): Promise<number | null> {
    try {
      if (--metadataBudget < 0) return null;
      const s = await lstat(path);
      if (s.isFile() || s.isSymbolicLink()) return s.size;
      if (!s.isDirectory()) return null;
      let total = 0;
      for (const name of await readdir(path)) {
        if (exclusion(name) === "credential") return null;
        const size = await omittedBytes(join(path, name));
        if (size === null) return null;
        total += size;
      }
      return total;
    } catch {
      return null;
    }
  }
  let bytes = 0,
    count = 0;
  async function walk(dir: string) {
    for (const row of (
      await readdir(join(root, dir), { withFileTypes: true })
    ).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (++count > 150000)
        throw error("LIMIT", "自动准备超过 150000 项，尚未生成可用副本。");
      const rel = dir ? dir + "/" + row.name : row.name;
      let reason = exclusion(rel);
      try {
        safeRel(rel);
      } catch {
        reason = "unsupported_path";
      }
      if (!reason && row.isSymbolicLink()) reason = "link";
      if (!reason && !row.isDirectory() && !row.isFile())
        reason = "special_file";
      const explicit =
        locked(rel, options.protectedPaths) ||
        options.protectedPaths.some((p) => p.startsWith(rel + "/"));
      if (
        !reason &&
        !explicit &&
        options.gitFiles &&
        !(row.isDirectory() ? gitDirs!.has(rel) : options.gitFiles.has(rel))
      )
        reason = "git_ignored";
      if (reason) {
        const path = join(root, rel);
        const size =
          row.isFile() || row.isSymbolicLink()
            ? (await lstat(path)).size
            : options.captureDir && reason !== "credential" && row.isDirectory()
              ? await omittedBytes(path)
              : null;
        excluded.push({ path: rel, reason, size });
        continue;
      }
      if (row.isDirectory()) {
        directories.push(rel);
        if (options.captureDir)
          await mkdir(join(options.captureDir, rel), { mode: 0o700 });
        await walk(rel);
        continue;
      }
      const s = await lstat(join(root, rel));
      if (s.nlink !== 1) {
        excluded.push({ path: rel, reason: "hard_link", size: s.size });
        continue;
      }
      const stamp = await inspect(
        root,
        rel,
        options.captureDir ? join(options.captureDir, rel) : undefined,
      );
      if (!stamp) throw error("STALE", "扫描过程中文件消失。");
      files[rel] = stamp;
      bytes += stamp.size;
    }
  }
  await walk("");
  return { files, directories, excluded, bytes, git: !!options.gitFiles };
}
export async function memberCopy(
  base: string,
  dest: string,
  m: Manifest,
  locks: string[],
) {
  await mkdir(dest, { mode: 0o700 });
  for (const d of m.directories) await mkdir(join(dest, d), { mode: 0o700 });
  for (const [p, f] of Object.entries(m.files)) {
    await copyFile(
      join(base, p),
      join(dest, p),
      constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
    );
    await chmod(join(dest, p), locked(p, locks) ? f.mode & 0o555 : f.mode);
  }
  // chmod is supplementary. Actual task startup requires native filesystem isolation.
  for (const d of [...m.directories].reverse())
    if (locked(d, locks)) await chmod(join(dest, d), 0o555);
}
export async function makeWritableForCleanup(root: string) {
  const s = await lstat(root).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
  if (!s || !s.isDirectory() || s.isSymbolicLink()) return;
  await chmod(root, 0o700);
  for (const e of await readdir(root, { withFileTypes: true }))
    if (e.isDirectory() && !e.isSymbolicLink())
      await makeWritableForCleanup(join(root, e.name));
}
export async function assertSpace(root: string, n: number) {
  const s = await statfs(root, { bigint: true });
  if (s.bavail * s.bsize < BigInt(n))
    throw error("SPACE", "磁盘空间不足，未生成工作副本。");
}
export function relLock(root: string, p: string) {
  const out = relative(root, resolve(root, p)).split(sep).join("/");
  return safeRel(out);
}
export const parentFor = (p: string) =>
  dirname(p) === "." ? "" : dirname(p).split(sep).join("/");
