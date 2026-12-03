import { access, realpath, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, relative, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { exec, fail } from "./common.ts";
import {
  containerEntry,
  linuxContainerWorker,
} from "./linux-container-worker.ts";

import type { ProtectedCodex } from "./codex-protected.ts";
import type { AgyStorage } from "./mac-acp-storage.ts";

export interface LinuxGuardContext {
  parallelIsolation?: boolean;
  parallelSourceRoot?: string;
  provider?: string;
  dataDir?: string;
  protectedCodex?: ProtectedCodex;
  agyStorage?: AgyStorage;
  openCodePersonalPaths?: string[];
  env?: NodeJS.ProcessEnv;
  executionEnv?: Record<string, any>;
}
const image =
  "alpine@sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659";
const docker = "/usr/bin/docker";
const systemPaths = [
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/etc/alternatives",
  "/etc/ssl/certs",
  "/usr/local/share/ca-certificates",
];
const unsupported = (msg: string) => fail(msg, "ERR_LOCK_UNSUPPORTED");
function below(parent: string, path: string) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
function overlaps(a: string, b: string) {
  return below(a, b) || below(b, a);
}
async function exists(p: string) {
  return stat(p)
    .then(() => true)
    .catch(() => false);
}
type Backend =
  | { type: "bwrap"; path: string }
  | { type: "oci"; endpoint: string };
let selected: Promise<Backend> | undefined;
async function backend(): Promise<Backend> {
  // Look up the OS sandbox helpers at their administrator-owned locations.
  try {
    await exec(
      "/usr/bin/bwrap",
      [
        "--die-with-parent",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--",
        "/bin/true",
      ],
      { timeout: 5000 },
    );
    return { type: "bwrap", path: "/usr/bin/bwrap" };
  } catch {}
  const uid = process.getuid?.();
  if (!uid) throw unsupported("OCI 目录保护要求普通 Linux 执行账号。");
  const emptyConfig = await mkdtemp(join(tmpdir(), "glint-oci-discovery-"));
  try {
    for (const socket of [
      `/run/user/${uid}/docker.sock`,
      "/var/run/docker.sock",
    ]) {
      try {
        if (!(await stat(socket)).isSocket()) continue;
        await access(socket, constants.W_OK);
        const endpoint = "unix://" + socket;
        await exec(
          docker,
          [
            "--host",
            endpoint,
            "--config",
            emptyConfig,
            "image",
            "inspect",
            "--format",
            "{{.Id}}",
            image,
          ],
          { env: { PATH: "/usr/bin:/bin" }, timeout: 5000 },
        );
        return { type: "oci", endpoint };
      } catch {}
    }
  } finally {
    await rm(emptyConfig, { recursive: true, force: true });
  }
  throw unsupported(
    "当前账号无法使用 Bubblewrap。OCI 备用后端需要可用的本机 Docker 及预置镜像 " +
      image +
      "。",
  );
}
function anchors(root: string, locks: string[]) {
  const parents = new Set<string>();
  for (const lock of locks)
    for (let p = dirname(lock); p !== root && below(root, p); p = dirname(p))
      parents.add(p);
  return [...parents]
    .filter((p) => !locks.some((l) => below(l, p)))
    .sort((a, b) => a.length - b.length);
}

export async function linuxGuard(
  cwd: string,
  locks: string[],
  command: string,
  args: string[],
  context: LinuxGuardContext = {},
) {
  const chosen = await (selected ??= backend().catch((e) => {
    selected = undefined;
    throw e;
  }));
  const parents = anchors(cwd, locks);
  const env = context.env ?? process.env;
  const home = homedir(),
    uid = process.getuid!(),
    gid = process.getgid!();
  const forbidden = [
    "/run",
    "/var/run",
    "/var/lib/docker",
    "/proc",
    "/sys",
    "/dev",
    "/etc",
    "/root",
    join(home, ".docker"),
    join(home, ".ssh"),
    ...(process.env.DOCKER_CONFIG ? [resolve(process.env.DOCKER_CONFIG)] : []),
  ];
  if (
    forbidden.some((p) => overlaps(cwd, p)) ||
    (context.dataDir && overlaps(cwd, resolve(context.dataDir)))
  )
    throw unsupported(
      "此目录会暴露系统控制端点或 Host 配置，请选择项目子目录。",
    );
  const mounts = new Map<string, { src: string; ro: boolean }>();
  async function bind(src: string, dest: string, ro: boolean) {
    const real = await realpath(src);
    if (!isAbsolute(dest) || /[,\r\n\0"]/.test(real + dest) || dest === "/")
      throw unsupported("OCI 后端无法安全映射此路径。");
    const info = await stat(real);
    if (!info.isDirectory() && !info.isFile())
      throw unsupported("不支持映射控制端点或特殊文件。");
    if (
      [
        join(home, ".docker"),
        join(home, ".ssh"),
        "/var/lib/docker",
        ...(process.env.DOCKER_CONFIG
          ? [resolve(process.env.DOCKER_CONFIG)]
          : []),
      ].some((p) => overlaps(p, real))
    )
      throw unsupported("此路径会转交执行机的控制配置。");
    mounts.set(dest, { src: real, ro });
  }
  for (const p of systemPaths) if (await exists(p)) await bind(p, p, true);
  const binary = await realpath(command);
  if (!systemPaths.some((p) => below(p, binary)) && !below(cwd, binary)) {
    const parent = dirname(binary);
    if (forbidden.some((p) => overlaps(p, parent)) || below(parent, home))
      throw unsupported("助理可执行文件目录不适合安全映射。");
    await bind(parent, parent, true);
  }
  if (context.executionEnv) {
    const e = context.executionEnv;
    for (const p of [
      e.prefix,
      e.launcherPrefix,
      e.condaBase,
      e.venvRoot,
      ...[
        e.pythonPath ?? e.pythonExecutable ?? e.python,
        e.rPath ?? e.rExecutable ?? e.r,
      ]
        .filter((p) => typeof p === "string" && isAbsolute(p))
        .map((p) => dirname(p)),
    ]) {
      if (typeof p !== "string" || !isAbsolute(p) || !(await exists(p)))
        continue;
      const real = await realpath(p);
      if (forbidden.some((f) => overlaps(real, f)) || below(real, home))
        throw unsupported("不支持把系统控制目录作为执行环境。");
      if (!systemPaths.some((s) => below(s, real)))
        await bind(real, real, true);
    }
  }
  // Isolate vendor sessions from Host data. Read native account state through
  // read-only mounts. Do not copy credentials or expose the real home directory.
  const fixedEnv: Record<string, string> = {
    HOME: "/home/glint",
    TMPDIR: "/tmp",
    USER: process.env.USER || "glint",
    LOGNAME: process.env.USER || "glint",
  };
  if (context.provider && context.dataDir) {
    const key = createHash("sha256").update(cwd).digest("hex").slice(0, 24);
    const state = join(context.dataDir, "oci-vendor", context.provider, key);
    await mkdir(state, { recursive: true, mode: 0o700 });
    await bind(state, "/home/glint", false);
    if (context.provider === "codex") {
      const scope = context.protectedCodex;
      if (!scope) throw unsupported("无法核对 Codex 的个人会话。");
      if (overlaps(cwd, scope.home) || overlaps(cwd, scope.sqliteHome))
        throw unsupported("任务目录与 Codex 个人配置重叠。");
      await bind(scope.home, scope.home, true);
      if (scope.rollout) await bind(scope.rollout, scope.rollout, false);
      await bind(scope.scratch, scope.scratch, false);
      fixedEnv.CODEX_HOME = scope.home;
      fixedEnv.CODEX_SQLITE_HOME = scope.scratch;
    } else if (context.provider === "antigravity") {
      for (const p of [
        ".config/antigravity/credential-user-scope",
        ".gemini/antigravity-cli/antigravity-oauth-token",
        ".gemini/antigravity-cli/installation_id",
        ".gemini/antigravity-cli/builtin",
      ]) {
        const src = join(home, p);
        if (await exists(src)) {
          // Docker creates missing bind targets as root. Create the private
          // account directory as the real user before mounting read-only files.
          await mkdir(dirname(join(state, p)), {
            recursive: true,
            mode: 0o700,
          });
          await bind(src, join("/home/glint", p), true);
        }
      }
    } else if (context.provider === "opencode") {
      const src = env.HOME;
      if (
        !src ||
        !below(
          resolve(context.dataDir, "provider-state", "free-opencode"),
          await realpath(src),
        )
      )
        throw unsupported("OpenCode 独立免费配置目录不可用。");
      await bind(src, src, false);
      fixedEnv.HOME = src;
    }
  }
  await bind(cwd, cwd, locks.includes(cwd));
  for (const p of parents) await bind(p, p, false);
  for (const p of locks) await bind(p, p, true);
  const mountArgs = [...mounts]
    .sort(([a], [b]) => a.length - b.length)
    .flatMap(([dest, m]) => [
      "--mount",
      "type=bind,source=" +
        m.src +
        ",target=" +
        dest +
        ",bind-propagation=rprivate" +
        (m.ro
          ? ",readonly,bind-recursive=readonly"
          : ",bind-recursive=disabled"),
    ]);
  // Retain the selected venv entry path. Python resolves pyvenv.cfg relative
  // to argv[0], even when the executable ultimately links to a system Python.
  const entry =
    isAbsolute(command) && [...mounts.keys()].some((p) => below(p, command))
      ? command
      : binary;
  const name = "glint-lock-" + randomUUID();
  // The client runs with an empty private config. Vendor-only values travel
  // in memory over stdin; credentials/control environment of the Host never do.
  const allowed =
    /^(?:PATH|SHELL|LANG|LC_\w+|TERM|COLORTERM|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|OPENCODE_\w+|CONDA_\w+|VIRTUAL_ENV|PYTHONPATH|R_LIBS(?:_USER)?|LD_LIBRARY_PATH)$/;
  const blocked =
    /(?:DOCKER|PODMAN|REGISTRY|CONTAINER|SSH_|GIT_|GLINT_|PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)/i;
  const keys = Object.keys(env).filter(
    (k) =>
      !blocked.test(k) &&
      (allowed.test(k) || (context.executionEnv && env[k] !== process.env[k])),
  );
  if (chosen.type === "bwrap") {
    const nativeArgs = [
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--cap-drop",
      "ALL",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--dir",
      "/home/glint",
    ];
    for (const p of ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) {
      if (await exists(p)) await bind(p, p, true);
    }
    for (const [dest, m] of [...mounts].sort(([a], [b]) => a.length - b.length))
      nativeArgs.push(m.ro ? "--ro-bind" : "--bind", m.src, dest);
    for (const key of Object.keys(env))
      if (!keys.includes(key)) nativeArgs.push("--unsetenv", key);
    for (const [key, value] of Object.entries(fixedEnv))
      nativeArgs.push("--setenv", key, value);
    return {
      command: chosen.path,
      args: [
        ...nativeArgs,
        "--remount-ro",
        "/",
        "--chdir",
        cwd,
        "--",
        entry,
        ...args,
      ],
    };
  }
  return {
    command: process.execPath,
    args: [
      "-e",
      linuxContainerWorker,
      JSON.stringify({
        docker,
        endpoint: chosen.endpoint,
        name,
        keys,
        fixedEnv,
        args: [
          "--rm",
          "-i",
          "--init",
          "--pull=never",
          "--no-healthcheck",
          "--read-only",
          "--user",
          uid + ":" + gid,
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges=true",
          "--pids-limit=256",
          "--stop-timeout=2",
          "--name",
          name,
          "--label",
          "io.glint.lock=" + name,
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,mode=1777",
          ...mountArgs,
          "--workdir",
          cwd,
          "--entrypoint",
          "/usr/bin/python3",
          image,
          "-I",
          "-B",
          "-c",
          containerEntry,
          entry,
          ...args,
        ],
      }),
    ],
  };
}
