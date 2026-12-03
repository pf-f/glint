import {
  readFile,
  readdir,
  mkdir,
  rename,
  writeFile,
  realpath,
  stat,
} from "node:fs/promises";
import { join, dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { createWorkspaceExport } from "./export.ts";
import { applyExecutionEnv } from "./activation.ts";
import { guardCommand } from "../providers/guard.ts";
import {
  exec,
  findBinary,
  executable,
  fail,
  type Dict,
} from "../providers/common.ts";

import { manifest, idRx } from "./schema.ts";
const builtinIds = ["general", "software-dev", "data-analysis"];
function id(value: any) {
  if (typeof value !== "string" || !idRx.test(value))
    throw fail("场景标识无效。", "ERR_PROFILE_INVALID");
  return value;
}
async function profileRoot() {
  const resourceDir = (process as NodeJS.Process & { resourcesPath?: string })
    .resourcesPath;
  for (const p of [
    process.env.GLINT_PROFILES_DIR,
    resourceDir && join(resourceDir, "profiles"),
    typeof import.meta.url === "string"
      ? fileURLToPath(new URL("../../../../profiles/", import.meta.url))
      : undefined,
    join(process.cwd(), "profiles"),
    join(dirname(process.argv[1] || "."), "profiles"),
    join(dirname(process.argv[1] || "."), "../profiles"),
  ]) {
    if (
      p &&
      (await stat(join(p, "general", "profile.yaml"))
        .then((s) => s.isFile())
        .catch(() => false))
    )
      return p;
  }
  throw fail("找不到随 Glint 发布的场景包。", "ERR_PROFILE_MISSING");
}
export function createProfiles(dataDir: string) {
  const custom = join(dataDir, "profiles");
  type SkillFile = { id: string; title: string; content: string };
  async function checkedText(
    dir: string,
    rel: string,
    limit: number,
    optional = false,
  ): Promise<string | null> {
    const path = join(dir, rel);
    const canonical = await realpath(path).catch((e) => {
      if (optional && e.code === "ENOENT") return null;
      throw e;
    });
    if (!canonical) return null;
    const suffix = relative(dir, canonical);
    const source = await stat(canonical);
    if (
      isAbsolute(suffix) ||
      suffix === ".." ||
      suffix.startsWith(".." + sep) ||
      !source.isFile() ||
      source.size > limit
    )
      throw fail("场景文件超出目录或大小限制。", "ERR_PROFILE_INVALID");
    return readFile(canonical, "utf8");
  }
  function checkedSkills(skills: unknown): SkillFile[] {
    if (!Array.isArray(skills) || skills.length > 16)
      throw fail("技能清单无效。", "ERR_PROFILE_INVALID");
    const keys = new Set<string>();
    return skills.map((s: Dict) => {
      const key = id(s.id);
      if (
        keys.has(key) ||
        typeof s.content !== "string" ||
        Buffer.byteLength(s.content) > 32768
      )
        throw fail("技能内容无效或名称重复。", "ERR_PROFILE_INVALID");
      keys.add(key);
      return {
        id: key,
        title: typeof s.title === "string" ? s.title : key,
        content: s.content,
      };
    });
  }
  async function loadDefinition(
    key: string,
    lineage: string[] = [],
  ): Promise<{ raw: Dict; instructions: string; skills: SkillFile[] }> {
    id(key);
    if (lineage.includes(key) || lineage.length > 8)
      throw fail("场景继承存在循环或层数过深。", "ERR_PROFILE_INVALID");
    const base = await realpath(
        builtinIds.includes(key) ? await profileRoot() : custom,
      ),
      dir = join(base, key);
    if ((await realpath(dir)) !== dir)
      throw fail("场景目录不能指向其他位置。", "ERR_PROFILE_INVALID");
    const raw = parse((await checkedText(dir, "profile.yaml", 131072))!);
    const own = manifest(raw, key);
    const parents = await Promise.all(
      own.extends.map((k: string) => loadDefinition(k, [...lineage, key])),
    );
    const sources = [...parents.map((d) => d.raw), raw],
      servers = new Map<string, Dict>(),
      skills = new Map<string, SkillFile>();
    for (const source of sources)
      for (const tool of source.mcpServers ?? []) servers.set(tool.name, tool);
    for (const d of parents)
      for (const skill of d.skills) skills.set(skill.id, skill);
    for (const skill of checkedSkills(raw.skills ?? []))
      skills.set(skill.id, skill);
    const folder = raw.skillsDir ?? "skills";
    for (const entry of (
      await readdir(join(dir, folder), { withFileTypes: true }).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      })
    )
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const skillId = id(entry.name);
      const content = (await checkedText(
        dir,
        join(folder, skillId, "SKILL.md"),
        32768,
      ))!;
      skills.set(skillId, { id: skillId, title: skillId, content });
    }
    if (skills.size > 16)
      throw fail("场景技能数量超出限制。", "ERR_PROFILE_INVALID");
    const local =
      raw.instructionsMarkdown ??
      (await checkedText(
        dir,
        own.instructionsFile,
        131072,
        parents.length > 0,
      ));
    if (local !== null && typeof local !== "string")
      throw fail("场景说明无效。", "ERR_PROFILE_INVALID");
    const instructions = [...parents.map((d) => d.instructions), local ?? ""]
      .filter(Boolean)
      .join("\n\n");
    if (Buffer.byteLength(instructions) > 131072)
      throw fail("场景说明过大。", "ERR_PROFILE_INVALID");
    const merged = Object.assign(Object.create(null), ...sources, {
      id: key,
      environment: Object.assign(
        Object.create(null),
        ...sources.map((s) => s.environment ?? {}),
      ),
      workspaceDefaults: Object.assign(
        Object.create(null),
        ...sources.map((s) => s.workspaceDefaults ?? {}),
      ),
      mcpServers: [...servers.values()],
    });
    if (raw.workspaceDefaults?.starters && raw.starters === undefined)
      merged.starters = raw.workspaceDefaults.starters;
    return { raw: merged, instructions, skills: [...skills.values()] };
  }
  async function detail(key: string) {
    const def = await loadDefinition(key),
      spec = manifest(def.raw, key),
      instructions = def.instructions,
      skillFiles = def.skills;
    const mcpServers = await Promise.all(
      spec.mcpServers.map(async (m: Dict) => {
        const configFile = join(
          dataDir,
          "profile-tool-settings",
          key,
          m.name + ".json",
        );
        const saved = await readFile(configFile, "utf8")
          .then(JSON.parse)
          .catch((e: any) => {
            if (e.code === "ENOENT") return {};
            throw e;
          });
        if (m.transport === "http")
          return {
            ...m,
            command: null,
            enabled: saved.enabled ?? m.enabledByDefault,
            available: true,
            customPath: null,
          };
        const command = saved.customPath || m.command;
        const bin = isAbsolute(command)
          ? (await executable(command))
            ? { path: command }
            : null
          : await findBinary(command);
        return {
          ...m,
          command: bin?.path || command,
          enabled: saved.enabled ?? m.enabledByDefault,
          available: !!bin,
          customPath: saved.customPath ?? null,
        };
      }),
    );
    return {
      manifest: { ...spec, mcpServers },
      instructionsMarkdown: instructions,
      skillFiles,
    };
  }
  const exportWorkspace = createWorkspaceExport(dataDir, detail, inspectEnv);
  async function call(method: string, p: Dict) {
    if (
      [
        "profile.previewWorkspaceExport",
        "profile.applyWorkspaceExport",
        "profile.revertWorkspaceExport",
      ].includes(method)
    )
      return exportWorkspace(method, p);
    if (method === "profile.getDetail") return detail(p.profileId);
    if (method === "profile.list") {
      const extra = await readdir(custom, { withFileTypes: true }).catch(
        () => [],
      );
      const list = await Promise.all(
        [
          ...builtinIds,
          ...extra
            .filter(
              (e) =>
                e.isDirectory() &&
                idRx.test(e.name) &&
                !builtinIds.includes(e.name),
            )
            .map((e) => e.name),
        ].map(async (key) => {
          try {
            const d = await detail(key);
            return { ...d.manifest, instructions: d.instructionsMarkdown };
          } catch (err) {
            if (builtinIds.includes(key)) throw err;
            return null;
          }
        }),
      );
      return { profiles: list.filter(Boolean) };
    }
    if (method === "profile.setToolEnabled") {
      const key = id(p.profileId),
        name = id(p.name);
      const info = await detail(key);
      const tool: Dict | undefined = info.manifest.mcpServers.find(
        (m: Dict) => m.name === name,
      );
      if (!tool || typeof p.enabled !== "boolean")
        throw fail("场景没有声明此工具。", "ERR_PROFILE_INVALID");
      const candidate =
        p.customPath === undefined ? tool.customPath : p.customPath;
      if (
        candidate != null &&
        (typeof candidate !== "string" ||
          !isAbsolute(candidate) ||
          !(await executable(candidate)))
      )
        throw fail("请指定执行机上已有的可执行文件。", "ERR_MCP_UNAVAILABLE");
      if (tool.transport === "http" && candidate)
        throw fail("HTTP 工具使用 URL。", "ERR_PROFILE_INVALID");
      if (p.enabled && !candidate && !tool.available)
        throw fail(
          "执行机未找到此 MCP 工具，可指定已有命令的绝对路径。",
          "ERR_MCP_UNAVAILABLE",
        );
      const dir = join(dataDir, "profile-tool-settings", key);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, randomUUID() + ".tmp");
      await writeFile(
        tmp,
        JSON.stringify({ enabled: p.enabled, customPath: candidate ?? null }),
        { mode: 0o600, flag: "wx" },
      );
      await rename(tmp, join(dir, name + ".json"));
      return detail(key);
    }
    if (method === "profile.saveCustom") {
      const key = id(p.id || p.manifest?.id);
      if (builtinIds.includes(key))
        throw fail("内置场景不能覆盖。", "ERR_PROFILE_BUILTIN");
      if (
        typeof p.instructionsMarkdown !== "string" ||
        p.instructionsMarkdown.length > 131072
      )
        throw fail("请输入有效的纯文本场景。", "ERR_PROFILE_INVALID");
      const declared = { ...p.manifest, id: key };
      manifest(declared, key);
      // Preserve omission for inherited fields when writing a child profile.
      const spec = Object.fromEntries(
        [
          "id",
          "name",
          "version",
          "extends",
          "instructionsFile",
          "description",
          "icon",
          "starters",
          "environment",
          "workspaceDefaults",
          "skillsDir",
          "mcpServers",
        ]
          .filter((k) => Object.hasOwn(declared, k))
          .map((k) => [k, declared[k]]),
      );
      const parents: string[] = spec.extends ?? [];
      for (const parent of parents) await loadDefinition(parent, [key]);
      const dir = join(custom, key);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if ((await realpath(dir)) !== join(await realpath(custom), key))
        throw fail("场景目录无效。", "ERR_PROFILE_INVALID");
      const current = await checkedText(dir, "profile.yaml", 131072, true);
      const existingSkills = current ? (parse(current)?.skills ?? []) : [];
      const skills = checkedSkills(
        p.skills ?? p.manifest?.skills ?? existingSkills,
      );
      const body = stringify({
        ...spec,
        instructionsMarkdown: p.instructionsMarkdown,
        skills,
      });
      if (Buffer.byteLength(body) > 131072)
        throw fail("场景文件超出大小限制。", "ERR_PROFILE_INVALID");
      const tmp = join(dir, randomUUID() + ".tmp");
      await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
      await rename(tmp, join(dir, "profile.yaml"));
      return { profile: (await detail(key)).manifest };
    }
    throw fail("未知场景方法。", "ERR_METHOD_NOT_FOUND");
  }
  return { call, detail };
}
export async function environments(cwd?: string) {
  const found: Dict[] = [];
  const conda = await findBinary("conda");
  if (conda) {
    try {
      const { stdout } = await exec(conda.path, ["env", "list", "--json"], {
        timeout: 7500,
        maxBuffer: 2e6,
      });
      for (const prefix of JSON.parse(stdout).envs ?? [])
        if (isAbsolute(prefix))
          found.push({
            prefix,
            key: "conda:" + prefix,
            label: "Conda · " + prefix,
          });
    } catch {}
  }
  if (cwd && isAbsolute(cwd)) {
    const prefix = join(cwd, ".venv");
    if (
      await executable(
        join(
          prefix,
          process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
        ),
      )
    )
      found.push({ prefix, key: "venv:" + prefix, label: ".venv · " + prefix });
  }
  const result: Dict[] = [];
  for (const env of found) {
    const candidates =
      process.platform === "win32"
        ? [
            ["python.exe", "Scripts/python.exe"],
            [
              "Scripts/Rscript.exe",
              "lib/R/bin/Rscript.exe",
              "Library/bin/Rscript.exe",
            ],
          ]
        : [["bin/python"], ["bin/Rscript"]];
    const [py, r] = await Promise.all(
      candidates.map(async (names) => {
        for (const name of names) {
          const p = join(env.prefix, name);
          if (await executable(p)) return p;
        }
        return undefined;
      }),
    );
    const hasPython = !!py,
      hasR = !!r;
    if (hasPython || hasR)
      result.push({
        ...env,
        hasPython,
        hasR,
        pythonExecutable: hasPython ? py : undefined,
        rExecutable: hasR ? r : undefined,
      });
  }
  for (const [type, bin] of [
    ["python", "python3"],
    ["r", "Rscript"],
  ]) {
    const b =
      (await findBinary(bin)) ||
      (process.platform === "win32" && type === "python"
        ? await findBinary("python")
        : null);
    if (b)
      result.push({
        key: type + ":" + b.path,
        label: bin + " · " + b.path,
        hasPython: type === "python",
        hasR: type === "r",
        ...(type === "python"
          ? { pythonExecutable: b.path }
          : { rExecutable: b.path }),
      });
  }
  return result;
}
export async function inspectEnv(p: Dict): Promise<Dict> {
  const env = (await environments(p.cwd)).find((e) => e.key === p.envKey);
  if (!env)
    throw fail("执行机上找不到选定环境，请重新选择。", "ERR_ENV_UNAVAILABLE");
  const missingPackages: string[] = [];
  const input = p.requiredPackages ?? [];
  const packages = Array.isArray(input)
    ? p.language === "r" || !env.hasPython
      ? { r: input, python: [] }
      : { python: input, r: [] }
    : input;
  for (const language of ["python", "r"]) {
    const list = packages?.[language] ?? [];
    if (
      !Array.isArray(list) ||
      list.length > 100 ||
      !list.every(
        (v: unknown) =>
          typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(v),
      )
    )
      throw fail("包名无效。", "ERR_ENV_INVALID");
    if (list.length && !(language === "python" ? env.hasPython : env.hasR))
      missingPackages.push(...list);
  }
  try {
    const info: Dict = {};
    const activeEnv = await applyExecutionEnv(process.env, env, p);
    const inspect = async (
      binary: string,
      args: string[],
      options: { timeout: number; env: NodeJS.ProcessEnv },
    ) => {
      const launch = await guardCommand(
        p.cwd,
        p.protectedPaths || [],
        binary,
        args,
        {
          parallelIsolation: p.parallelIsolation === true,
          readOnly: p.permissionMode === "read_only",
          env: options.env,
          executionEnv: {
            prefix: env.prefix,
            pythonPath: env.pythonExecutable,
            rPath: env.rExecutable,
          },
        },
      );
      return exec(launch.command, launch.args, {
        ...options,
        env: { ...options.env, ...launch.env },
      });
    };
    if (env.pythonExecutable) {
      const { stdout } = await inspect(
        env.pythonExecutable,
        [
          "-I",
          "-c",
          "import sys,json,importlib.util\ndef available(name):\n try: return importlib.util.find_spec(name) is not None\n except (ImportError, ValueError): return False\nprint(json.dumps([sys.prefix,sys.version.split()[0],[n for n in sys.argv[1:] if not available(n)]]))",
          ...(packages.python ?? []),
        ],
        { timeout: 6000, env: activeEnv },
      );
      const [prefix, version, missing] = JSON.parse(stdout);
      if (
        env.prefix &&
        (await realpath(env.prefix)) !== (await realpath(prefix))
      )
        throw Error();
      info.pythonVersion = version;
      info.pythonPrefix = prefix;
      missingPackages.push(...missing);
    }
    if (env.rExecutable) {
      const { stdout } = await inspect(
        env.rExecutable,
        [
          "--vanilla",
          "-e",
          'cat(R.home(),"\\n",as.character(getRversion()),"\\n",sep="");cat(commandArgs(TRUE)[!vapply(commandArgs(TRUE),requireNamespace,quietly=TRUE,FUN.VALUE=logical(1))],sep="\\n")',
          ...(packages.r ?? []),
        ],
        { timeout: 20000, env: activeEnv },
      );
      const [home, version, ...missing] = stdout.trim().split(/\r?\n/);
      if (
        env.prefix &&
        !((await realpath(home!)) + sep).startsWith(
          (await realpath(env.prefix)) + sep,
        )
      )
        throw Error();
      info.rVersion = version;
      info.rHome = home;
      missingPackages.push(...missing.filter(Boolean));
    }
    const binDirs = [env.pythonExecutable, env.rExecutable]
      .filter(Boolean)
      .map((x: string) => dirname(x));
    return {
      ...env,
      ...info,
      prefix: env.prefix ?? dirname(binDirs[0]!),
      binDirs: [...new Set(binDirs)],
      valid: !missingPackages.length,
      missingPackages,
    };
  } catch {
    throw fail("所选解释器实际运行失败或来源不符。", "ERR_ENV_UNAVAILABLE");
  }
}
