import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fail, type Dict } from "./common.ts";
import { stdioRpc } from "./rpc.ts";
import { codexHome } from "./state.ts";

export interface ProtectedCodex {
  home: string;
  sqliteHome: string;
  scratch: string;
  rollout?: string;
  threadId?: string;
  binary?: string;
  lockFiles?: string[];
  writerLock?: string;
}

// A CLI session must update its own official rollout. Never grant its tools
// write access to the account directory, the shared index, or other rollouts.
export async function prepareProtectedCodex(p: Dict, env: NodeJS.ProcessEnv, clientInfo: Dict, diagnostic: boolean) {
  const home = await realpath(codexHome({CODEX_HOME: env.CODEX_HOME}));
  const sqliteHome = await realpath(env.CODEX_SQLITE_HOME || home);
  const binary = await realpath(p.binaryPath);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "glint-codex-runtime-")));
  const state: ProtectedCodex = { home, sqliteHome, scratch, binary, lockFiles: [] };
  async function registerLock(path: string) {
    const info = await lstat(path).catch((e:NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (info?.isFile() && info.nlink === 1 && await realpath(path) === path)
      state.lockFiles!.push(path);
  }
  const api = stdioRpc(p.binaryPath, [
    "app-server", "--listen", "stdio://", "-c", 'model_provider="openai"',
    "-c", "mcp_servers={}", "-c", "features.hooks=false", "-c", "features.plugins=false",
  ], p.cwd, env, async () => { throw Error("Metadata lookup only"); }, () => {});
  let created: string | undefined;
  try {
    await api.call("initialize", { clientInfo, capabilities: { experimentalApi: true } });
    api.notify("initialized");
    await registerLock(join(home, "installation_id"));
    const config = await api.call("config/read", {});
    if (config.config?.sqlite_home) state.sqliteHome = await realpath(config.config.sqlite_home);
    if (diagnostic || p.capabilityProbe) return state;
    const account = await api.call("account/read", { refreshToken: false });
    if (account.account?.type !== "chatgpt")
      throw fail("请在此执行机以 ChatGPT 登录 Codex。", "ERR_PROVIDER_AUTH_REQUIRED");
    let thread: Dict;
    if (p.vendorSessionId) {
      ({ thread } = await api.call("thread/read", { threadId: p.vendorSessionId, includeTurns: false }));
      if (thread?.historyMode === "paginated")
        throw fail("此 Codex 会话的分页历史需要写入个人共享数据库。请选择新的受保护会话。", "ERR_LOCK_UNSUPPORTED");
      if (thread?.id !== p.vendorSessionId)
        throw fail("Codex 返回的会话与当前任务不一致。", "ERR_BRANCH_IDENTITY_CHANGED");
    } else {
      const opened = await api.call("thread/start", {
        cwd: p.cwd, model: p.modelId || undefined, modelProvider: "openai", approvalPolicy: "never", sandbox: "read-only",
        historyMode: "legacy",
      });
      thread = opened.thread;
      created = thread?.id;
      if (!created || !thread.path || thread.historyMode === "paginated")
        throw fail("Codex 未返回可用于目录保护的会话位置。", "ERR_LOCK_UNSUPPORTED");
      // The CLI materializes a new rollout lazily. Naming it is a metadata
      // operation; no message, model request, or additional thread is needed.
      await api.call("thread/name/set", { threadId: created, name: p.nativeGroup?.title || ("Glint · " + basename(p.cwd)) });
    }
    const path = typeof thread.path === "string" && await realpath(thread.path);
    const location = path && relative(home, path);
    const info = path ? await lstat(path) : undefined;
    if (!location || isAbsolute(location) || location.split(sep)[0] !== "sessions" ||
        !info?.isFile() || info.nlink !== 1 ||
        (thread.cwd && await realpath(thread.cwd) !== await realpath(p.cwd)))
      throw fail("无法核对共享会话的目录或记录位置。", "ERR_BRANCH_IDENTITY_CHANGED");
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(thread.id))
      throw fail("Codex 会话标识无法用于目录保护。", "ERR_LOCK_UNSUPPORTED");
    const lockDir = join(home, "thread-writer-locks");
    if (await realpath(lockDir) !== lockDir)
      throw fail("Codex 会话锁目录含有链接。", "ERR_LOCK_UNSUPPORTED");
    await registerLock(join(lockDir, ".coordination.lock"));
    const writerLock = join(lockDir, thread.id + ".lock");
    const writerInfo = await lstat(writerLock).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (writerInfo && (!writerInfo.isFile() || writerInfo.nlink !== 1))
      throw fail("Codex 会话锁文件含有链接。", "ERR_LOCK_UNSUPPORTED");
    state.writerLock = writerLock;
    return { ...state, threadId: thread.id as string, rollout: path as string };
  } catch (error) {
    if (created) await api.call("thread/archive", { threadId: created }).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
    throw error;
  } finally {
    await api.close();
  }
}

export function removeCodexScratch(state?: ProtectedCodex) {
  return state ? rm(state.scratch, { recursive: true, force: true }) : Promise.resolve();
}
