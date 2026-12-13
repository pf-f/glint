import { windowsJob } from "./windows.ts";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { type Dict, fail } from "./common.ts";

// A cold ACP client may load the catalogue during any handshake step. All
// steps in one handshake share the same budget. Never use this for prompts.
export const startupMs = 90_000;
export async function callDuringStartup(
  rpc: Pick<ReturnType<typeof stdioRpc>, "call">, deadline: number, method: string, params: Dict,
) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining > 0) {
    try {
      return await rpc.call(method, params, remaining);
    } catch (e) {
      if ((e as Dict)?.code !== "ERR_PROVIDER_TIMEOUT") throw e;
    }
  }
  throw fail("助理启动超时，消息尚未发送。", "ERR_PROVIDER_STARTUP_TIMEOUT");
}

export function nativeError(value: string) {
  if (/rate.?limit|quota|429|usage limit|exhausted|capacity/i.test(value))
    return fail(
      "模型服务已达限额或暂时没有可用容量。",
      "ERR_PROVIDER_RATE_LIMIT",
      "rejected",
    );
  if (
    /auth.required|authenticat|sign.?in|log.?in|unauthorized|401/i.test(value)
  )
    return fail(
      "请先在执行机上登录对应的助理。",
      "ERR_PROVIDER_AUTH_REQUIRED",
      "rejected",
    );
  if (/permission|denied|sandbox/i.test(value))
    return fail("助理拒绝了本次权限请求。", "ERR_PROVIDER_DENIED", "rejected");
  if (/network|connect|timeout|timed out|fetch/i.test(value))
    return fail("无法连接模型服务。", "ERR_PROVIDER_NETWORK", "unknown");
  return fail("助理未接受请求。", "ERR_PROVIDER_REJECTED", "rejected");
}

// Only the fatal line carries evidence of a denied resource. Earlier warnings
// may identify other files. Never return a line, local path or account name.
export function windowsAccessFailure(stderr: string) {
  const line = /^Error:[^\r\n]*\(os error 5\)[ \t]*$/im.exec(stderr)?.[0];
  if (!line) return;
  if (/\binstallation_id\b/i.test(line)) return "installation";
  if (/\bthread-writer-locks\b/i.test(line)) return "writer";
  return "unspecified";
}

export function stdioRpc(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onMessage: (
    method: string,
    params: Dict,
    id?: string | number,
  ) => Promise<any>,
  onExit: (error: Error) => void,
  onRequestQueued?: (method: string) => void,
) {
  const owned =
    process.platform === "win32"
      ? windowsJob(binary, args, env)
      : { binary, args, env };
  const child = spawn(owned.binary, owned.args, {
    cwd,
    env: owned.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  const reader = createInterface({ input: child.stdout });
  let seq = 0,
    closed = false,
    stderr = "";
  const pending = new Map<
    number,
    { method: string; resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  const send = (value: Dict) => {
    if (closed || child.stdin.destroyed)
      throw fail("助理连接已中断。", "ERR_PROVIDER_DISCONNECTED", "unknown");
    child.stdin.write(JSON.stringify(value) + "\n");
  };
  const end = () => {
    if (closed) return;
    closed = true;
    const reason = stderr ? nativeError(stderr) : Error("助理进程已退出。");
    const err = fail(reason.message, "ERR_PROVIDER_DISCONNECTED", "unknown");
    // CLI startup warnings can also contain OS error 5. Preserve only a
    // fatal access-denied marker, never native diagnostics or personal paths.
    const denied = process.platform === "win32" && windowsAccessFailure(stderr);
    if (denied)
      Object.assign(err, { windowsAccessDenied: true, windowsAccessTarget: denied });
    for (const v of pending.values()) v.reject(err);
    pending.clear();
    onExit(err);
  };
  child.stdin.on("error", end);
  child.on("error", end);
  child.on("close", end);
  child.stderr.on("data", (v) => {
    stderr = (stderr + v.toString()).slice(-8192);
  });
  reader.on("line", (line) => {
    let m: Dict;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id !== undefined && !m.method) {
      const w = pending.get(m.id);
      if (!w) return;
      pending.delete(m.id);
      if (m.error) {
        const routingUnavailable =
          w.method === "account/read" &&
          m.error.code === -32603 &&
          /^workspace routing discovery failed\.?$/i.test(
            String(m.error.message).trim(),
          );
        const missingSession =
          ["thread/read", "thread/resume", "session/load"].includes(w.method) &&
          /(?:session|thread|rollout)[^\n]{0,100}(?:not found|not loaded:|does not exist|no longer exists|unknown)|(?:unknown|no|missing) (?:such )?(?:session|thread|rollout)|resource not found/i.test(
            String(m.error.message),
          );
        const writerBusy = w.method === "thread/resume" && m.error.code === -32600 &&
          /^thread \S+ already has an active writer\.?$/i.test(String(m.error.message).trim());
        const error = writerBusy
          ? fail("另一个 Codex 窗口或终端正在使用这条会话。请在那里结束回合并关闭这条会话，再回 Glint 重试。", "ERR_CODEX_WRITER_BUSY", "not_sent")
          : missingSession
          ? fail("找不到选定的助理会话。", "ERR_BRANCH_UNAVAILABLE", "not_sent")
          : routingUnavailable
            ? fail(
                "Codex 暂时无法发现账号工作区路由。",
                "ERR_CODEX_ACCOUNT_ROUTING",
              )
            : nativeError(String(m.error.message));
        w.reject(Object.assign(error, {
          rpcCode: m.error.code,
          rpcServerUnavailable:
            m.error.code === -32603 && m.error.data?.errorName === "ServerUnavailable",
        }));
      } else w.resolve(m.result);
    } else if (typeof m.method === "string") {
      void onMessage(m.method, m.params ?? {}, m.id)
        .then((result) => {
          if (m.id !== undefined && !closed)
            send({ id: m.id, jsonrpc: "2.0", result });
        })
        .catch(() => {
          if (m.id !== undefined && !closed) {
            try {
              send({
                id: m.id,
                jsonrpc: "2.0",
                error: {
                  code: -32601,
                  message: "Client operation unavailable",
                },
              });
            } catch {}
          }
        });
    }
  });
  function call(method: string, params: Dict, timeout = 25000) {
    if (closed)
      return Promise.reject(
        fail("助理连接已中断。", "ERR_PROVIDER_DISCONNECTED", "not_sent"),
      );
    const id = ++seq;
    return new Promise<any>((resolve, reject) => {
      const timer = timeout
        ? setTimeout(() => {
            pending.delete(id);
            reject(
              fail("等待助理回复超时。", "ERR_PROVIDER_TIMEOUT", "unknown"),
            );
          }, timeout)
        : undefined;
      pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        send({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e);
        return;
      }
      // This is the local CLI's stdin write, before its reply or any upstream acknowledgement.
      // A timing observer cannot reject an already submitted native request.
      try { onRequestQueued?.(method); } catch {}
    });
  }
  function killGroup(signal: NodeJS.Signals) {
    if (!child.pid) return false;
    try {
      if (process.platform === "win32") { child.kill(signal); return true; }
      else process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      // ESRCH on the entire POSIX process group means no descendants remain.
      // A closed leader by itself is insufficient to skip the grace period.
      return process.platform === "win32" || (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing)
      closing = (async () => {
        child.stdin.end();
        if (!closed)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 180);
            child.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        if (killGroup("SIGTERM")) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          killGroup("SIGKILL");
        }
        reader.close();
        end();
      })();
    return closing;
  }
  return {
    processId: child.pid,
    call,
    notify: (method: string, params?: Dict) =>
      send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
    close,
  };
}
