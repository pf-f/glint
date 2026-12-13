import { applyExecutionEnv } from "./profiles/activation.ts";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { existsSync, realpathSync, statSync } from "node:fs";
const loadNative = createRequire(
  path.join(process.env.GLINT_RUNTIME_DIR || process.cwd(), "glint-entry.cjs"),
);
type Term = {
  write: (s: string) => void;
  resize: (c: number, r: number) => void;
  kill: () => void;
  buffer: string;
  envKey?: string;
  taskId?: string;
  cwd: string;
};
const pythonPty = String.raw`import os,sys,pty,fcntl,termios,struct,select,signal,json,base64
pid,fd=pty.fork()
if pid==0:
 os.execv(sys.argv[1],[sys.argv[1],*sys.argv[4:]])
def end(*a):
 try: os.killpg(pid,signal.SIGHUP)
 except OSError: pass
 sys.exit(0)
signal.signal(signal.SIGTERM,end)
def size(c,r):fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",r,c,0,0))
size(int(sys.argv[2]),int(sys.argv[3]))
pending=b""
while True:
 ready,_,_=select.select([fd,0],[],[])
 if fd in ready:
  try: data=os.read(fd,8192)
  except OSError: break
  if not data:break
  print(base64.b64encode(data).decode(),flush=True)
 if 0 in ready:
  block=os.read(0,65536)
  if not block:end()
  pending+=block
  while b"\n" in pending:
   line,pending=pending.split(b"\n",1)
   m=json.loads(line)
   if "input" in m:os.write(fd,m["input"].encode())
   else:size(m["c"],m["r"])
_,status=os.waitpid(pid,0)
sys.exit(os.waitstatus_to_exitcode(status))`;
export function createTerminals(
  getTask: (id: string) => Promise<any>,
  inspect: (p: any) => Promise<any>,
  notify: (m: string, p: any) => void,
  checkFolder?: (cwd: string) => void,
) {
  const terms = new Map<string, Term>();
  const requests = new Map<string,number>();
  const opening = new Map<string, Promise<{terminalId: string; envKey: any; buffer: string}>>();
  let closed = false;
  async function openTerminal(p: any, cols: number, rows: number, open:any) {
    const cwd = open.task.cwd,
      envKey = open.segments.at(-1)?.envKey;
    if (open.task.archived || open.task.workspaceArchived) throw Error("ERR_TASK_ARCHIVED");
    const existing = [...terms].find(
      ([, t]) => t.taskId === p.taskId && t.envKey === envKey && t.cwd === cwd,
    );
    if (existing)
      return { terminalId: existing[0], envKey, buffer: existing[1].buffer };
    let env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" };
    if (envKey) {
      const e = await inspect({ envKey, cwd });
      if (!e.valid) throw Error("ERR_ENV_NOT_FOUND");
      env = await applyExecutionEnv(env, e);
    }
    if (closed) throw Error("ERR_HOST_STOPPING");
    for (const key of Object.keys(env)) {
      if (/^GLINT_|^ELECTRON_RUN_AS_NODE$/i.test(key)) delete env[key];
    }
    const terminalId = randomUUID(),
      shell =
        process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe") :
        process.env.SHELL &&
        path.isAbsolute(process.env.SHELL) &&
        existsSync(process.env.SHELL)
          ? process.env.SHELL
          : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["-NoLogo", "-NoProfile"] : envKey
      ? {
          zsh: ["-f", "-i"],
          bash: ["--noprofile", "--norc", "-i"],
          fish: ["--no-config", "-i"],
        }[path.basename(shell)] || ["-i"]
      : ["-l"];
    const output = (data: string) => {
      const t = terms.get(terminalId);
      if (t) t.buffer = (t.buffer + data).slice(-64000);
      notify("terminal.data", { terminalId, data });
    };
    const ended = (exitCode: number) => {
      terms.delete(terminalId);
      notify("terminal.exit", { terminalId, exitCode });
    };
    let term: Term;
    try {
      const native = loadNative(
        process.platform === "linux" && process.env.GLINT_RUNTIME_DIR
          ? "./linux-pty"
          : "node-pty",
      );
      const proc = native.spawn(shell, shellArgs, {
        name: "xterm-256color",
        cwd,
        env,
        cols,
        rows,
      });
      proc.onData(output);
      proc.onExit((e: { exitCode: number }) => ended(e.exitCode));
      term = {
        taskId: p.taskId,
        envKey,
        cwd,
        buffer: "",
        write: (s) => proc.write(s),
        resize: (c, r) => proc.resize(c, r),
        kill: () => proc.kill(),
      };
    } catch (err) {
      if (process.platform === "win32" || !existsSync("/usr/bin/python3"))
        throw err;
      const proc = spawn(
        "/usr/bin/python3",
        [
          "-u",
          "-c",
          pythonPty,
          shell,
          String(cols),
          String(rows),
          ...shellArgs,
        ],
        { cwd, env, stdio: ["pipe", "pipe", "ignore"] },
      );
      const decoder = new TextDecoder();
      createInterface({ input: proc.stdout }).on("line", (line) =>
        output(decoder.decode(Buffer.from(line, "base64"), { stream: true })),
      );
      proc.on("exit", (c) => ended(c ?? 1));
      proc.on("error", () => ended(1));
      const send = (v: any) => proc.stdin.write(JSON.stringify(v) + "\n");
      proc.stdin.on("error", () => {});
      term = {
        taskId: p.taskId,
        envKey,
        cwd,
        buffer: "",
        write: (s) => {
          send({ input: s });
        },
        resize: (c, r) => {
          send({ c, r });
        },
        kill: () => {
          proc.kill();
        },
      };
    }
    terms.set(terminalId, term);
    return { terminalId, envKey, buffer: "" };
  }
  function call(method: "terminal.open", p: any): ReturnType<typeof openTerminal>;
  function call(method: string, p: any): Promise<Awaited<ReturnType<typeof openTerminal>> | { ok: boolean }>;
  async function call(method: string, p: any) {
    const cols = Math.min(600, Math.max(10, Number(p.cols) || 80)),
      rows = Math.min(300, Math.max(2, Number(p.rows) || 24));
    if (method === "terminal.open") {
      if (closed) throw Error("ERR_HOST_STOPPING");
      const taskId = p.taskId;
      if (taskId) requests.set(taskId, (requests.get(taskId) ?? 0) + 1);
      try {
        let state;
        if (taskId) {
          state = await getTask(taskId);
        } else {
          if (typeof p.cwd !== "string" || !path.isAbsolute(p.cwd)) throw Error("ERR_INVALID_CWD");
          const cwd = realpathSync(p.cwd);
          if (!statSync(cwd).isDirectory()) throw Error("ERR_INVALID_CWD");
          checkFolder?.(cwd);
          state = { task: { cwd }, segments: [{ envKey: p.envKey }] };
        }
        const key=JSON.stringify([p.taskId,state.task.cwd,state.segments.at(-1)?.envKey]);
        const active=opening.get(key);
        if(active) return await active;
        const pending=openTerminal(p,cols,rows,state).finally(()=>opening.delete(key));
        opening.set(key,pending);
        return await pending;
      } finally {
        if (taskId) {
          const remaining = (requests.get(taskId) ?? 1) - 1;
          if (remaining) requests.set(taskId, remaining);
          else requests.delete(taskId);
        }
      }
    }
    const t = terms.get(p.terminalId);
    if (!t) throw Error("ERR_TERMINAL_CLOSED");
    if (method === "terminal.write") {
      if (t.taskId) {
        const state = await getTask(t.taskId);
        if (state.task.cwd !== t.cwd || state.task.archived || state.task.workspaceArchived)
          throw Error("ERR_TERMINAL_WORKSPACE_CHANGED");
      } else {
        checkFolder?.(t.cwd);
      }
      if (terms.get(p.terminalId) !== t) throw Error("ERR_TERMINAL_CLOSED");
      t.write(String(p.data ?? p.input ?? "").slice(0, 65536));
    }
    else if (method === "terminal.resize") t.resize(cols, rows);
    else if (method === "terminal.close") t.kill();
    else throw Error("ERR_UNKNOWN_METHOD");
    return { ok: true };
  }
  return {
    call,
    hasTask: (id: string): boolean => requests.has(id) || [...terms.values()].some(term => term.taskId === id),
    count: () => terms.size + opening.size,
    close: () => {
      closed = true;
      for (const t of terms.values()) {
        try { t.kill(); } catch {}
      }
      terms.clear();
    },
  };
}
