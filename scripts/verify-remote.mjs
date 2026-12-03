/** Packaged renderer -> desktop preload -> SSH Host. Disk checks use an independent system SSH channel. */
import { _electron } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, posix } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import assert from "node:assert/strict";
import {
  relayAcceptance,
  fixtureCommands,
  allowsFixtureApproval,
  awaitModelEligibility,
  chooseModel,
  classify,
  providers as allProviders,
  directions as allDirections,
  sha,
} from "./relay-acceptance.mjs";

const usage =
  "Usage: node scripts/verify-remote.mjs --self-test | --target [user@]ssh-host [--port N] [--binary /path/to/Glint] [--deploy] [--live] [--only codex|opencode] [--stage starter|relay|all] [--direction forward|reverse] [--timeout seconds] [--wait-login seconds] [--recovery-only] [--native-pair] [--workspace-checks] [--service-uuid dedicated-verifier-uuid] [--protected-task-check] [--live-protected-opencode] [--last-logout-observer SSH_ALIAS] [--out report.json]. --protected-task-check uses a fresh private Host to audit an unavailable directory lock and makes no model turn. Without --deploy only the saved host preflight runs. --deploy uses a fresh private service directory under ~/tmp/glint-qa. --live runs Codex and verified-free OpenCode. Run a personal Antigravity task directly in the Glint window. Use --wait-login with --live --deploy --stage relay and one explicit --direction. It pauses the existing chain before a receiving provider needs native sign-in.";
const arg = process.argv.slice(2);
if (arg.includes("--help")) {
  console.log(usage);
  process.exit(0);
}
const take = (name, fallback) =>
  arg.includes(name) ? arg[arg.indexOf(name) + 1] : fallback;
const root = dirname(dirname(fileURLToPath(import.meta.url))),
  target = take("--target", ""),
  port = take("--port", null);
const deploy = arg.includes("--deploy"),
  live = arg.includes("--live"),
  recoveryOnly = arg.includes("--recovery-only"),
  protectedTaskCheck=arg.includes("--protected-task-check"),
  liveProtectedOpenCode=arg.includes("--live-protected-opencode"),
  only = take("--only", recoveryOnly ? "codex" : ""),
  stage = take("--stage", recoveryOnly ? "starter" : "all"),
  direction = take("--direction", "");
if (live && only === "antigravity")
  throw Error("Run the Antigravity file task interactively in the Glint window using your own prompt.");
const nativePair = live || arg.includes("--native-pair");
const providers = nativePair ? ["codex", "opencode"] : allProviders;
const directions = nativePair ? {forward: ["codex", "opencode"], reverse: ["opencode", "codex"]} : allDirections;
const logoutObserver = take("--last-logout-observer", "");
const waitLogin = Number(take("--wait-login", "0"));
const serviceUuid = take("--service-uuid", "");
const seconds = Number(take("--timeout", "120")),
  appPath = resolve(
    take(
      "--binary",
      join(root, "release", JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
        "mac-arm64/Glint.app/Contents/MacOS/Glint"),
    ),
  );
const out = resolve(
  take(
    "--out",
    join(
      root,
      waitLogin && direction
        ? "docs/evidence/remote-" + direction + "-verification.json"
        : "docs/evidence/remote-app-verification.json",
    ),
  ),
);
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
function reserveRootCommand(name) {
  if (!/^glint-[a-zA-Z0-9-]+$/.test(name)) throw Error("ERR_FIXTURE_SCOPE");
  return (
    'set -eu; umask 077; cd -P "$HOME"; for d in tmp glint-qa; do [ ! -L "$d" ]; mkdir -p "$d"; cd -P "$d"; done; mkdir ' +
    quote(name) +
    "; cd -P " +
    quote(name) +
    "; pwd -P"
  );
}
const safeName = (name) => /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(name);
function ssh(command, input) {
  const options = [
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
    "ControlPath=" + (process.env.GLINT_SSH_CONTROL_PATH || "~/.ssh/glint-%C"),
    ...(port ? ["-p", port] : []),
    target,
    command,
  ];
  return new Promise((ok, no) => {
    const child = spawn("/usr/bin/ssh", options, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => child.kill(), 30000);
    let size = 0;
    const stdout = [],
      stderr = [];
    child.stdout.on("data", (v) => {
      size += v.length;
      if (size > 2 * 1024 * 1024) child.kill();
      else stdout.push(v);
    });
    child.stderr.on("data", (v) => {
      if (stderr.length < 20) stderr.push(v);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      no(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && size <= 2 * 1024 * 1024) ok(Buffer.concat(stdout));
      else
        no(
          Error(Buffer.concat(stderr).toString("utf8") || "ERR_SSH_FILE_CHECK"),
        );
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
async function stopLocal(data) {
  try {
    const meta = JSON.parse(
      await readFile(join(data, "state/daemon.lock"), "utf8"),
    );
    const token = (
      await readFile(join(data, "state/auth-token"), "utf8")
    ).trim();
    const ws = new WebSocket("ws://127.0.0.1:" + meta.port + "/rpc");
    await new Promise((ok, no) => {
      const timer = setTimeout(() => {
        ws.terminate();
        no(Error("shutdown timeout"));
      }, 4000);
      ws.once("error", (e) => {
        clearTimeout(timer);
        no(e);
      });
      ws.once("open", () =>
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "a",
            method: "system.hello",
            params: { token },
          }),
        ),
      );
      ws.on("message", (b) => {
        const r = JSON.parse(b.toString());
        if (r.id === "a" && !r.error)
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "b",
              method: "system.shutdown",
              params: { stopRunningTasks: false },
            }),
          );
        else {
          clearTimeout(timer);
          ws.close();
          if (r.error) no(Error("ERR_LOCAL_SHUTDOWN"));
          else ok();
        }
      });
    });
    return true;
  } catch {
    return false;
  }
}
if (arg.includes("--self-test")) {
  assert.ok(safeName("codex-starter"));
  assert.equal(safeName("../elsewhere"), false);
  assert.equal(
    chooseModel("opencode", [
      { id: "paid" },
      { id: "unknown", verifiedFree: false },
    ]),
    undefined,
  );
  assert.equal(
    chooseModel("opencode", [{ id: "free", verifiedFree: true }]).id,
    "free",
  );
  assert.equal(chooseModel("antigravity", [{ id: "claude" }]), undefined);
  assert.equal(quote("a'b"), "'a'\\''b'");
  assert.equal(
    classify(Error("Host key verification failed")),
    "SSH_TRUST_REQUIRED",
  );
  const fixture = "/home/fixture/remote proof",
    cmd = fixtureCommands(fixture).copy;
  const detail = {
    kind: "session/request_permission",
    detail: {
      toolCall: {
        toolCallId: "fixture",
        title: cmd,
        kind: "execute",
        status: "pending",
        locations: [],
        rawInput: { command: cmd },
      },
    },
  };
  assert.equal(allowsFixtureApproval(detail, fixture, cmd, "opencode"), true);
  const awk = fixtureCommands(fixture).count;
  const split = awk.indexOf(" ");
  const escaped = awk.slice(split).replace(/["\\$`]/g, (char) => "\\" + char);
  const native = {
    kind: "item/commandExecution/requestApproval",
    detail: {
      cwd: fixture,
      command: "/bin/bash -lc '" + awk.slice(0, split) + "'\"" + escaped + '"',
      proposedExecpolicyAmendment: ["/bin/bash", "-lc", awk],
      commandActions: [{ type: "unknown", command: awk }],
    },
  };
  assert.equal(allowsFixtureApproval(native, fixture, awk, "codex"), true);
  for (const altered of [
    { command: native.detail.command + " extra" },
    { command: native.detail.command.replace("\\$", "$") },
    { proposedExecpolicyAmendment: ["/bin/bash", "-lc", cmd] },
    { commandActions: [{ type: "unknown", command: cmd }] },
    { additionalPermissions: { network: true } },
  ]) {
    assert.equal(
      allowsFixtureApproval(
        { ...native, detail: { ...native.detail, ...altered } },
        fixture,
        awk,
        "codex",
      ),
      false,
    );
  }
  assert.equal(
    allowsFixtureApproval(detail, fixture, cmd, "antigravity"),
    false,
  );
  assert.equal(
    allowsFixtureApproval(detail, fixture, cmd + "; true", "opencode"),
    false,
  );
  assert.equal(
    allowsFixtureApproval(
      {
        ...detail,
        detail: {
          toolCall: {
            ...detail.detail.toolCall,
            rawInput: { command: cmd, network: true },
          },
        },
      },
      fixture,
      cmd,
      "opencode",
    ),
    false,
  );
  const off = await mkdtemp(join(tmpdir(), "glint-relay-self-"));
  try {
    const runRoot = "glint-" + randomUUID();
    const rootShell = () =>
      execFileSync("/bin/sh", ["-c", reserveRootCommand(runRoot)], {
        env: { ...process.env, HOME: off },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    const reserved = rootShell();
    assert.equal(posix.basename(reserved), runRoot);
    assert.throws(rootShell);
    const { checkOfflineRelay } = await import("./relay-self-test.mjs");
    await checkOfflineRelay(reserved);
  } finally {
    await rm(off, { recursive: true, force: true });
  }
  console.log(
    "PASS · fresh parent and collision handling, scoped Linux commands, three starters, forward and reverse four-segment chains, exact approval/event counts and negative cases. No SSH or model call.",
  );
  process.exit(0);
}
if (
  !/^(?:[a-zA-Z0-9_][\w.-]*@)?(?:[a-zA-Z0-9][\w.-]*|\[[a-fA-F0-9:]+\])$/.test(
    target,
  ) ||
  (serviceUuid && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(serviceUuid)) ||
  (port && (!/^\d+$/.test(port) || +port < 1 || +port > 65535)) ||
  (only && !providers.includes(only)) ||
  !["starter", "relay", "all"].includes(stage) ||
  (direction && !Object.keys(directions).includes(direction)) ||
  !Number.isFinite(seconds) ||
  seconds < 1 ||
  seconds > 900 ||
  !Number.isSafeInteger(waitLogin) ||
  waitLogin < 0 ||
  waitLogin > 86400 ||
  (waitLogin &&
    (!live || !deploy || stage !== "relay" || !direction || !!only)) ||
  (recoveryOnly &&
    (!live ||
      !deploy ||
      only !== "codex" ||
      stage !== "starter" ||
      !!direction ||
      !!waitLogin)) ||
  (protectedTaskCheck&&(!deploy||live)) ||
  (liveProtectedOpenCode && (!deploy || !live || stage!=="starter" || only!=="opencode" || recoveryOnly || logoutObserver || waitLogin)) ||
  (logoutObserver && (!deploy || !live || only !== "opencode" || stage !== "starter" || !process.env.GLINT_SSH_CONFIG || !/^[A-Za-z0-9_][\w.-]*$/.test(logoutObserver))) ||
  (live && !deploy) ||
  (only && stage === "relay") ||
  (direction && (only || stage === "starter"))
) {
  console.error(usage);
  process.exit(2);
}
const run = "glint-" + randomUUID(),
  rel = "tmp/glint-qa/" + run,
  serviceRoot = serviceUuid ? "tmp/glint-qa/glint-" + serviceUuid + "/service" : rel + "/service";
const scratch = await mkdtemp(join(tmpdir(), "glint-remote-desktop-")),
  state = join(scratch, "state");
const packagedManifest=await readFile(join(dirname(appPath),"../Resources/runtime/manifest.json"));
const packagedBuildId=JSON.parse(packagedManifest).buildId;
assert.match(packagedBuildId,/^[a-f0-9]{24}$/);
const result = {
  packagedBuildId,
  runtimeManifestSha256:sha(packagedManifest),
  startedAt: new Date().toISOString(),
  run,
  serviceRoot,
  waitLoginSeconds: waitLogin,
  recoveryOnly,
  nativePair,
  source: "packaged Glint desktop preload",
  binary: basename(appPath),
  live,
  stage,
  diagnostics: {},
  starters: {},
  chains: {},
  checks: {},
  approvalPolicy:
    "allow only the listed fixture command once, and its exact provider sandbox upgrade when required",
};
const flush = async () => {
  await mkdir(dirname(out), { recursive: true });
  const temp = out + "." + run + ".part";
  await writeFile(temp, JSON.stringify(result, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(temp, out);
};
let app,
  page,
  id,
  connected = false,
  base;
async function rpc(hostId, method, params = {}) {
  return page.evaluate(
    async ([h, m, p]) => window.glint.rpc(h, m, p),
    [hostId, method, params],
  );
}
async function createDirectory(name, files) {
  if (!base || !safeName(name) || Object.keys(files).some((k) => !safeName(k)))
    throw Error("ERR_FIXTURE_SCOPE");
  const cwd = posix.join(base, name);
  await ssh("set -eu; umask 077; mkdir -- " + quote(cwd));
  for (const [name, body] of Object.entries(files)) {
    await ssh(
      "set -eu; umask 077; cd -P -- " +
        quote(cwd) +
        "; set -C; cat > " +
        quote(name),
      body,
    );
  }
  return cwd;
}
async function readRemote(file, encoding) {
  const relPath = posix.relative(base, file);
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(relPath) ||
    relPath.split("/").some((k) => !safeName(k))
  )
    throw Error("ERR_FIXTURE_SCOPE");
  const f = quote(file),
    directory = quote(posix.dirname(file));
  const bytes = await ssh(
    "set -eu; f=" +
      f +
      "; cd -P " +
      directory +
      '; [ "$(pwd -P)" = ' +
      directory +
      ' ] && [ ! -L "$f" ] && [ -f "$f" ] && [ "$(wc -c < "$f")" -le 1048576 ] || exit 2; cat "$f"',
  );
  return encoding ? bytes.toString(encoding) : bytes;
}
async function runStep(fn) {
  try {
    return await fn();
  } catch (e) {
    return { passed: false, reason: classify(e) };
  }
}
try {
  const recovery = deploy
    ? await (
        await import("./remote-recovery.mjs")
      ).prepareTunnelRecovery({ scratch, state, target, serviceRoot })
    : null;
  const env = { ...process.env, ...recovery?.env, GLINT_HOME: state };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({
    executablePath: appPath,
    env,
    args: [],
    timeout: 45000,
  });
  page = await app.firstWindow();
  await page.waitForFunction(
    () =>
      window.glint?.rpc && document.getElementById("root")?.childElementCount,
  );
  const saved = await rpc("local", "host.save", {
    label: "Glint remote acceptance",
    sshTarget: target,
    ...(port ? { port: Number(port) } : {}),
    remoteRoot: serviceRoot,
  });
  id = saved.host.id;
  const pre = await rpc("local", "host.testSsh", { hostId: id });
  result.preflight = {
    reachable: !!pre.reachable,
    daemonInstalled: !!pre.daemonInstalled,
    updateRequired: !!pre.updateRequired,
  };
  if (!pre.reachable) throw Error(pre.error || "ERR_REMOTE_UNREACHABLE");
  if (deploy) {
    // Reserve a new test root. No existing directory is adopted or erased.
    const location = await ssh(reserveRootCommand(run));
    base = location.toString().trim();
    if (!base.startsWith("/") || posix.basename(base) !== run)
      throw Error("ERR_FIXTURE_SCOPE");
    const connection = await rpc("local", "host.bootstrapAndConnect", {
      hostId: id,
      confirmBootstrap: true,
    });
    connected = connection.status === "connected";
    if (!connected) throw Error("ERR_REMOTE_NOT_CONNECTED");
    const call = (m, p = {}) => rpc(id, m, p);
    const ping = await call("system.ping");
    result.remoteBuildId = ping.buildId;
    assert.equal(ping.buildId,packagedBuildId);
    result.checks.runningExpectedBuild = true;
    result.hostId = ping.hostId;
    result.instanceId = ping.instanceId;
    const listed = (await call("provider.list")).providers;
    result.installed = Object.fromEntries(
      listed.map((p) => [p.id, { installed: p.installed, version: p.version }]),
    );
    if(protectedTaskCheck){
      const {verifyProtectedTask}=await import("./verify-remote-protection.mjs");
      result.protectedTask=await verifyProtectedTask({base,state,id,call,ssh,createDirectory});
      await flush();
    }
    const marker = randomUUID(),
      localMarker = randomUUID(),
      folder = await createDirectory("file-location", {
        "host-marker.txt": marker,
        "same-name.txt": "remote-" + marker,
      });
    const listing = await call("fs.listDir", { dirPath: folder });
    assert.equal(listing.currentPath, folder);
    assert.ok(listing.entries.some((e) => e.name === "host-marker.txt"));
    assert.equal(
      await readRemote(posix.join(folder, "host-marker.txt"), "utf8"),
      marker,
    );
    const localMirror = join(scratch, "file-location");
    await mkdir(localMirror);
    await writeFile(join(localMirror, "local-only.txt"), localMarker);
    await writeFile(join(localMirror, "same-name.txt"), localMarker);
    const localListing = await rpc("local", "fs.listDir", {
      dirPath: localMirror,
    });
    assert.equal(posix.basename(folder), basename(localMirror));
    assert.ok(!listing.entries.some((e) => e.name === "local-only.txt"));
    assert.ok(
      localListing.entries.some((e) => e.name === "local-only.txt") &&
        !localListing.entries.some((e) => e.name === "host-marker.txt"),
    );
    const remoteSame = listing.entries.find(e => e.name === "same-name.txt");
    const localSame = localListing.entries.find(e => e.name === "same-name.txt");
    assert.equal(remoteSame.size, Buffer.byteLength("remote-" + marker));
    assert.equal(localSame.size, Buffer.byteLength(localMarker));
    assert.notEqual(remoteSame.size, localSame.size);
    assert.equal(await readRemote(remoteSame.path, "utf8"), "remote-" + marker);
    assert.equal(await readFile(localSame.path, "utf8"), localMarker);
    result.checks.selectedHostDirectory = true;
    result.checks.sameFilename = { localSha256: sha(localMarker), remoteSha256: sha("remote-" + marker) };
    if (arg.includes("--workspace-checks")) {
      const scanned = await call("env.scan", {cwd: folder});
      const selection = scanned.environments.find(e => e.key?.startsWith("conda:") && e.hasPython && e.hasR);
      assert.ok(selection, "Need a Linux Conda environment containing both Python and R");
      const info = await call("env.inspect", {cwd: folder, envKey: selection.key, requiredPackages:{python:["csv"],r:["stats"]}});
      assert.ok(info.valid && info.pythonVersion && info.rVersion);
      assert.equal(info.pythonPrefix, selection.prefix);
      assert.ok(info.rHome.startsWith(selection.prefix + "/"));
      const sums=await ssh("cd -P "+quote(folder)+" && "+[
        [info.pythonExecutable,"-I","-B","-c","import csv,sys; assert sys.prefix==sys.argv[1]; xs=csv.reader(['S02,3','S02,4']); print(sum(int(x[1]) for x in xs))",selection.prefix],
        [info.rExecutable,"--vanilla","-e","stopifnot(startsWith(normalizePath(R.home()),paste0(normalizePath(commandArgs(TRUE)[1]),'/'))); cat(sum(c(3L,4L)),'\\n',sep='')",selection.prefix]
      ].map(a=>a.map(quote).join(" ")).join(" && "));
      assert.deepEqual(sums.toString().trim().split(/\r?\n/),["7","7"]);
      result.checks.boundConda = {pythonVersion:info.pythonVersion,rVersion:info.rVersion,pythonPrefixMatches:true,rHomeMatches:true,pythonAndRIndependentSum:[7,7],checkedPackages:{python:["csv"],r:["stats"]}};
    }
    await rpc("local", "host.disconnect", { hostId: id });
    connected = false;
    const again = await rpc("local", "host.bootstrapAndConnect", {
      hostId: id,
      confirmBootstrap: false,
    });
    connected = again.status === "connected";
    const second = await call("system.ping");
    assert.equal(second.hostId, ping.hostId);
    assert.equal(second.instanceId, ping.instanceId);
    result.checks.explicitDisconnectAndReconnectSameHostInstance = true;
    result.checks.automaticTunnelRecovery = await recovery.verify({
      hostId: id,
      rpc,
    });
    if (live) {
      const names = ["cp", "wc", "awk", "cat"];
      const toolPaths = (
        await ssh(
          'set -eu; PATH=/usr/bin:/bin; export PATH; for preferred in /bin/cp /usr/bin/wc /usr/bin/awk /bin/cat; do if [ -x "$preferred" ]; then printf "%s\\n" "$preferred"; else command -v "${preferred##*/}"; fi; done',
        )
      )
        .toString()
        .trim()
        .split("\n");
      if (
        toolPaths.length !== names.length ||
        toolPaths.some(
          (p, i) => !["/bin/" + names[i], "/usr/bin/" + names[i]].includes(p),
        )
      )
        throw Error("VERIFY_FIXTURE_TOOL_UNAVAILABLE");
      const commands = Object.fromEntries(
        names.map((k, i) => [k, toolPaths[i]]),
      );
      result.fixtureCommands = commands;
      const diagnose = async (key, forceRefresh = false) => {
        const r = await runStep(async () => {
          const models = (
              await call("provider.listModels", {
                providerId: key,
                forceRefresh,
              })
            ).models,
            pick = liveProtectedOpenCode && key === "opencode"
              ? models.find((m) => m.id === "opencode/beam-free" && m.verifiedFree === true) || chooseModel(key, models)
              : chooseModel(key, models);
          if (!pick) throw Error("VERIFY_ELIGIBLE_MODEL_MISSING");
          return {
            passed: true,
            modelId: pick.id,
            route:
              key === "opencode"
                ? "verified-free"
                : key === "codex"
                  ? "native-chatgpt"
                  : "native-acp-gemini",
            version: result.installed[key]?.version,
          };
        });
        result.diagnostics[key] = r;
        await flush();
        return r;
      };
      for (const key of providers.filter((p) => !only || p === only))
        await diagnose(key);
      const eligible = (key) =>
        awaitModelEligibility({
          provider: key,
          initial: result.diagnostics[key],
          seconds: waitLogin,
          probe: () => diagnose(key, true),
          progress: async (state) => {
            result.loginWait = state;
            await flush();
          },
        });
      const verify = relayAcceptance({
        ensureProvider: eligible,
        onProgress: async (record) => {
          const name = Object.keys(directions).find(
            (k) => directions[k][1] === record.order[1],
          );
          result.chains[name] = record;
          await flush();
        },
        rpc: call,
        createDirectory,
        commands,
        readFile: readRemote,
        result,
        time: seconds * 1000,
        async onPendingApproval({ taskId, segmentId, approvalId }) {
          if (result.checks.pendingApprovalReconnected) return;
          const fault = await recovery.verify({ hostId: id, rpc });
          const active = await call("task.open", { taskId });
          assert.ok(
            active.pendingApprovals.some(
              (a) => a.id === approvalId && a.segmentId === segmentId,
            ),
          );
          result.checks.pendingApprovalReconnected = {
            fault,
            taskId,
            segmentId,
            approvalId,
          };
          await flush();
        },
        async onConfirmed({ taskId, segmentId, handoffId, digest }) {
          if (result.checks.postConfirmReconnected) return;
          const fault = await recovery.verify({ hostId: id, rpc });
          const active = await call("task.open", { taskId }),
            h = (await call("handoff.get", { handoffId })).handoff;
          assert.equal(h.digest, digest);
          assert.equal(h.toSegmentId, segmentId);
          assert.equal(
            active.segments.filter((s) => s.id === segmentId).length,
            1,
          );
          result.checks.postConfirmReconnected = {
            fault,
            taskId,
            segmentId,
            handoffId,
            digest,
          };
          await flush();
        },
      });
      if (logoutObserver) {
        assert.ok(
          result.diagnostics.opencode?.passed,
          "OpenCode free route unavailable",
        );
        const { verifyLastLogout } = await import("./verify-last-logout.mjs");
        result.lastLogout = { permissionMode: "workspace_auto" };
        const originalSettings = (await call("settings.get")).settings;
        try {
          // This Host belongs solely to the disposable VM test. Let OpenCode read
          // the supplied script and continue requiring approval for its shell tool.
          await call("settings.update", { values: { protectInstallDelete: false } });
          result.starters.opencode = await verifyLastLogout({
            call,
            observer: logoutObserver,
            run,
            createDirectory,
            readRemote,
            receipt: result.lastLogout,
            flush,
            timeoutMs: seconds * 1000,
            modelId: result.diagnostics.opencode.modelId,
            disconnect: async () => {
              await rpc("local", "host.disconnect", { hostId: id });
              connected = false;
            },
            reconnect: async () => {
              const response = await rpc("local", "host.bootstrapAndConnect", {
                hostId: id,
                confirmBootstrap: false,
              });
              connected = response.status === "connected";
              assert.ok(connected);
            },
          });
        } catch (error) {
          result.lastLogout.error = error.message;
          throw error;
        } finally {
          if (connected) {
            await call("settings.update", {
              values: { protectInstallDelete: originalSettings.protectInstallDelete !== false },
            });
          }
        }
      } else if(liveProtectedOpenCode) {
        const {liveLinuxLock}=await import("./verify-remote-linux-lock.mjs");
        assert(result.diagnostics.opencode?.passed);
        result.starters.opencode=await liveLinuxLock({call,ssh,createDirectory,model:result.diagnostics.opencode.modelId,timeout:seconds});
        await flush();
      } else if (stage !== "relay")
        for (const key of Object.keys(result.diagnostics)) {
          result.starters[key] = result.diagnostics[key].passed
            ? await runStep(() => verify.starter(key))
            : { passed: false, reason: "DIAGNOSIS_BLOCKED" };
          await flush();
        }
      if (recoveryOnly) {
        assert.equal(result.starters.codex?.passed, true);
        assert.equal(result.starters.codex.deliveries, 1);
        assert.ok(result.checks.pendingApprovalReconnected);
        result.checks.confirmedHandoffAutoRecovery =
          await recovery.verifyCodexHandoff({
            hostId: id,
            rpc,
            taskId: result.starters.codex.taskId,
            modelId: result.diagnostics.codex.modelId,
          });
        assert.equal(result.checks.confirmedHandoffAutoRecovery?.passed, true);
        await flush();
      }
      if (!only && stage !== "starter")
        for (const [name, order] of Object.entries(directions)) {
          if (direction && direction !== name) continue;
          result.chains[name] =
            waitLogin ||
            order.every(
              (p) =>
                result.diagnostics[p]?.passed &&
                result.starters[p]?.reason !== "UPSTREAM_QUOTA",
            )
              ? await runStep(() => verify.chain(order))
              : {
                  passed: false,
                  order: [...order, order[0]],
                  reason: "UPSTREAM_OR_DIAGNOSIS_BLOCKED",
                };
          await flush();
        }
    }
  }
} catch (e) {
  result.error = classify(e);
} finally {
  if (connected) {
    try {
      await rpc("local", "host.disconnect", {
        hostId: id,
        stopRemoteDaemon: true,
        stopRunningTasks: true,
      });
      result.checks.isolatedRemoteServiceStopped = true;
    } catch (e) {
      result.checks.isolatedRemoteServiceStopped = false;
      result.cleanupError = classify(e);
    }
  }
  if(liveProtectedOpenCode&&result.starters.opencode?.passed&&result.checks.isolatedRemoteServiceStopped){
    try{const {auditLinuxLock}=await import("./verify-remote-linux-lock.mjs");result.lockAudit=await auditLinuxLock({base,ssh,result:result.starters.opencode});result.checks.protectedTaskAudited=true;}
    catch(e){result.checks.protectedTaskAudited=false;result.protectionAuditError=classify(e);}
  }
  if(protectedTaskCheck&&result.protectedTask&&result.checks.isolatedRemoteServiceStopped){
    try{const {auditProtectedTask}=await import("./verify-remote-protection.mjs");result.checks.protectedTaskRefusedAndAudited=await auditProtectedTask({base,ssh,result:result.protectedTask});}
    catch(e){result.checks.protectedTaskRefusedAndAudited=false;result.protectionAuditError=classify(e);}
  }
  if(app){
    const ownedWindow=app.process();
    const stopWindow=(signal)=>{
      if(ownedWindow.exitCode!==null || ownedWindow.signalCode!==null)return;
      result.desktopCleanupObservation ??= {windowClose:"isolated Playwright window exceeded shutdown grace period",signals:[]};
      if(ownedWindow.kill(signal))result.desktopCleanupObservation.signals.push(signal);
    };
    const soft=setTimeout(()=>stopWindow("SIGTERM"),8000);
    const hard=setTimeout(()=>stopWindow("SIGKILL"),12000);
    try{await app.close().catch(()=>{});}finally{clearTimeout(soft);clearTimeout(hard);}
  }
  const localStopped = await stopLocal(state);
  result.checks.isolatedLocalServiceStopped = localStopped;
  if (localStopped) {
    await delay(150);
    await rm(scratch, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
  if (live) {
    const required = providers.filter((p) => !only || p === only);
    const legs = Object.keys(directions).filter(
      (d) => !direction || d === direction,
    );
    result.coverage = {
      diagnostics: required,
      starters: stage === "relay" ? [] : required,
      chains: only || stage === "starter" ? [] : legs,
    };
    result.checks.requestedCoverage = Object.entries(result.coverage).every(
      ([section, keys]) => keys.every((key) => !!result[section][key]),
    );
    const turns = [
      ...Object.values(result.starters),
      ...Object.values(result.chains).flatMap((c) => c.turns || []),
    ].filter((t) => t.approvals);
    result.approvals = {
      turnsObserved: turns.length,
      allowed: 0,
      denied: 0,
      persisted: 0,
    };
    for (const turn of turns)
      for (const key of ["allowed", "denied", "persisted"])
        result.approvals[key] += turn.approvals[key] || 0;
    if (!only && stage === "all" && !direction) {
      result.checks.observedPendingApprovalRecovery =
        !!result.checks.pendingApprovalReconnected;
      result.checks.observedConfirmedHandoffRecovery =
        !!result.checks.postConfirmReconnected;
    }
  }
  result.finishedAt = new Date().toISOString();
  result.passed =
    !result.error &&
    !result.cleanupError &&
    Object.values(result.checks).every(Boolean) &&
    [
      ...Object.values(result.diagnostics),
      ...Object.values(result.starters),
      ...Object.values(result.chains),
    ].every((x) => x.passed);
  await flush();
}
console.log("Receipt " + out);
if (!result.passed) process.exitCode = 1;
