import {
  realpath,
  lstat,
  readdir,
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import { isAbsolute, relative, dirname, resolve, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { exec, fail } from "./common.ts";
import { macCodexRules, macMemberCommand } from "./parallel-isolation.ts";
import { macAcpStorageRules } from "./mac-acp-storage.ts";
import { linuxGuard, type LinuxGuardContext } from "./linux-guard.ts";
import { windowsGuardCommand } from "./windows-guard.ts";

function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
async function rejectAliasedFiles(root: string) {
  const check = async (name: string): Promise<void> => {
    const info = await lstat(name);
    if (info.isSymbolicLink())
      throw fail(
        "保护范围含符号链接，请先选择实际目录或移除链接。",
        "ERR_LOCK_UNSUPPORTED",
      );
    if (info.isFile() && info.nlink !== 1)
      throw fail(
        "受保护文件还有其他硬链接，无法保证只读。",
        "ERR_LOCK_UNSUPPORTED",
      );
    if (info.isDirectory())
      for (const item of await readdir(name)) await check(join(name, item));
  };
  await check(root);
}
async function construct(
  cwd: string,
  locks: string[],
  command: string,
  args: string[],
  context: LinuxGuardContext = {},
) {
  if (process.platform === "darwin") {
    if(context.parallelIsolation) return macMemberCommand(cwd,locks,command,args,context);
    const rules = locks.map(
      (p) => "(deny file-write* file-link (subpath " + JSON.stringify(p) + "))",
    );
    if (context.protectedCodex)
      rules.push(...macCodexRules(cwd, context.protectedCodex));
    rules.unshift(...await macAcpStorageRules(cwd, context));
    const ancestors = new Set<string>();
    for (const p of locks)
      for (let a = dirname(p); a !== "/"; a = dirname(a)) ancestors.add(a);
    for (const a of ancestors)
      rules.push(
        "(deny file-write-unlink (literal " + JSON.stringify(a) + "))",
      );
    return {
      command: "/usr/bin/sandbox-exec",
      ...(context.protectedCodex && { env: { CODEX_SQLITE_HOME: context.protectedCodex.scratch } }),
      args: [
        "-p",
        ["(version 1)", "(allow default)", ...rules].join("\n"),
        command,
        ...args,
      ],
    };
  }
  if (process.platform === "linux")
    return linuxGuard(cwd, locks, command, args, context);
  throw fail(
    "此 Host 缺少已验证的文件系统只读保护机制。",
    "ERR_LOCK_UNSUPPORTED",
  );
}
let verified: Promise<void> | undefined;
async function probe() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-guard-")));
  try {
    const locked = join(root, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "sentinel"), "before");
    const guard = await construct(root, [locked], "/bin/sh", [
      "-c",
      'if echo changed > "$1/locked/sentinel" 2>/dev/null; then exit 42; fi; echo ok > "$1/allowed"',
      "glint-guard",
      root,
    ]);
    await exec(guard.command, guard.args, { cwd: root, timeout: 8000 });
    if (
      (await readFile(join(locked, "sentinel"), "utf8")) !== "before" ||
      (await readFile(join(root, "allowed"), "utf8")).trim() !== "ok"
    )
      throw Error("mismatch");
  } catch {
    throw fail(
      "当前 Host 只读保护自检失败，已阻止运行。",
      "ERR_LOCK_UNSUPPORTED",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
export async function guardCommand(
  cwd: string,
  protectedPaths: string[] = [],
  command: string,
  args: string[] = [],
  opts: { readOnly?: boolean } & LinuxGuardContext = {},
): Promise<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> {
  if (!protectedPaths.length && !opts.readOnly && !opts.parallelIsolation) return { command, args };
  const root = await realpath(cwd);
  const locks = new Set<string>();
  for (const input of [...protectedPaths, ...(opts.readOnly ? [root] : [])]) {
    const absolute = resolve(root, input);
    const resolved = await realpath(absolute).catch(() => {
      throw fail("保护目录不存在。", "ERR_LOCK_UNSUPPORTED");
    });
    if (
      !inside(root, resolved) ||
      (resolved !== absolute && !inside(root, absolute))
    )
      throw fail("保护目录超出任务范围。", "ERR_LOCK_UNSUPPORTED");
    if (
      resolved === "/" ||
      (process.platform === "win32" && dirname(resolved) === resolved)
    )
      throw fail(
        "不支持将系统根目录设为任务保护范围。",
        "ERR_LOCK_UNSUPPORTED",
      );
    await rejectAliasedFiles(resolved);
    locks.add(resolved);
  }
  if (process.platform === "win32")
    return windowsGuardCommand(root, [...locks], command, args, opts);
  await (verified ??= probe().catch((error) => {
    verified = undefined;
    throw error;
  }));
  return construct(root, [...locks], command, args, opts);
}

// Check explicitly named targets of native file-edit requests before forwarding
// an approval. Shell commands still run under the OS guard.
export async function protectedEdit(
  cwd: string,
  protectedPaths: string[],
  method: string,
  request: Record<string, any>,
) {
  if (!protectedPaths.length) return false;
  const t = request.toolCall ?? {},
    input = t.rawInput ?? {};
  const paths: string[] = [];
  if (method === "item/fileChange/requestApproval") {
    for (const c of request.changes ?? [])
      if (typeof c.path === "string") paths.push(c.path);
    if (typeof request.grantRoot === "string") paths.push(request.grantRoot);
  } else if (
    method === "session/request_permission" &&
    ["edit", "delete", "move"].includes(t.kind)
  ) {
    for (const k of [
      "path",
      "filePath",
      "file_path",
      "AbsolutePath",
      "TargetFile",
      "destination",
      "source",
    ])
      if (typeof input[k] === "string") paths.push(input[k]);
    for (const l of t.locations ?? [])
      if (typeof l.path === "string") paths.push(l.path);
  }
  for (const p of paths) {
    if (!p || p.includes("\0")) continue;
    const target = resolve(cwd, p);
    const canonical = await realpath(target).catch(() => target);
    for (const lock of protectedPaths) {
      const protectedRoot = await realpath(resolve(cwd, lock)).catch(() =>
        resolve(cwd, lock),
      );
      if (inside(protectedRoot, canonical)) return true;
    }
  }
  return false;
}
