import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { windowsAccessFailure } from "../packages/daemon/src/providers/rpc.ts";
import { negotiateAcp } from "../packages/daemon/src/providers/session-acp.ts";
import { negotiateCodex } from "../packages/daemon/src/providers/session-codex.ts";
import { bypassOpenCodeProxy } from "../packages/daemon/src/providers/session-opencode.ts";
import {
  restoreWindowsAntigravityProfile,
  windowsAntigravityArgs,
  windowsCodexLaunch,
  windowsRuntimePath,
} from "../packages/daemon/src/providers/windows-guard.ts";
import { windowsProxyForProvider } from "../packages/daemon/src/providers/windows-proxy.ts";

test("Windows protected Codex sends logs to transient storage without granting marker, locks or account writes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-protected-codex-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "work"), scratch = join(root, "短期 存储"), home = join(root, ".codex");
  const rollout = join(home, "sessions", "rollout.jsonl");
  await Promise.all([cwd, scratch, join(home, "sessions")].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(rollout, "example");
  const scope = {
    home, scratch, sqliteHome: home, rollout, lockFiles: [join(home, "installation_id")],
    writerLock: join(home, "thread-writer-locks", "session.lock"),
  };
  const args = ["app-server", "--listen", "stdio://"];
  const launch = await windowsCodexLaunch(cwd, args, scope);
  assert.deepEqual(launch.writable, [scratch, rollout]);
  assert.deepEqual(launch.args, [...args, "-c", "log_dir=" + JSON.stringify(scratch)]);
  const failure = { code: "ERR_LOCK_UNSUPPORTED" };
  await assert.rejects(windowsCodexLaunch(cwd, args, { ...scope, scratch: home }), failure);
  await assert.rejects(windowsCodexLaunch(cwd, args, { ...scope, rollout: join(home, "sessions") }), failure);
  await link(rollout, join(home, "another"));
  await assert.rejects(windowsCodexLaunch(cwd, args, scope), failure);
});

test("Windows Antigravity uses host profile locations and denies junctions in secondary state paths", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "glint-protected-agy-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const host = { APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), OTHER: "private" };
  const env = { AppData: "redirect", LOCALAPPDATA: "redirect", UserProfile: "redirect", PATH: "chosen" };
  restoreWindowsAntigravityProfile(env, host, home);
  assert.deepEqual(env, { USERPROFILE: home, APPDATA: host.APPDATA, LOCALAPPDATA: host.LOCALAPPDATA, PATH: "chosen" });
  const state = join(home, ".config", "antigravity");
  await mkdir(state, { recursive: true });
  const location = join(state, "credential-user-scope");
  assert.equal(await windowsRuntimePath(location), undefined);
  const target = join(home, "other");
  await mkdir(target);
  await symlink(target, location, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(windowsRuntimePath(location), { code: "ERR_LOCK_UNSUPPORTED" });
});

test("protected OpenCode keeps only loopback exclusions for the verified Windows proxy", () => {
  const inherited = { HTTPS_PROXY: "http://127.0.0.1:7890", No_Proxy: "*", no_proxy: "example.org" };
  const guarded = { ...inherited };
  bypassOpenCodeProxy(guarded, true);
  assert.deepEqual(guarded, {
    HTTPS_PROXY: inherited.HTTPS_PROXY,
    NO_PROXY: "127.0.0.1,localhost,::1,[::1]",
    no_proxy: "127.0.0.1,localhost,::1,[::1]",
  });
  const normal = { ...inherited };
  bypassOpenCodeProxy(normal);
  assert.ok(normal.no_proxy.split(",").includes("example.org"));
  const direct = { NO_PROXY: "*" };
  bypassOpenCodeProxy(direct, true);
  assert.deepEqual(direct, { NO_PROXY: "*" });
});

test("guarded Windows ACP distinguishes local service failures and isolated login from ordinary account failures", async () => {
  for (const [providerId, guarded, stage, code, unavailable, expected] of [
    ["opencode", true, "session/new", "ERR_PROVIDER_NETWORK", true, "ERR_WINDOWS_OPENCODE_LOCAL"],
    ["opencode", true, "session/load", "ERR_PROVIDER_REJECTED", true, "ERR_WINDOWS_OPENCODE_LOCAL"],
    ["opencode", true, "session/new", "ERR_PROVIDER_NETWORK", false, "ERR_PROVIDER_NETWORK"],
    ["opencode", true, "initialize", "ERR_PROVIDER_NETWORK", true, "ERR_PROVIDER_NETWORK"],
    ["opencode", false, "session/new", "ERR_PROVIDER_NETWORK", true, "ERR_PROVIDER_NETWORK"],
    ["antigravity", true, "initialize", "ERR_PROVIDER_AUTH_REQUIRED", false, "ERR_WINDOWS_ACP_AUTH"],
    ["antigravity", true, "session/load", "ERR_PROVIDER_AUTH_REQUIRED", false, "ERR_WINDOWS_ACP_AUTH"],
    ["antigravity", false, "session/new", "ERR_PROVIDER_AUTH_REQUIRED", false, "ERR_PROVIDER_AUTH_REQUIRED"],
  ] as const) {
    const calls: string[] = [];
    const sentinel = "private-user-directory";
    const error = Object.assign(new Error(sentinel), { code, rpcServerUnavailable: unavailable });
    const rpc = {
      async call(method: string) {
        calls.push(method);
        if (method === stage) throw error;
        return { protocolVersion: 1, agentInfo: { name: providerId }, agentCapabilities: { loadSession: true } };
      },
    };
    await assert.rejects(negotiateAcp(rpc, {
      providerId, cwd: tmpdir(), vendorSessionId: stage === "session/load" ? "existing" : undefined,
    }, {}, false, {}, [], new Set(), undefined, guarded, () => false), (e: any) => {
      assert.equal(e.code, expected);
      if (code === expected) assert.equal(e, error);
      else {
        assert.equal(e.delivery, "not_sent");
        assert.ok(!(e.message + JSON.stringify(e)).includes(sentinel));
      }
      return true;
    });
    assert.deepEqual(calls, stage === "initialize" ? ["initialize"] : ["initialize", stage]);
  }
});

test("Windows Codex access diagnostics take only an allowlisted marker from the fatal line", () => {
  const warning = "WARN: installation_id (os error 5)\r\n";
  assert.equal(windowsAccessFailure(warning), undefined);
  assert.equal(windowsAccessFailure(warning + "Error: denied (os error 5)\r\n"), "unspecified");
  assert.equal(windowsAccessFailure("Error: secret/installation_id (os error 5)"), "installation");
  assert.equal(windowsAccessFailure("Error: secret/thread-writer-locks/secret.lock (os error 5)"), "writer");
  assert.equal(windowsAccessFailure("Error: secret/installation_id (os error 50)"), undefined);
});

test("a protected Codex error 5 is explicit and does not expose the account path or retry", async () => {
  const calls: string[] = [];
  const rpc = {
    async call(method: string) {
      calls.push(method);
      throw Object.assign(new Error("private-account-secret"), { windowsAccessDenied: true, windowsAccessTarget: "installation" });
    },
    notify() { assert.fail("no more provider calls"); },
  };
  await assert.rejects(negotiateCodex(rpc, {}, {}, false, {}, { home: "", scratch: "", sqliteHome: "" }), (e: any) => {
    assert.equal(e.code, "ERR_WINDOWS_CODEX_ACCESS");
    assert.equal(e.windowsAccessTarget, "installation");
    assert.equal(e.delivery, "not_sent");
    assert.doesNotMatch(e.message, /private-account-secret/);
    return true;
  });
  assert.deepEqual(calls, ["initialize"]);
});

test("the guarded ACP points at the existing Antigravity profile without granting its parent or following a junction", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "glint-acp-profile-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const args = ["acp", "--sandbox", "--disable-telemetry"];
  const gemini = join(home, ".gemini");
  assert.deepEqual(await windowsAntigravityArgs(home, args), args);
  await mkdir(join(gemini, "antigravity-cli"), { recursive: true });
  assert.deepEqual(await windowsAntigravityArgs(home, args), [...args, "--gemini-dir", gemini]);
  assert.equal(args.length, 3);
  const alias = join(home, "alias");
  await mkdir(alias);
  await symlink(gemini, join(alias, ".gemini"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(windowsAntigravityArgs(alias, args), { code: "ERR_LOCK_UNSUPPORTED" });
});

test("a conflicting Windows proxy with differently cased keys stops protected startup", async () => {
  await assert.rejects(windowsProxyForProvider({
    HTTPS_PROXY: "http://127.0.0.1:8000", Https_Proxy: "http://127.0.0.1:8001",
  }), (error: any) => {
    assert.equal(error.code, "ERR_PROVIDER_PROXY");
    assert.match(error.message, /单一回环/);
    return true;
  });
});

test("the Windows capability probe does not assign a generic network error to loopback", async t => {
  const { createCollaborationProbe } = await import("../packages/daemon/src/providers/collaboration-probe.ts");
  const cwd = await mkdtemp(join(tmpdir(), "glint-guarded-probe-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [code, stage, message, windowsAccessTarget] of [
    ["ERR_WINDOWS_CODEX_ACCESS", "initialize", /系统错误 5.*配置目录/, "private-user-directory"],
    ["ERR_WINDOWS_CODEX_ACCESS", "initialize", /系统错误 5.*安装标识文件/, "installation"],
    ["ERR_WINDOWS_CODEX_ACCESS", "initialize", /系统错误 5.*会话写入锁/, "writer"],
    ["ERR_PROVIDER_NETWORK", "session", /检查网络与代理/, undefined],
  ] as const) {
    const probe = createCollaborationProbe(
      join(cwd, "host"), async () => ({ path: process.execPath }),
      async (_d, _params, hooks) => {
        hooks.onStartupStage?.(stage);
        throw Object.assign(new Error("private-user-directory"), { code, windowsAccessTarget });
      },
      async () => {}, async () => "fixture",
    );
    const status = await probe({ cwd, providerId: "codex", protection: "strict", mode: "review", forceRefresh: true });
    assert.equal(status.state, "blocked");
    assert.equal(status.errorCode, code);
    assert.equal(status.modelDispatches, 0);
    assert.match(status.reason!, message);
    assert.doesNotMatch(JSON.stringify(status), /private-user-directory|本机服务/);
  }
});
