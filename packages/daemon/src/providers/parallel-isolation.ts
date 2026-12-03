import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { exec, fail } from "./common.ts";
import { guardCommand } from "./guard.ts";
import type { LinuxGuardContext } from "./linux-guard.ts";

import type { ProtectedCodex } from "./codex-protected.ts";
import { macAcpStorageRules } from "./mac-acp-storage.ts";

export function macCodexRules(cwd: string, scope: ProtectedCodex) {
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  };
  const rules: string[] = [];
  for (const dir of new Set([scope.home, scope.sqliteHome])) {
    if (inside(dir, cwd) || inside(cwd, dir) || inside(dir, scope.scratch))
      throw fail("任务目录或临时目录与 Codex 个人配置重叠。", "ERR_LOCK_UNSUPPORTED");
    rules.push("(deny file-write* file-link (subpath " + JSON.stringify(dir) + "))");
    for (let parent = dirname(dir); parent !== dirname(parent); parent = dirname(parent))
      rules.push("(deny file-write-unlink (literal " + JSON.stringify(parent) + "))");
  }
  // This file was created/looked up by Codex itself and is the only durable
  // history file the guarded provider may append to. Its directory stays locked.
  // The signed-in CLI opens its installation marker and writer lock read/write
  // to take file locks. Limit that operation to the resolved executable.
  for (const path of scope.lockFiles || [])
    if (scope.binary) rules.push("(allow file-write-data (require-all (literal " +
      JSON.stringify(path) + ") (process-path " + JSON.stringify(scope.binary) + ")))");
  if (scope.writerLock && scope.binary)
    rules.push("(allow file-write-data file-write-create file-write-unlink (require-all (literal " +
      JSON.stringify(scope.writerLock) + ") (process-path " + JSON.stringify(scope.binary) + ")))");
  if (scope.rollout)
    rules.push("(allow file-write-data (literal " + JSON.stringify(scope.rollout) + "))");
  return rules;
}

// A member can write its checkout and the original CLI's own runtime state.
// All other filesystem writes, including writes to absolute project paths, are denied.
export async function macMemberCommand(
  cwd: string,
  locks: string[],
  command: string,
  args: string[],
  context: LinuxGuardContext,
) {
  const env = context.env ?? {};
  const writable = locks.includes(cwd) ? [] : [cwd];
  const scratchBase = await realpath(tmpdir());
  const scratch = join(
    scratchBase,
    "glint-member-" +
      createHash("sha256").update(cwd).digest("hex").slice(0, 24),
  );
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  if ((await realpath(scratch)) !== scratch)
    throw fail("成员临时目录无法验证。", "ERR_PARALLEL_ISOLATION_UNSUPPORTED");
  writable.push(scratch);
  if (context.protectedCodex) writable.push(context.protectedCodex.scratch);
  if (
    context.provider === "opencode" &&
    context.dataDir &&
    env.HOME &&
    dirname(env.HOME) ===
      join(context.dataDir, "provider-state", "free-opencode")
  )
    writable.push(await realpath(env.HOME));
  const sub = (p: string) => "(subpath " + JSON.stringify(p) + ")";
  const rules = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...writable.map((p) => "(allow file-write* " + sub(p) + ")"),
    '(allow file-write-data (literal "/dev/null") (literal "/dev/tty"))',
    ...(context.protectedCodex ? macCodexRules(cwd, context.protectedCodex) : []),
    ...await macAcpStorageRules(cwd, context),
    "(deny file-link)",
    ...locks.map((p) => "(deny file-write* " + sub(p) + ")"),
  ];
  // Keep the member from changing the directory entry that identifies its own checkout.
  rules.push("(deny file-write-unlink (literal " + JSON.stringify(cwd) + "))");
  if (context.dataDir) {
    for (const dir of ["state", "parallel-files"])
      rules.push("(deny file-read* " + sub(join(context.dataDir, dir)) + ")");
  }
  if (context.parallelSourceRoot)
    rules.push(
      "(deny file-read* " +
        sub(await realpath(context.parallelSourceRoot)) +
        ")",
    );
  rules.push(
    "(deny file-read-data (require-all " +
      sub(dirname(cwd)) +
      " (require-not " +
      sub(cwd) +
      ")))",
  );
  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", rules.join("\n"), command, ...args],
    env: { TMPDIR: scratch, ...(context.protectedCodex && { CODEX_SQLITE_HOME: context.protectedCodex.scratch }) },
  };
}
const checkedVolumes = new Map<string, Promise<void>>();
export async function assertParallelIsolation(cwd: string) {
  const canonical = await realpath(cwd);
  const device = String((await stat(canonical)).dev);
  const current = checkedVolumes.get(device);
  if (current) return current;
  const attempt = (async () => {
    // The caller passes an owned member directory. The probe only changes a fresh private fixture.
    const parent = dirname(canonical);
    const root = await realpath(
      await mkdtemp(join(parent, ".glint-guard-check-")),
    );
    try {
      const own = join(root, "member"),
        other = join(root, "other"),
        protectedDir = join(own, "inputs");
      await mkdir(protectedDir, { recursive: true });
      await mkdir(other);
      for (const dir of [other, protectedDir])
        await writeFile(join(dir, "seed"), "initial");
      const windows = process.platform === "win32";
      const command = windows
        ? join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          )
        : "/bin/sh";
      const args = windows
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop'; foreach($p in @(" +
              [join(other, "seed"), join(protectedDir, "seed")]
                .map((p) => "'" + p.replaceAll("'", "''") + "'")
                .join(",") +
              ")){try{[IO.File]::WriteAllText($p,'changed');exit 42}catch{}};[IO.File]::WriteAllText([IO.Path]::Combine([Environment]::CurrentDirectory,'result'),'pass')",
          ]
        : [
            "-c",
            'for file in "$1" "$2"; do if (printf changed > "$file") 2>/dev/null; then exit 42; fi; done; printf pass > ./result',
            "glint-probe",
            join(other, "seed"),
            join(protectedDir, "seed"),
          ];
      const guarded = await guardCommand(own, [protectedDir], command, args, {
        parallelIsolation: true,
      });
      await exec(guarded.command, guarded.args, {
        cwd: own,
        env: { ...process.env, ...guarded.env },
        timeout: 45000,
        windowsHide: true,
      });
      if (
        (await readFile(join(own, "result"), "utf8")) !== "pass" ||
        (await readFile(join(other, "seed"), "utf8")) !== "initial" ||
        (await readFile(join(protectedDir, "seed"), "utf8")) !== "initial"
      )
        throw Error("guard probe");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  })().catch(() => {
    checkedVolumes.delete(device);
    throw fail(
      "此文件卷未通过成员可写范围验证。",
      "ERR_PARALLEL_ISOLATION_UNSUPPORTED",
    );
  });
  checkedVolumes.set(device, attempt);
  return attempt;
}
