import { spawn, execFile } from "node:child_process";
import {
  readFile,
  writeFile,
  rename,
  rm,
  mkdtemp,
} from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { promisify } from "node:util";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { HostConnection } from "./transport";
const exec = promisify(execFile);
type Host = {
  id: string;
  label: string;
  sshTarget: string;
  port?: number;
  reconnect?: boolean;
  identityFile?: string;
  remoteRoot?: string;
  verifiedHostId?: string;
};
type Live = {
  connection?: HostConnection;
  tunnel?: ReturnType<typeof spawn>;
  forward?: string;
  timer?: NodeJS.Timeout;
  status: string;
  closed: boolean;
  stopping?: boolean;
  attempt: number;
};
const controlPaths = new Map<string, string>();
const controlKey = (h: Host) => h.sshTarget + "|" + (h.port || "");
const q = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function portArgs(h: Host, scp = false) {
  return h.port ? [scp ? "-P" : "-p", String(h.port)] : [];
}
function options(h: Host) {
  const opts = [
    ...(process.env.GLINT_SSH_CONFIG
      ? ["-F", process.env.GLINT_SSH_CONFIG]
      : []),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    ...(process.env.GLINT_SSH_CONTROL_PATH || controlPaths.has(controlKey(h))
      ? [
          "-o",
          "ControlPath=" +
            (process.env.GLINT_SSH_CONTROL_PATH ||
              controlPaths.get(controlKey(h))),
        ]
      : []),
  ];
  if (h.identityFile) opts.push("-i", h.identityFile);
  return opts;
}
const ssh = (h: Host, command: string, timeout = 15000) =>
  exec(
    "ssh",
    [...options(h), ...portArgs(h), h.sshTarget, "sh -c " + q(command)],
    { timeout, maxBuffer: 1024 * 1024 },
  );
function target(v: any) {
  const str = String(v || "").trim();
  if (
    !/^(?:[A-Za-z0-9_][\w.-]*@)?(?:[A-Za-z0-9][\w.-]*|\[[A-Fa-f0-9:]+\])$/.test(
      str,
    )
  )
    throw Error("ERR_SSH_TARGET");
  return str;
}
async function freePort() {
  const s = net.createServer();
  await new Promise<void>((res, rej) => {
    s.once("error", rej);
    s.listen(0, "127.0.0.1", res);
  });
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
function root(h: Host) {
  const rel = h.remoteRoot || ".glint";
  if (
    !/^[\w./-]+$/.test(rel) ||
    rel.startsWith("/") ||
    rel.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw Error("ERR_REMOTE_ROOT");
  return '"$HOME"/' + q(rel);
}
const findNode = (h: Host, minimumOnly = false) =>
  "for x in " +
  root(h) +
  '/runtime/node "$HOME/.glint/runtime/node" "$HOME/.local/bin/node" "$HOME"/.nvm/versions/node/*/bin/node "${CONDA_PREFIX:-/nonexistent}/bin/node" "$HOME"/miniconda3/bin/node "$HOME"/miniforge3/bin/node "$HOME"/anaconda3/bin/node /opt/conda/bin/node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$(command -v node 2>/dev/null)"; do if [ -x "$x" ] && "$x" -e ' +
  q(
    minimumOnly
      ? 'if (Number(process.versions.node.split(".")[0])<20) process.exit(1)'
      : 'const [major,minor]=process.versions.node.split(".").map(Number); if (major<22||major===22&&minor<13||typeof require("node:sqlite").DatabaseSync.prototype.function!=="function") process.exit(1)',
  ) +
  ' >/dev/null 2>&1; then echo "$x"; break; fi; done';
export function createRemote(
  dataDir: string,
  runtimeDir: string,
  publish: (hostId: string, method: string, params: any) => void,
) {
  const file = path.join(dataDir, "hosts.json"),
    lives = new Map<string, Live>(),
    locks = new Map<string, Promise<any>>();
  let writing = Promise.resolve();
  async function hosts(): Promise<Host[]> {
    return readFile(file, "utf8")
      .then(JSON.parse)
      .catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
  }
  function update(fn: (all: Host[]) => void) {
    const action = writing.then(async () => {
      const all = await hosts();
      fn(all);
      const tmp = file + "." + randomUUID();
      await writeFile(tmp, JSON.stringify(all), { mode: 0o600 });
      await rename(tmp, file);
    });
    writing = action.catch(() => {});
    return action;
  }
  function status(h: Host, l: Live, value: string) {
    l.status = value;
    publish(h.id, "host.connectionState", {
      hostId: h.id,
      state: value,
      retryInMs: 0,
    });
  }
  async function probe(h: Host) {
    try {
      if (!process.env.GLINT_SSH_CONTROL_PATH) {
        const key = controlKey(h);
        const shared = await exec(
          "ssh",
          [
            ...(process.env.GLINT_SSH_CONFIG
              ? ["-F", process.env.GLINT_SSH_CONFIG]
              : []),
            ...portArgs(h),
            "-S",
            "~/.ssh/glint-%C",
            "-O",
            "check",
            h.sshTarget,
          ],
          { timeout: 2000 },
        ).then(
          () => true,
          () => false,
        );
        if (shared) controlPaths.set(key, "~/.ssh/glint-%C");
        else controlPaths.delete(key);
      }
      const localBuild = JSON.parse(
        await readFile(path.join(runtimeDir, "manifest.json"), "utf8"),
      ).buildId;
      const { stdout } = await ssh(
        h,
        "set -e; uname -sm; N=$(" +
          findNode(h) + '); if [ -n "$N" ]; then printf "%s\\nGLINT_NODE20=1\\n" "$N"; elif [ -n "$(' +
          findNode(h, true) + ')" ]; then echo GLINT_NODE20=1; fi' +
          "; if test -s " +
          root(h) +
          '/server/current; then printf "GLINT_BUILD="; cat ' +
          root(h) +
          "/server/current; fi",
      );
      const lines = stdout.trim().split("\n"),
        nodePath = lines.find((v) => v.startsWith("/")) || "",
        remoteBuild = lines
          .find((v) => v.startsWith("GLINT_BUILD="))
          ?.slice(12);
      const updateRequired = !!remoteBuild && localBuild !== remoteBuild;
      return {
        reachable: true,
        remoteOs: lines[0],
        hasNode20Plus: lines.includes("GLINT_NODE20=1"),
        remoteInfo: lines
          .filter((v) => !v.startsWith("GLINT_"))
          .join("\n"),
        nodePath,
        localBuild,
        remoteBuild,
        daemonInstalled: !!remoteBuild,
        updateRequired,
        bootstrapCommandPreview:
          (remoteBuild === localBuild
            ? "Connect to"
            : updateRequired
              ? "Update"
              : "Install") +
          " Glint " +
          localBuild +
          " in ~/" +
          (h.remoteRoot || ".glint") +
          "/server. " +
          (nodePath
            ? "Use " + nodePath + ". "
            : "Upload a portable Node runtime. ") +
          "Listen on 127.0.0.1 via OpenSSH.",
      };
    } catch (e: any) {
      return { reachable: false, error: String(e.stderr || e.message).trim() };
    }
  }
  async function install(h: Host, nodePath: string) {
    const remote = root(h),
      stage = "upload-" + randomUUID();
    const build = await readFile(
      path.join(runtimeDir, "manifest.json"),
      "utf8",
    ).then(JSON.parse);
    await ssh(h, "umask 077; mkdir -p " + remote + "/server/" + stage);
    const rel = (h.remoteRoot || ".glint") + "/server/" + stage;
    let portable = "";
    const temp = await mkdtemp(path.join(os.tmpdir(), "glint-remote-"));
    try {
      if (!nodePath) {
        const arch = (await ssh(h, "uname -m")).stdout.trim();
        const name =
          arch === "x86_64"
            ? "node-linux-x64"
            : arch === "aarch64"
              ? "node-linux-arm64"
              : null;
        if (!name) throw Error("ERR_UNSUPPORTED_REMOTE_ARCH");
        const metadata = (await fetch(
          "https://registry.npmjs.org/" + name + "/24.14.1",
        ).then((r) => {
          if (!r.ok) throw Error("portable Node metadata unavailable");
          return r.json();
        })) as any;
        const response = await fetch(metadata.dist.tarball);
        if (!response.ok) throw Error("portable Node download failed");
        const tar = Buffer.from(await response.arrayBuffer());
        if (
          "sha512-" + createHash("sha512").update(tar).digest("base64") !==
          metadata.dist.integrity
        )
          throw Error("ERR_CHECKSUM");
        await writeFile(path.join(temp, "node.tgz"), tar);
        await exec(process.platform === "win32" ? "tar.exe" : "/usr/bin/tar", [
          "-xzf",
          path.join(temp, "node.tgz"),
          "-C",
          temp,
          "package/bin/node",
          "package/LICENSE",
        ]);
        portable = path.join(temp, "package/bin/node");
      }
      const files = [
        "daemon.cjs",
        "manifest.json",
        "profiles",
        ...(Object.keys(build.files).some((name) => name.startsWith("licenses/")) ? ["licenses"] : []),
        ...(build.files["windows-psec.cs"] ? ["windows-psec.cs"] : []),
        ...(build.files["assets/registry.json"] ? ["assets"] : []),
        ...(build.files["linux-pty/verify.cjs"] ? ["linux-pty"] : []),
      ].map((n) => path.join(runtimeDir, n));
      await exec(
        "scp",
        [
          ...options(h),
          ...portArgs(h, true),
          "-r",
          ...files,
          ...(portable ? [portable, path.join(temp, "package/LICENSE")] : []),
          h.sshTarget + ":" + rel + "/",
        ],
        { timeout: 150000, maxBuffer: 65536 },
      );
      const bin = portable ? "./node" : q(nodePath);
      const attest = q(
        'const fs=require("node:fs"),c=require("node:crypto");for(const [f,hash] of Object.entries(JSON.parse(fs.readFileSync("manifest.json")).files)){if(c.createHash("sha256").update(fs.readFileSync(f)).digest("hex")!==hash)throw Error("checksum mismatch: "+f)};require("node:sqlite")',
      );
      const tag = String(build.buildId);
      if (!/^[a-f0-9]{12,64}$/.test(tag)) throw Error("ERR_MANIFEST");
      await ssh(
        h,
        "set -eu; umask 077; D=" +
          remote +
          '; cd "$D/server/' +
          stage +
          '"; ' +
          bin +
          " -e " +
          attest +
          (build.files["linux-pty/verify.cjs"] ? "; " + bin + " linux-pty/verify.cjs" : "") +
          '; if [ ! -d "$D/server/' +
          tag +
          '" ]; then mv "$D/server/' +
          stage +
          '" "$D/server/' +
          tag +
          '"; fi; printf "%s\\n" ' +
          q(tag) +
          ' > "$D/server/current.' +
          stage +
          '"; mv "$D/server/current.' +
          stage +
          '" "$D/server/current"',
      );
    } finally {
      await rm(temp, { recursive: true, force: true });
      await ssh(h, "rm -rf " + remote + "/server/" + stage).catch(() => {});
    }
  }
  const backoff = [1000, 2000, 5000, 10000, 30000];
  async function teardown(h: Host, l: Live) {
    const c = l.connection;
    l.connection = undefined;
    c?.close();
    const t = l.tunnel,
      forward = l.forward;
    l.tunnel = undefined;
    l.forward = undefined;
    if (t) {
      t.stdin?.end();
      t.kill();
    }
    if (forward)
      await exec(
        "ssh",
        [
          ...options(h),
          ...portArgs(h),
          "-O",
          "cancel",
          "-L",
          forward,
          h.sshTarget,
        ],
        { timeout: 3000 },
      ).catch(() => {});
  }
  function schedule(h: Host, l: Live) {
    if (l.closed || l.stopping || l.timer || lives.get(h.id) !== l) return;
    const delay = backoff[Math.min(l.attempt++, backoff.length - 1)];
    l.status = "reconnecting";
    publish(h.id, "host.connectionState", {
      hostId: h.id,
      state: l.status,
      retryInMs: delay,
    });
    l.timer = setTimeout(() => {
      l.timer = undefined;
      void attempt(h, false).catch((e) => {
        if (
          /ERR_(HOST_IDENTITY_CHANGED|BOOTSTRAP_REQUIRED|UPDATE_REQUIRED)/.test(
            e.message,
          )
        )
          return;
        schedule(h, l);
      });
    }, delay);
    l.timer.unref();
  }
  async function attach(h: Host, l: Live, nodePath: string, startIfStopped = true) {
    // The daemon holds an exclusive SQLite transaction throughout its life,
    // including startup before daemon.lock is published. A crashed process
    // may leave the metadata on disk, but cannot retain this lock.
    const ownerProbe = [
      'const db=new (require("node:sqlite").DatabaseSync)(process.argv[1],{readOnly:true});',
      'try { db.prepare("PRAGMA schema_version").get(); console.log("stopped"); }',
      'catch(e) { if(e.errcode!==5 && e.errcode!==6) throw e; console.log("running"); }',
      'finally { db.close(); }',
    ].join(" ");
    const r = root(h),
      cmd =
        "set -eu; umask 077; D=" +
        r +
        '; tag=$(cat "$D/server/current"); case "$tag" in ""|*[!0-9a-f]*) exit 3;; esac; V="$D/server/$tag"; N="$V/node"; if [ ! -x "$N" ]; then N=' +
        q(nodePath) +
        '; fi; [ -x "$N" ]; if [ -f "$D/state/owner.sqlite" ]; then owner=$("$N" -e ' +
        q(ownerProbe) +
        ' "$D/state/owner.sqlite"); elif [ -f "$D/state/daemon.lock" ]; then owner=running; else owner=stopped; fi; ' +
        'if [ "$owner" = running ]; then echo running; exit 0; fi; ' +
        (startIfStopped
          ? 'mkdir -p "$D/logs"; GLINT_HOME="$D" GLINT_RUNTIME_DIR="$V" nohup "$N" "$V/daemon.cjs" --remote </dev/null >/dev/null 2>&1 &'
          : 'echo stopped');
    const launch = await ssh(h, cmd);
    if (!startIfStopped && launch.stdout.trim() === "stopped") return null;
    let last: unknown;
    for (let n = 0; n < 20 && !l.closed; n++) {
      try {
        const { stdout } = await ssh(
          h,
          "D=" +
            r +
            '; cat "$D/state/daemon.lock" && printf "\\n" && cat "$D/state/auth-token"',
        );
        const [meta, token] = stdout.trim().split("\n"),
          record = JSON.parse(meta);
        if (
          !Number.isInteger(record.port) ||
          record.port < 1 ||
          record.port > 65535 ||
          !/^[a-f0-9]{64}$/.test(token || "")
        )
          throw Error("ERR_DAEMON_METADATA");
        const local = await freePort(),
          forward = "127.0.0.1:" + local + ":127.0.0.1:" + record.port;
        if (l.closed) throw Error("ERR_HOST_DISCONNECTED");
        const t = spawn(
          "ssh",
          [
            ...options(h),
            ...portArgs(h),
            "-T",
            "-o",
            "ExitOnForwardFailure=yes",
            "-L",
            forward,
            h.sshTarget,
            "cat >/dev/null",
          ],
          { stdio: ["pipe", "ignore", "ignore"] },
        );
        l.tunnel = t;
        l.forward = forward;
        t.on("error", () => {});
        t.stdin.on("error", () => {});
        let c: HostConnection | undefined, hello: any;
        for (let i = 0; i < 18 && !l.closed; i++) {
          if (t.exitCode !== null || t.signalCode) break;
          const session = new HostConnection(
            local,
            record.port,
            (m, p) => publish(h.id, m, p),
            () => {
              if (l.connection === session) {
                void teardown(h, l).finally(() => schedule(h, l));
              }
            },
          );
          try {
            hello = await session.hello(token);
            c = session;
            break;
          } catch (e) {
            last = e;
            session.close();
            await sleep(120);
          }
        }
        if (!c) throw Error("ERR_SSH_TUNNEL_LOST");
        if (l.closed) {
          c.close();
          throw Error("ERR_HOST_DISCONNECTED");
        }
        if (
          (h.verifiedHostId && h.verifiedHostId !== hello.hostId) ||
          record.instanceId !== hello.instanceId
        ) {
          c.close();
          throw Error("ERR_HOST_IDENTITY_CHANGED");
        }
        l.connection = c;
        t.once("exit", () => {
          if (l.tunnel === t) {
            void teardown(h, l).finally(() => schedule(h, l));
          }
        });
        return hello;
      } catch (e: any) {
        last = e;
        await teardown(h, l);
        if (l.closed || e.message === "ERR_HOST_IDENTITY_CHANGED") throw e;
        await sleep(200);
      }
    }
    throw last || Error("ERR_DAEMON_NOT_READY");
  }
  async function connect(h: Host, consent: boolean) {
    const existing = lives.get(h.id);
    if (existing?.connection?.ws.readyState === 1 && !consent)
      return { hostId: h.id, status: "connected" };
    const l = existing || { status: "connecting", closed: false, attempt: 0 };
    lives.set(h.id, l);
    clearTimeout(l.timer);
    l.timer = undefined;
    status(h, l, "connecting");
    try {
      const check = await probe(h);
      if (!check.reachable) throw Error(check.error);
      if ((!check.daemonInstalled || check.updateRequired) && !consent) {
        status(h, l, "needs_bootstrap");
        throw Error(
          check.updateRequired
            ? "ERR_UPDATE_REQUIRED"
            : "ERR_BOOTSTRAP_REQUIRED",
        );
      }
      if (check.updateRequired) {
        if (!l.connection) await attach(h, l, check.nodePath || "", false);
        if (l.connection) {
          const ping = await l.connection.call("system.ping", {});
          if (ping.activeTasksCount || ping.openTerminalsCount) {
            status(h, l, "connected");
            throw Error("ERR_UPDATE_TASKS_RUNNING");
          }
          try {
            await stopConnected(h, l, false);
          } catch (e: any) {
            // A turn can begin between the ping and the server-side shutdown check.
            if (e.message === "ERR_TASKS_RUNNING") {
              status(h, l, "connected");
              throw Error("ERR_UPDATE_TASKS_RUNNING");
            }
            throw e;
          }
        }
      }
      if (!check.daemonInstalled || check.updateRequired)
        await install(h, check.nodePath || "");
      if (l.closed) throw Error("ERR_HOST_DISCONNECTED");
      const hello = l.connection
        ? await l.connection.call("system.ping", {})
        : await attach(h, l, check.nodePath || "");
      if (hello.buildId !== check.localBuild)
        throw Error("ERR_RUNNING_BUILD_MISMATCH");
      h.verifiedHostId = hello.hostId;
      await update((all) => {
        const found = all.find((i) => i.id === h.id);
        if (found) {
          found.verifiedHostId = hello.hostId;
          found.reconnect = true;
        }
      });
      if (l.closed) throw Error("ERR_HOST_DISCONNECTED");
      clearTimeout(l.timer);
      l.timer = undefined;
      l.attempt = 0;
      status(h, l, "connected");
      return {
        hostId: h.id,
        status: "connected",
        hostIdentity: hello.hostId,
        buildId: hello.buildId,
      };
    } catch (e: any) {
      if (e.message === "ERR_UPDATE_TASKS_RUNNING") throw e;
      await teardown(h, l);
      if (!l.closed && l.status !== "needs_bootstrap")
        status(h, l, "disconnected");
      throw e;
    }
  }
  async function waitStopped(h: Host) {
    for (let i = 0; i < 50; i++) {
      const r = await ssh(
        h,
        "test ! -f " + root(h) + "/state/daemon.lock && echo stopped || true",
      );
      if (r.stdout.trim() === "stopped") return;
      await sleep(150);
    }
    throw Error("ERR_DAEMON_STOP_TIMEOUT");
  }
  async function stopConnected(h: Host, l: Live, stopRunningTasks: boolean) {
    if (!l.connection) throw Error("ERR_HOST_DISCONNECTED");
    l.stopping = true;
    clearTimeout(l.timer);
    l.timer = undefined;
    try {
      await l.connection.call("system.shutdown", { stopRunningTasks });
      await teardown(h, l);
      await waitStopped(h);
    } finally {
      l.stopping = false;
    }
  }
  function attempt(h: Host, consent: boolean) {
    const pending = locks.get(h.id);
    if (pending) return pending;
    const op = connect(h, consent).finally(() => locks.delete(h.id));
    locks.set(h.id, op);
    return op;
  }
  async function disconnect(h: Host) {
    const l = lives.get(h.id);
    if (l) {
      l.closed = true;
      clearTimeout(l.timer);
      lives.delete(h.id);
      await teardown(h, l);
    }
  }

  async function call(method: string, p: any) {
    if (method === "host.list")
      return {
        hosts: [
          { id: "local", label: os.hostname(), status: "connected", latencyMs: 0 },
          ...(await hosts()).map((h) => ({
            ...h,
            status: lives.get(h.id)?.status || "disconnected",
            latencyMs: lives.get(h.id)?.connection?.latencyMs ?? null,
          })),
        ],
      };
    if (method === "host.save" || (method === "host.testSsh" && !p.hostId)) {
      const sshTarget = target(p.sshTarget),
        port = p.port ? Number(p.port) : undefined;
      if (
        port !== undefined &&
        (!Number.isInteger(port) || port < 1 || port > 65535)
      )
        throw Error("ERR_SSH_PORT");
      const identityFile = String(p.identityFile || "").replace(
        /^~\//,
        os.homedir() + "/",
      );
      if (identityFile && !path.isAbsolute(identityFile))
        throw Error("ERR_INVALID_IDENTITY_PATH");
      const h: Host = {
        id: randomUUID(),
        label: String(p.label || sshTarget),
        sshTarget,
        port,
        ...(identityFile ? { identityFile } : {}),
        ...(p.remoteRoot ? { remoteRoot: String(p.remoteRoot) } : {}),
      };
      root(h);
      if (method === "host.testSsh") return probe(h);
      let saved = h;
      await update((all) => {
        const found = all.find(
          (item) => item.sshTarget === sshTarget && item.port === port,
        );
        if (!found) {
          all.push(h);
          return;
        }
        if (p.remoteRoot && found.remoteRoot !== h.remoteRoot)
          throw Error("ERR_REMOTE_ROOT_CHANGED");
        found.label = h.label;
        if (p.identityFile !== undefined)
          found.identityFile = identityFile || undefined;
        saved = found;
      });
      return { host: saved };
    }
    const h = (await hosts()).find((i) => i.id === p.hostId);
    if (!h) throw Error("ERR_HOST_NOT_FOUND");
    if (method === "host.testSsh") return probe(h);
    if (method === "host.bootstrapAndConnect" || method === "host.connect")
      return attempt(h, p.confirmBootstrap === true);
    if (method === "host.disconnect" || method === "host.remove") {
      if (p.stopRemoteDaemon === true) {
        const live = lives.get(h.id);
        if (!live) throw Error("ERR_HOST_DISCONNECTED");
        await stopConnected(h, live, p.stopRunningTasks === true);
      }
      await disconnect(h);
      await update((a) => {
        const i = a.findIndex((x) => x.id === h.id);
        if (i < 0) return;
        if (method === "host.remove") a.splice(i, 1);
        else a[i].reconnect = false;
      });
      publish(h.id, "host.connectionState", {
        hostId: h.id,
        state: "disconnected",
      });
      return { ok: true };
    }
    throw Error("ERR_UNKNOWN_METHOD");
  }
  async function restore() {
    for (const h of await hosts())
      if (h.reconnect) {
        void attempt(h, false).catch((e) => {
          const l = lives.get(h.id);
          if (
            l &&
            !/ERR_(UPDATE_REQUIRED|HOST_IDENTITY_CHANGED|BOOTSTRAP_REQUIRED)/.test(
              e.message,
            )
          )
            schedule(h, l);
        });
      }
  }
  return {
    call,
    restore,
    forward: (id: string, m: string, p: any) => {
      if (
        m.startsWith("host.") ||
        m.startsWith("gateway.") ||
        m.startsWith("system.shutdown")
      )
        throw Error("ERR_REMOTE_SCOPE");
      const c = lives.get(id)?.connection;
      if (!c) throw Error("ERR_HOST_DISCONNECTED");
      return c.call(m, p);
    },
    close: async () => {
      await Promise.all((await hosts()).map(disconnect));
    },
  };
}
