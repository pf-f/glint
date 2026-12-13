import { spawn, execFile } from "node:child_process";
import {
  readFile,
  writeFile,
  rename,
  rm,
  mkdtemp,
  mkdir,
  lstat,
} from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { promisify } from "node:util";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { HostConnection } from "./transport";
import { openAskpass, runWithAskpass, serverKey, sshError, type SshCredential, type SshHostKey } from "./ssh-onboarding";
const exec = promisify(execFile);
type Host = {
  id: string;
  label: string;
  sshTarget: string;
  port?: number;
  reconnect?: boolean;
  identityFile?: string;
  glintIdentityFile?: string;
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
  temporaryAuth?: boolean;
  attempt: number;
};
const controlPaths = new Map<string, string>();
const controlKey = (h: Host) => h.sshTarget + "|" + (h.port || "");
const q = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const answerCredential = (auth: SshCredential) => (confirmation: boolean) =>
  confirmation ? undefined : auth.value;
function portArgs(h: Host, scp = false) {
  return h.port ? [scp ? "-P" : "-p", String(h.port)] : [];
}
function options(h: Host, auth?: SshCredential) {
  const shared = process.env.GLINT_SSH_CONTROL_PATH || controlPaths.get(controlKey(h));
  const opts = [
    ...(process.env.GLINT_SSH_CONFIG
      ? ["-F", process.env.GLINT_SSH_CONFIG]
      : []),
    "-o",
    auth ? "BatchMode=no" : "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    ...(auth ? [
      "-o", "ControlPath=none",
      "-o", "PermitLocalCommand=no",
      "-o", "NumberOfPasswordPrompts=1",
      "-o", "PreferredAuthentications=" + (auth.kind === "password" ? "password,keyboard-interactive" : "publickey"),
    ] : shared ? ["-o", "ControlPath=" + shared] : []),
  ];
  if (h.glintIdentityFile && !auth)
    opts.push("-o", "IdentitiesOnly=yes", "-i", h.glintIdentityFile);
  else if (h.identityFile) opts.push("-i", h.identityFile);
  return opts;
}
function ssh(h: Host, command: string, timeout = 15000, auth?: SshCredential, extra: string[] = []) {
  const args = [...extra, ...options(h, auth), ...portArgs(h), h.sshTarget, "sh -c " + q(command)];
  return auth
    ? runWithAskpass("ssh", args, timeout, answerCredential(auth))
    : exec("ssh", args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
}
async function requireDirectSsh(h: Host) {
  // Multiple clients can request credentials or write known_hosts in a jump
  // chain. The desktop interaction must be tied to one destination.
  const { stdout } = await exec("ssh", ["-G", ...options(h), ...portArgs(h), h.sshTarget], {
    timeout: 5000, windowsHide: true,
  });
  if (stdout.split(/\r?\n/).some((line) => /^proxy(?:jump|command)\s+(?!none\s*$)\S/i.test(line)))
    throw Error("ERR_SSH_INTERACTIVE_PROXY");
}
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
    locks = new Map<string, Promise<any>>(),
    onboarding = new Set<string>(),
    credentials = new Map<string, { auth: SshCredential; timer: NodeJS.Timeout }>();
  let writing = Promise.resolve();
  function takeCredential(id: string) {
    const entry = credentials.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    credentials.delete(id);
    return entry.auth;
  }
  function keepCredential(id: string, auth: SshCredential) {
    takeCredential(id)?.value.fill(0);
    const timer = setTimeout(() => takeCredential(id)?.value.fill(0), 120000);
    timer.unref();
    credentials.set(id, { auth, timer });
  }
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
  async function probe(h: Host, auth?: SshCredential) {
    try {
      if (!auth && process.platform !== "win32" && !process.env.GLINT_SSH_CONTROL_PATH) {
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
          { timeout: 2000, windowsHide: true },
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
        15000, auth, ["-v", "-o", "FingerprintHash=sha256"],
      );
      const lines = stdout.trim().split("\n"),
        nodePath = lines.find((v) => v.startsWith("/")) || "",
        remoteBuild = lines
          .find((v) => v.startsWith("GLINT_BUILD="))
          ?.slice(12);
      const updateRequired = !!remoteBuild && localBuild !== remoteBuild;
      return {
        reachable: true as const,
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
        remoteRoot: "~/" + (h.remoteRoot || ".glint") + "/server",
      };
    } catch (e: any) {
      let errorCode = sshError(e);
      if (errorCode === "ERR_SSH_UNKNOWN_HOST") {
        try {
          await requireDirectSsh(h);
        } catch (configError) {
          errorCode = sshError(configError);
        }
      }
      const hostKey = errorCode === "ERR_SSH_UNKNOWN_HOST" ? serverKey(String(e.stderr || "")) : undefined;
      return { reachable: false as const, error: errorCode, errorCode, ...(hostKey && { hostKey }) };
    }
  }
  async function verifySshKey(h: Host, key: SshHostKey) {
    try {
      await requireDirectSsh(h);
    } catch (error) {
      const code = sshError(error);
      return { reachable: false, error: code, errorCode: code };
    }
    const args = [
      "-v", "-o", "BatchMode=no", "-o", "StrictHostKeyChecking=ask",
      "-o", "ControlPath=none", "-o", "PreferredAuthentications=none",
      "-o", "PermitLocalCommand=no",
      "-o", "NumberOfPasswordPrompts=0", "-o", "FingerprintHash=sha256",
      ...options(h), ...portArgs(h), h.sshTarget, "true",
    ];
    let diagnostics = "";
    const matches = (actual?: SshHostKey) => actual?.algorithm === key.algorithm && actual?.fingerprint === key.fingerprint;
    try {
      ({ stderr: diagnostics } = await runWithAskpass("ssh", args, 15000, async (_confirmation, stderr) => {
        // OpenSSH prints the negotiated key before it invokes askpass.
        for (let i = 0; i < 20 && !serverKey(stderr()); i++) await sleep(10);
        // OpenSSH independently compares this answer to the negotiated fingerprint.
        if (matches(serverKey(stderr()))) return Buffer.from(key.fingerprint);
      }));
    } catch (e: any) {
      diagnostics = e.stderr || "";
      const code = sshError(e);
      if (!serverKey(diagnostics)) return { reachable: false, error: code, errorCode: code };
    }
    if (!matches(serverKey(diagnostics)))
      return { reachable: false, error: "ERR_SSH_HOST_KEY_CHANGED", errorCode: "ERR_SSH_HOST_KEY_CHANGED" };
    const checked = await probe(h);
    if (!checked.reachable && checked.errorCode === "ERR_SSH_UNKNOWN_HOST")
      return { reachable: false, error: "ERR_SSH_HOST_KEY_SAVE", errorCode: "ERR_SSH_HOST_KEY_SAVE" };
    return checked;
  }
  async function deployKey(h: Host, auth: SshCredential) {
    if (!/^[a-f0-9-]{36}$/.test(h.id)) throw Error("ERR_INVALID");
    const dir = path.join(dataDir, "ssh", h.id);
    const identity = path.join(dir, "id_ed25519");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const publicKey = await readFile(identity + ".pub", "utf8").catch(async (error) => {
      if (error.code !== "ENOENT") throw error;
      const privateExists = await lstat(identity).then((info) => {
        if (!info.isFile()) throw Error("ERR_SSH_KEY_DEPLOY");
        return true;
      }, (e) => {
        if (e.code === "ENOENT") return false;
        throw e;
      });
      if (privateExists) {
        const { stdout } = await exec("ssh-keygen", ["-y", "-P", "", "-f", identity],
          { windowsHide: true, timeout: 10000 });
        await writeFile(identity + ".pub", stdout.trim().split(/\s+/).slice(0, 2).join(" ") + " glint-" + h.id + "\n", { mode: 0o600, flag: "wx" });
      } else {
        await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "glint-" + h.id, "-f", identity],
          { windowsHide: true, timeout: 10000 });
      }
      return readFile(identity + ".pub", "utf8");
    });
    const key = publicKey.trim();
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+ glint-[a-f0-9-]{36}$/.test(key))
      throw Error("ERR_SSH_KEY_DEPLOY");
    const entry = 'restrict,port-forwarding,pty,permitopen="127.0.0.1:*" ' + key;
    await ssh(h, [
      'set -eu; umask 077; D="$HOME/.ssh"; A="$D/authorized_keys";',
      '[ ! -L "$D" ] && [ ! -L "$A" ] && { [ ! -e "$A" ] || [ -f "$A" ]; };',
      'mkdir -p "$D"; touch "$A"; chmod 700 "$D"; chmod 600 "$A";',
      'if ! grep -qxF ' + q(entry) + ' "$A"; then printf "\\n%s\\n" ' + q(entry) + ' >> "$A"; fi',
    ].join(" "), 15000, auth);
    const withKey = { ...h, glintIdentityFile: identity };
    const fingerprint = "SHA256:" + createHash("sha256").update(Buffer.from(key.split(" ")[1], "base64")).digest("base64").replace(/=+$/, "");
    const { stderr } = await ssh(withKey, "true", 15000, undefined, [
      "-v", "-o", "FingerprintHash=sha256",
      "-o", "ControlPath=none", "-o", "IdentityAgent=none",
      "-o", "PreferredAuthentications=publickey",
    ]).catch(() => { throw Error("ERR_SSH_KEY_DEPLOY_VERIFY"); });
    if (!stderr.split(/\r?\n/).some((line) =>
      line.startsWith("debug1: Server accepts key: ") && line.split(/\s+/).includes(fingerprint)))
      throw Error("ERR_SSH_KEY_DEPLOY_VERIFY");
    await update((all) => {
      const found = all.find((item) => item.id === h.id);
      if (!found) throw Error("ERR_HOST_NOT_FOUND");
      found.glintIdentityFile = identity;
    });
    return withKey;
  }
  async function install(h: Host, nodePath: string, auth?: SshCredential) {
    const remote = root(h),
      stage = "upload-" + randomUUID();
    const build = await readFile(
      path.join(runtimeDir, "manifest.json"),
      "utf8",
    ).then(JSON.parse);
    await ssh(h, "umask 077; mkdir -p " + remote + "/server/" + stage, 15000, auth);
    const rel = (h.remoteRoot || ".glint") + "/server/" + stage;
    let portable = "";
    const temp = await mkdtemp(path.join(os.tmpdir(), "glint-remote-"));
    try {
      if (!nodePath) {
        const arch = (await ssh(h, "uname -m", 15000, auth)).stdout.trim();
        const name =
          arch === "x86_64"
            ? "node-linux-x64"
            : arch === "aarch64"
              ? "node-linux-arm64"
              : null;
        if (!name) throw Error("ERR_UNSUPPORTED_REMOTE_ARCH");
        const metadata = (await fetch(
          "https://registry.npmjs.org/" + name + "/24.14.1",
          { signal: AbortSignal.timeout(30000) },
        ).then((r) => {
          if (!r.ok) throw Error("portable Node metadata unavailable");
          return r.json();
        })) as any;
        const response = await fetch(metadata.dist.tarball, { signal: AbortSignal.timeout(120000) });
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
      const scpArgs = [
          ...options(h, auth),
          ...portArgs(h, true),
          "-r",
          ...files,
          ...(portable ? [portable, path.join(temp, "package/LICENSE")] : []),
          h.sshTarget + ":" + rel + "/",
      ];
      if (auth) await runWithAskpass("scp", scpArgs, 150000, answerCredential(auth));
      else await exec("scp", scpArgs, { timeout: 150000, maxBuffer: 65536, windowsHide: true });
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
          (portable ? "chmod 700 ./node; " : "") +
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
        15000, auth,
      );
    } finally {
      await rm(temp, { recursive: true, force: true });
      await ssh(h, "rm -rf " + remote + "/server/" + stage, 15000, auth).catch(() => {});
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
    if (l.temporaryAuth) {
      status(h, l, "disconnected");
      return;
    }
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
          /ERR_(HOST_IDENTITY_CHANGED|BOOTSTRAP_REQUIRED|UPDATE_REQUIRED|SSH_(?:AUTH_REQUIRED|HOST_KEY_CHANGED|UNKNOWN_HOST))/.test(
            e.message,
          )
        )
          return;
        schedule(h, l);
      });
    }, delay);
    l.timer.unref();
  }
  async function attach(h: Host, l: Live, nodePath: string, startIfStopped = true, auth?: SshCredential) {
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
        '; tag=$(cat "$D/server/current"); case "$tag" in ""|*[!0-9a-f]*) exit 3;; esac; V="$D/server/$tag"; N="$V/node"; if [ -f "$N" ] && [ ! -x "$N" ]; then chmod 700 "$N"; fi; if [ ! -x "$N" ]; then N=' +
        q(nodePath) +
        '; fi; [ -x "$N" ]; if [ -f "$D/state/owner.sqlite" ]; then owner=$("$N" -e ' +
        q(ownerProbe) +
        ' "$D/state/owner.sqlite"); elif [ -f "$D/state/daemon.lock" ]; then owner=running; else owner=stopped; fi; ' +
        'if [ "$owner" = running ]; then echo running; exit 0; fi; ' +
        (startIfStopped
          ? 'mkdir -p "$D/logs"; GLINT_HOME="$D" GLINT_RUNTIME_DIR="$V" nohup "$N" "$V/daemon.cjs" --remote </dev/null >/dev/null 2>&1 &'
          : 'echo stopped');
    const launch = await ssh(h, cmd, 15000, auth);
    if (!startIfStopped && launch.stdout.trim() === "stopped") return null;
    let last: unknown;
    for (let n = 0; n < 20 && !l.closed; n++) {
      let askpass: Awaited<ReturnType<typeof openAskpass>> | undefined;
      try {
        const { stdout } = await ssh(
          h,
          "D=" +
            r +
            '; cat "$D/state/daemon.lock" && printf "\\n" && cat "$D/state/auth-token"',
          15000, auth,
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
        askpass = auth && await openAskpass(answerCredential(auth));
        const t = spawn(
          "ssh",
          [
            ...options(h, auth),
            ...portArgs(h),
            "-T",
            "-o",
            "ExitOnForwardFailure=yes",
            "-L",
            forward,
            h.sshTarget,
            "cat >/dev/null",
          ],
          { stdio: ["pipe", "ignore", "pipe"], windowsHide: true, env: askpass?.env },
        );
        l.tunnel = t;
        l.forward = forward;
        let tunnelErr = "";
        t.stderr?.on("data", (chunk: Buffer) => {
          if (tunnelErr.length < 4096) tunnelErr = (tunnelErr + chunk.toString()).slice(0, 4096);
        });
        t.on("error", () => {});
        t.stdin.on("error", () => {});
        let c: HostConnection | undefined, hello: any;
        const deadline = Date.now() + 14_000;
        while (Date.now() < deadline && !l.closed) {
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
            if (t.exitCode !== null || t.signalCode || l.closed) break;
            await sleep(140);
          }
        }
        if (!c) {
          if (tunnelErr) {
            const parsed = sshError({ stderr: tunnelErr }, "");
            if (["ERR_SSH_AUTH_REQUIRED", "ERR_SSH_HOST_KEY_CHANGED", "ERR_SSH_UNKNOWN_HOST"].includes(parsed))
              throw Error(parsed);
            if (/forwarding|administratively prohibited|cannot listen/i.test(tunnelErr))
              throw Error("ERR_SSH_FORWARD_DENIED");
          }
          throw Error("ERR_SSH_TUNNEL_LOST");
        }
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
        if (l.closed || ["ERR_HOST_IDENTITY_CHANGED", "ERR_SSH_AUTH_REQUIRED", "ERR_SSH_HOST_KEY_CHANGED", "ERR_SSH_UNKNOWN_HOST", "ERR_SSH_FORWARD_DENIED"].includes(sshError(e))) throw e;
        await sleep(200);
      } finally {
        await askpass?.close();
      }
    }
    throw last || Error("ERR_DAEMON_NOT_READY");
  }
  async function connect(h: Host, consent: boolean, auth?: SshCredential) {
    const existing = lives.get(h.id);
    if (existing?.connection?.ws.readyState === 1 && !consent)
      return { hostId: h.id, status: "connected" };
    const l = existing || { status: "connecting", closed: false, attempt: 0 };
    l.temporaryAuth = !!auth;
    lives.set(h.id, l);
    clearTimeout(l.timer);
    l.timer = undefined;
    status(h, l, "connecting");
    try {
      const check = await probe(h, auth);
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
        if (!l.connection) await attach(h, l, check.nodePath || "", false, auth);
        if (l.connection) {
          const ping = await l.connection.call("system.ping", {});
          if (ping.activeTasksCount || ping.openTerminalsCount) {
            status(h, l, "connected");
            throw Error("ERR_UPDATE_TASKS_RUNNING");
          }
          try {
            await stopConnected(h, l, false, auth);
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
        await install(h, check.nodePath || "", auth);
      if (l.closed) throw Error("ERR_HOST_DISCONNECTED");
      const hello = l.connection
        ? await l.connection.call("system.ping", {})
        : await attach(h, l, check.nodePath || "", true, auth);
      if (hello.buildId !== check.localBuild)
        throw Error("ERR_RUNNING_BUILD_MISMATCH");
      h.verifiedHostId = hello.hostId;
      await update((all) => {
        const found = all.find((i) => i.id === h.id);
        if (found) {
          found.verifiedHostId = hello.hostId;
          found.reconnect = !auth;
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
      const code = sshError(e, "ERR_SSH_DEPLOYMENT");
      if (code === "ERR_UPDATE_TASKS_RUNNING") throw Error(code);
      await teardown(h, l);
      if (!l.closed && l.status !== "needs_bootstrap")
        status(h, l, "disconnected");
      throw Error(code);
    }
  }
  async function waitStopped(h: Host, auth?: SshCredential) {
    for (let i = 0; i < 50; i++) {
      const r = await ssh(
        h,
        "test ! -f " + root(h) + "/state/daemon.lock && echo stopped || true",
        15000, auth,
      );
      if (r.stdout.trim() === "stopped") return;
      await sleep(150);
    }
    throw Error("ERR_DAEMON_STOP_TIMEOUT");
  }
  async function stopConnected(h: Host, l: Live, stopRunningTasks: boolean, auth?: SshCredential) {
    if (!l.connection) throw Error("ERR_HOST_DISCONNECTED");
    l.stopping = true;
    clearTimeout(l.timer);
    l.timer = undefined;
    try {
      const ws = l.connection.ws;
      const closed = new Promise<void>((resolve) => {
        if (ws.readyState >= 2) return resolve();
        const timer = setTimeout(resolve, 6000);
        timer.unref();
        ws.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      await l.connection.call("system.shutdown", { stopRunningTasks });
      if (l.temporaryAuth && !auth) {
        await closed;
        await teardown(h, l);
      } else {
        await teardown(h, l);
        await waitStopped(h, auth);
      }
    } finally {
      l.stopping = false;
    }
  }
  function attempt(h: Host, consent: boolean) {
    if (onboarding.has(h.id)) throw Error("ERR_SSH_BUSY");
    const pending = locks.get(h.id);
    if (pending) return pending;
    const auth = takeCredential(h.id);
    const op = connect(h, consent, auth).finally(() => {
      auth?.value.fill(0);
      locks.delete(h.id);
    });
    locks.set(h.id, op);
    return op;
  }
  async function disconnect(h: Host) {
    takeCredential(h.id)?.value.fill(0);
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
    if (method === "host.verifySshKey") {
      if (typeof p.algorithm !== "string" || !/^[\w@.-]{1,80}$/.test(p.algorithm) ||
          typeof p.fingerprint !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(p.fingerprint))
        throw Error("ERR_SSH_HOST_KEY_VERIFICATION");
      return verifySshKey(h, { algorithm: p.algorithm, fingerprint: p.fingerprint });
    }
    if (method === "host.authenticateSsh") {
      if (typeof p.credential !== "string" || !p.credential || /[\r\n\0]/.test(p.credential) ||
          Buffer.byteLength(p.credential) > 1023 || !["password", "passphrase"].includes(p.kind))
        throw Error("ERR_SSH_CREDENTIAL");
      const auth: SshCredential = { kind: p.kind, value: Buffer.from(p.credential) };
      // Discard the RPC's copy as soon as the short-lived buffer has been made.
      p.credential = "";
      let retained = false;
      if (locks.has(h.id) || onboarding.has(h.id)) {
        auth.value.fill(0);
        throw Error("ERR_SSH_BUSY");
      }
      onboarding.add(h.id);
      const flow = (async () => {
        takeCredential(h.id)?.value.fill(0);
        try {
          await requireDirectSsh(h);
        } catch (e) {
          const code = sshError(e);
          return { reachable: false, error: code, errorCode: code };
        }
        const check = await probe(h, auth);
        if (!check.reachable) return check;
        if (p.deployKey === true) {
          try {
            return { ...(await probe(await deployKey(h, auth))), keyDeployed: true };
          } catch (e) {
            const code = sshError(e, "ERR_SSH_KEY_DEPLOY");
            return { reachable: false, error: code, errorCode: code };
          }
        }
        keepCredential(h.id, auth);
        retained = true;
        return { ...check, temporaryAuth: true };
      })().finally(() => {
        if (!retained) auth.value.fill(0);
        onboarding.delete(h.id);
      });
      return flow;
    }
    if (method === "host.testSsh") return probe(h);
    if (method === "host.bootstrapAndConnect" || method === "host.connect")
      return attempt(h, p.confirmBootstrap === true);
    if (method === "host.disconnect" || method === "host.remove") {
      if (p.stopRemoteDaemon === true) {
        const live = lives.get(h.id);
        if (!live) throw Error("ERR_HOST_DISCONNECTED");
        try {
          await stopConnected(h, live, p.stopRunningTasks === true);
        } catch (err) {
          if (!live.connection) {
            await disconnect(h);
            publish(h.id, "host.connectionState", { hostId: h.id, state: "disconnected" });
          }
          throw err;
        }
      }
      await disconnect(h);
      await update((a) => {
        const i = a.findIndex((x) => x.id === h.id);
        if (i < 0) return;
        if (method === "host.remove") a.splice(i, 1);
        else a[i].reconnect = false;
      });
      if (method === "host.remove" && /^[a-f0-9-]{36}$/i.test(h.id))
        await rm(path.join(dataDir, "ssh", h.id), { recursive: true, force: true }).catch(() => {});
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
            !/ERR_(UPDATE_REQUIRED|HOST_IDENTITY_CHANGED|BOOTSTRAP_REQUIRED|SSH_(?:AUTH_REQUIRED|HOST_KEY_CHANGED|UNKNOWN_HOST))/.test(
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
      const saved = await hosts().catch(() => []);
      const seen = new Set(saved.map((h) => h.id));
      const allHosts: Host[] = [...saved];
      for (const id of lives.keys()) {
        if (!seen.has(id)) allHosts.push({ id, label: id, sshTarget: "" });
      }
      await Promise.allSettled(allHosts.map(disconnect));
    },
  };
}
