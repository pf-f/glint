import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { exec, fail } from "./common.ts";
import { callDuringStartup, startupMs, stdioRpc } from "./rpc.ts";
import type { LinuxGuardContext } from "./linux-guard.ts";

const unsupported = (message: string) => fail(message, "ERR_LOCK_UNSUPPORTED");
const sub = (path: string) => "(subpath " + JSON.stringify(path) + ")";
const literal = (path: string) => "(literal " + JSON.stringify(path) + ")";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export interface AgyStorage {
  gemini: string;
  scratch: string;
  id: string;
  files: string[];
  brain: string;
}

async function safeEntry(path: string, directory: boolean, optional: boolean): Promise<void> {
  const found = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (!optional || error.code !== "ENOENT") throw error;
  });
  if (!found) return;
  if (await realpath(path) !== path || (directory ? !found.isDirectory() : !found.isFile() || found.nlink !== 1))
    throw unsupported("无法安全定位 Antigravity 当前会话的文件。");
  if (directory) {
    for (const entry of await readdir(path, {withFileTypes:true}))
      await safeEntry(join(path, entry.name), entry.isDirectory(), false);
  }
}

export async function prepareAgyStorage(binary: string, cwd: string, sessionId?: string, geminiDir = join(homedir(), ".gemini"), signal?: AbortSignal) {
  if (signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
  const gemini = await realpath(geminiDir);
  const appDir = join(gemini, "antigravity-cli");
  if (await realpath(appDir) !== appDir) throw unsupported("Antigravity 的会话目录不是独立目录。");
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "glint-agy-runtime-")));
  try {
    let id = sessionId;
    if (!id) {
      // The official server chooses the ID. Register the empty conversation before
      // launching a task so its guard can permit exactly one database and its sidecars.
      // This connection has no client tools, MCP servers or user/model prompt.
      const executable = await realpath(binary);
      const initialWrites = ["conversations", "brain", "annotations"].map(n => join(appDir, n));
      for (const path of initialWrites) {
        await mkdir(path, {recursive:true});
        if (await realpath(path) !== path) throw unsupported("Antigravity 的会话目录含链接。");
      }
      const profile = ["(version 1)", "(allow default)", "(deny file-write*)", "(deny file-link)",
        "(allow file-write* " + sub(scratch) + ")",
        ...initialWrites.map(p => "(allow file-write* (require-all " + sub(p) + " (process-path " + JSON.stringify(executable) + ")))"),
      ].join("\n");
      const env = {...process.env, TMPDIR:scratch} as NodeJS.ProcessEnv;
      for (const key of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI"]) delete env[key];
      const rpc = stdioRpc("/usr/bin/sandbox-exec", ["-p", profile, executable, "acp", "--stdio",
        "--disable-telemetry", "--include-default-customizations=false", "--process-per-session",
        "--gemini-dir", gemini, "--log-file", join(scratch, "metadata.log")],
        cwd, env, async () => { throw Error("Session metadata only"); }, () => {});
      const deadline = performance.now() + startupMs;
      const cancel = () => { void rpc.close().catch(() => {}); };
      signal?.addEventListener("abort", cancel, { once:true });
      try {
        if (signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
        const init = await callDuringStartup(rpc, deadline, "initialize",{protocolVersion:1,clientCapabilities:{},clientInfo:{name:"glint",version:"1"}});
        if (init.protocolVersion !== 1 || !/antigravity/i.test(init.agentInfo?.name || "") || !init.agentCapabilities?.loadSession)
          throw unsupported("当前 Antigravity 版本不支持受保护会话续接。");
        if (signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
        id = (await callDuringStartup(rpc, deadline, "session/new",{cwd,mcpServers:[]})).sessionId;
      } finally {
        signal?.removeEventListener("abort", cancel);
        await rpc.close();
      }
    }
    if (!id || !uuid.test(id)) throw unsupported("Antigravity 未返回可验证的会话 ID。");
    const db = join(appDir,"conversations",id + ".db");
    await safeEntry(db, false, false);
    const files = [db, ...["-wal","-shm","-journal"].map(suffix => db + suffix), join(appDir,"annotations",id + ".pbtxt")];
    for (const file of files.slice(1)) await safeEntry(file, false, true);
    const brain = join(appDir,"brain",id);
    await safeEntry(brain, true, true);
    return {gemini, scratch, id, brain, files};
  } catch (e) {
    await rm(scratch, {recursive:true,force:true});
    if (signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw unsupported("当前 Antigravity 版本未保存可单独保护的会话文件。");
    throw e;
  }
}

export async function openCodePersonalPaths(binary: string, cwd: string) {
  const { stdout } = await exec(binary, ["debug","paths"], {cwd, timeout:6000, maxBuffer:32768});
  const paths = new Map<string,string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(data|config|state|db)\s+([^\0]+?)\s*$/.exec(line);
    if (match && isAbsolute(match[2])) paths.set(match[1], match[2]);
  }
  if (paths.size !== 4) throw unsupported("OpenCode 未报告完整的个人数据目录，无法保护其他会话。");
  return [...paths.values(), ...["-wal","-shm","-journal"].map(s => paths.get("db")! + s)];
}

async function effectivePath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw e;
    return join(await effectivePath(dirname(path)), basename(path));
  }
}

export async function macAcpStorageRules(cwd: string, context: LinuxGuardContext) {
  if (context.provider !== "opencode" && context.provider !== "antigravity") return [];
  const personal = homedir(), state = context.agyStorage;
  const paths = context.provider === "antigravity"
    ? [state?.gemini || join(personal,".gemini"), join(personal,"Library/Application Support/Antigravity")]
    : [...(context.openCodePersonalPaths || []),
      join(process.env.XDG_DATA_HOME || join(personal,".local/share"),"opencode"),
      join(process.env.XDG_CONFIG_HOME || join(personal,".config"),"opencode"),
      join(process.env.XDG_STATE_HOME || join(personal,".local/state"),"opencode"),
      join(personal,".opencode"), process.env.OPENCODE_CONFIG, process.env.OPENCODE_CONFIG_DIR,
      context.dataDir && join(context.dataDir, "provider-state", "free-opencode")];
  const rules: string[] = [];
  const ancestors = new Set<string>();
  for (const input of new Set(paths.filter((path): path is string => !!path && isAbsolute(path)))) {
    const path = await effectivePath(input);
    if (path === dirname(path)) throw unsupported("个人配置覆盖整个卷，无法建立目录保护。");
    rules.push("(deny file-write* file-link " + sub(path) + ")");
    for (let p = dirname(path); p !== dirname(p); p = dirname(p)) ancestors.add(p);
  }
  for (const p of ancestors) rules.push("(deny file-write-unlink " + literal(p) + ")");
  if (state) {
    const overlap = relative(state.gemini, cwd);
    if (!overlap || (!overlap.startsWith(".." + sep) && overlap !== ".."))
      throw unsupported("不能在 Antigravity 的个人数据目录内运行受保护任务。");
    rules.push("(allow file-write* " + sub(state.scratch) + ")", "(allow file-write* " + sub(state.brain) + ")",
      ...state.files.map(path => "(allow file-write* " + literal(path) + ")"));
  }
  const own = context.env?.HOME;
  if (context.provider === "opencode" && context.dataDir && own &&
      dirname(own) === join(context.dataDir,"provider-state","free-opencode") && /^[a-f0-9]{32}$/.test(basename(own))) {
    if (await realpath(own) !== own) throw unsupported("无法验证本次 OpenCode 运行目录。");
    rules.push("(allow file-write* " + sub(own) + ")");
  }
  rules.push("(deny file-link)");
  return rules;
}
