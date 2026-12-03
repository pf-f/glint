import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  lstat,
  readFile,
  writeFile,
  realpath,
  rename,
  link,
  unlink,
  mkdir,
  rmdir,
} from "node:fs/promises";
import { exec, fail, type Dict } from "../providers/common.ts";

type FileEntry = {
  path: string;
  before: string | null;
  after: string;
  mode: number;
};
type Journal = {
  cwd: string;
  profileId: string;
  digest: string;
  source: string;
  phase: "planned" | "applied" | "reverting";
  entries: FileEntry[];
  createdDirs: string[];
  trackedRuleFile: boolean;
};
const stamp = (text: string | null) =>
  text === null ? null : createHash("sha256").update(text).digest("hex");
const marker = ".glint/applied-profile.json";
const begin = "<!-- GLINT:PROFILE:BEGIN -->",
  end = "<!-- GLINT:PROFILE:END -->";
const queues = new Map<string, Promise<unknown>>();
const absent = (e: any) => e.code === "ENOENT";
async function inspect(root: string, rel: string) {
  const full = join(root, rel),
    back = relative(root, full);
  if (isAbsolute(rel) || !back || back === ".." || back.startsWith(".." + sep))
    throw fail("项目路径越界。", "ERR_PROFILE_EXPORT_CONFLICT");
  let dir = root;
  for (const part of back.split(sep).slice(0, -1)) {
    dir = join(dir, part);
    const s = await lstat(dir).catch((e) => {
      if (absent(e)) return null;
      throw e;
    });
    if (s && (!s.isDirectory() || s.isSymbolicLink()))
      throw fail("导出路径含链接或非目录。", "ERR_PROFILE_EXPORT_CONFLICT");
  }
  const file = await lstat(full).catch((e) => {
    if (absent(e)) return null;
    throw e;
  });
  if (!file) return { body: null, mode: 0o644 };
  if (!file.isFile() || file.nlink !== 1 || file.size > 1024 * 1024)
    throw fail(
      "现有路径不是可安全合并的普通小文件。",
      "ERR_PROFILE_EXPORT_CONFLICT",
    );
  const bytes = await readFile(full);
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw fail("现有文件不是 UTF-8 文本。", "ERR_PROFILE_EXPORT_CONFLICT");
  }
  return { body, mode: file.mode & 0o777 };
}
async function replace(root: string, e: FileEntry, want: string | null) {
  const full = join(root, e.path),
    actual = await inspect(root, e.path);
  if (actual.body === want) return;
  if (actual.body !== e.before && actual.body !== e.after)
    throw fail("文件已变化：" + e.path, "ERR_PROFILE_EXPORT_CONFLICT");
  if (want === null) {
    await unlink(full);
    return;
  }
  await mkdir(dirname(full), { recursive: true });
  await inspect(root, e.path);
  const tmp = join(dirname(full), ".glint-export-" + randomUUID());
  try {
    await writeFile(tmp, want, { mode: e.mode, flag: "wx" });
    if ((await inspect(root, e.path)).body !== actual.body)
      throw fail("文件已变化：" + e.path, "ERR_PROFILE_EXPORT_CONFLICT");
    if (actual.body === null) await link(tmp, full);
    else await rename(tmp, full);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
async function save(file: string, value: Journal, first = false) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    if (first) await link(tmp, file);
    else await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
function publicView(j: Journal, conflicts: string[] = []) {
  return {
    digest: j.digest,
    profileId: j.profileId,
    trackedRuleFile: j.trackedRuleFile,
    conflicts,
    files: j.entries.map((e) => ({
      path: e.path,
      action:
        e.before === e.after
          ? "unchanged"
          : e.before === null
            ? "create"
            : "modify",
      beforeSha256: stamp(e.before),
      afterSha256: stamp(e.after),
    })),
  };
}
export function createWorkspaceExport(
  dataDir: string,
  details: (key: string) => Promise<any>,
  describeEnv: (p: Dict) => Promise<Dict>,
) {
  async function operate(method: string, p: Dict) {
    if (typeof p.cwd !== "string" || !isAbsolute(p.cwd))
      throw fail("请选择执行机上的任务目录。", "ERR_WORKSPACE_INVALID");
    const root = await realpath(p.cwd);
    if (dirname(root) === root || !(await lstat(root)).isDirectory())
      throw fail("请选择普通工作区目录。", "ERR_WORKSPACE_INVALID");
    const state = join(
      dataDir,
      "workspace-profile-exports",
      stamp(root)! + ".json",
    );
    const d =
      method === "profile.revertWorkspaceExport"
        ? undefined
        : await details(p.profileId);
    const env =
      d && p.envKey
        ? await describeEnv({ cwd: root, envKey: p.envKey })
        : undefined;
    const source = stamp(
      JSON.stringify([
        p.profileId,
        p.envKey ?? null,
        d?.instructionsMarkdown,
        d?.skillFiles,
        env?.pythonExecutable,
        env?.rExecutable,
      ]),
    )!;
    const prior: Journal | null = await readFile(state, "utf8")
      .then(JSON.parse)
      .catch((e) => {
        if (absent(e)) return null;
        throw e;
      });
    if (prior) {
      if (prior.cwd !== root)
        throw fail("导出记录与目录不符。", "ERR_PROFILE_EXPORT_CONFLICT");
      const conflicts: string[] = [];
      for (const e of prior.entries) {
        const { body } = await inspect(root, e.path);
        if (
          body !== e.after &&
          (prior.phase === "applied" || body !== e.before)
        )
          conflicts.push(e.path);
      }
      if (method === "profile.revertWorkspaceExport") {
        if (conflicts.length)
          throw fail(
            "用户修改了已导出的文件：" + conflicts.join("、"),
            "ERR_PROFILE_EXPORT_CONFLICT",
          );
        prior.phase = "reverting";
        await save(state, prior);
        for (const e of [...prior.entries].reverse())
          await replace(root, e, e.before);
        for (const dir of [...prior.createdDirs].sort(
          (a, b) => b.length - a.length,
        ))
          await rmdir(join(root, dir)).catch((e) => {
            if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code)) throw e;
          });
        await unlink(state);
        return { reverted: true, files: publicView(prior).files };
      }
      if (source !== prior.source || prior.phase === "reverting")
        conflicts.push("请先撤回当前导出");
      if (method === "profile.previewWorkspaceExport")
        return publicView(prior, conflicts);
      if (p.expectedDigest !== prior.digest || conflicts.length)
        throw fail(
          "导出冲突：" + conflicts.join("、"),
          "ERR_PROFILE_EXPORT_CONFLICT",
        );
      if (prior.phase === "planned") {
        for (const e of prior.entries) await replace(root, e, e.after);
        prior.phase = "applied";
        await save(state, prior);
      }
      return { ...publicView(prior), applied: true };
    }
    if (method === "profile.revertWorkspaceExport")
      return { reverted: true, files: [] };
    const conflicts: string[] = [];
    const entries: FileEntry[] = [];
    const add = async (path: string, build: (s: string | null) => string) => {
      const { body, mode } = await inspect(root, path);
      entries.push({ path, before: body, after: build(body), mode });
    };
    const instructions = [
      d.instructionsMarkdown,
      env?.pythonExecutable && "Python: " + env.pythonExecutable,
      env?.rExecutable && "Rscript: " + env.rExecutable,
      env && "请使用这里的解释器，安装依赖前征得用户同意。",
    ]
      .filter(Boolean)
      .join("\n");
    await add("AGENTS.md", (s) => {
      if (s?.includes(begin) || s?.includes(end))
        conflicts.push("AGENTS.md 已含无对应 Host 记录的 Glint 块");
      const nl = s?.includes("\r\n") ? "\r\n" : "\n";
      const block = [begin, instructions.replace(/\r?\n/g, nl), end, ""].join(
        nl,
      );
      return (s ? s + (s.endsWith(nl) ? nl : nl + nl) : "") + block;
    });
    for (const skill of d.skillFiles)
      for (const sub of [".agents/skills/", ".opencode/skills/"]) {
        await add(sub + skill.id + "/SKILL.md", (s) => {
          if (s !== null && s !== skill.content)
            conflicts.push(sub + skill.id + "/SKILL.md");
          return skill.content;
        });
      }
    const git = await lstat(join(root, ".git")).catch((e) => {
      if (absent(e)) return null;
      throw e;
    });
    let tracked = false;
    if (git) {
      try {
        await exec(
          "git",
          ["-C", root, "ls-files", "--error-unmatch", "--", "AGENTS.md"],
          { timeout: 3000 },
        );
        tracked = true;
      } catch {}
      // A linked worktree's exclude file is shared with its parent checkout.
      if (git.isDirectory() && !git.isSymbolicLink()) {
        const excludes = await inspect(root, ".git/info/exclude");
        if (excludes.body !== null)
          await add(".git/info/exclude", (s) => {
            if (s?.includes("# glint-managed:begin"))
              conflicts.push(".git/info/exclude 已含 Glint 规则");
            const added = entries
              .filter((e) => e.path !== "AGENTS.md" && e.before === null)
              .map((e) => "/" + e.path);
            if (entries[0]!.before === null) added.push("/AGENTS.md");
            return (
              (s || "") +
              (s && !s.endsWith("\n") ? "\n" : "") +
              "# glint-managed:begin\n/.glint/applied-profile.json\n" +
              added.join("\n") +
              "\n# glint-managed:end\n"
            );
          });
      }
    }
    const index =
      JSON.stringify(
        {
          version: 1,
          profileId: p.profileId,
          files: entries.map((e) => ({
            path: e.path,
            originalSha256: stamp(e.before),
            appliedSha256: stamp(e.after),
          })),
        },
        null,
        2,
      ) + "\n";
    await add(marker, (s) => {
      if (s !== null) conflicts.push(marker);
      return index;
    });
    const dirs = new Set<string>();
    for (const e of entries) {
      let dir = dirname(e.path);
      while (dir !== ".") {
        if (
          !(await lstat(join(root, dir)).catch((e) => {
            if (absent(e)) return null;
            throw e;
          }))
        )
          dirs.add(dir);
        dir = dirname(dir);
      }
    }
    const digest = stamp(
      JSON.stringify([root, p.profileId, p.envKey || null, entries]),
    )!;
    const plan: Journal = {
      cwd: root,
      profileId: p.profileId,
      phase: "planned",
      source,
      digest,
      entries,
      createdDirs: [...dirs],
      trackedRuleFile: tracked,
    };
    if (method === "profile.previewWorkspaceExport")
      return publicView(plan, conflicts);
    if (
      method !== "profile.applyWorkspaceExport" ||
      p.expectedDigest !== digest ||
      conflicts.length
    )
      throw fail(
        "导出预览已过期或文件冲突：" + conflicts.join("、"),
        "ERR_PROFILE_EXPORT_CONFLICT",
      );
    await save(state, plan, true);
    for (const e of entries) await replace(root, e, e.after);
    plan.phase = "applied";
    await save(state, plan);
    return { ...publicView(plan), applied: true };
  }
  return async (method: string, p: Dict) => {
    if (typeof p.cwd !== "string" || !isAbsolute(p.cwd))
      throw fail("请选择工作目录。", "ERR_WORKSPACE_INVALID");
    const key = await realpath(p.cwd),
      pending = (queues.get(key) ?? Promise.resolve())
        .catch(() => {})
        .then(() => operate(method, p));
    queues.set(key, pending);
    try {
      return await pending;
    } finally {
      if (queues.get(key) === pending) queues.delete(key);
    }
  };
}
