import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
  link,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exec } from "../packages/daemon/src/providers/common.ts";
import {
  createAdapters,
  guardCommand,
} from "../packages/daemon/src/providers/index.ts";
import { blocks, session } from "../packages/daemon/src/providers/session.ts";
import { freeIds, pricingUrl, requireFree } from "../packages/daemon/src/providers/free.ts";

test("OpenCode permits only an official free entry with complete zero rates", () => {
  const entry = (id: string, i?: number, o?: number, r?: number) => ({
    id,
    cost: {
      text: { input: { price: i, cache: { read: r } }, output: { price: o } },
    },
  });
  const free = freeIds({
    data: [
      entry("verified-free", 0, 0, 0),
      entry("priced-free", 0, 1, 0),
      entry("missing-free", undefined, 0, 0),
      entry("cache-free", 0, 0, 0.001),
      entry("default", 0, 0, 0),
      entry("big-pickle", 0, 0, 0),
    ],
  });
  assert.deepEqual(
    [...free],
    ["opencode/verified-free", "opencode/big-pickle"],
  );
  assert.throws(() => requireFree("other/verified-free", free), {
    code: "ERR_FREE_MODEL_UNCONFIRMED",
  });
});
test("OpenCode keeps proxy exclusions and reaches its own local ACP directory service directly", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "glint-opencode-proxy-"));
  const proxyNames = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "all_proxy"];
  const original = Object.fromEntries([...proxyNames, "NO_PROXY", "no_proxy"].map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, { NO_PROXY: "a.example", no_proxy: "b.example" });
    // Windows folds NO_PROXY and no_proxy into a single environment variable.
    if (process.platform === "win32") process.env.NO_PROXY = "a.example,b.example";
    // Only the child process and its proxy environment are under test here.
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, pricingUrl);
      return Response.json({data:[{id:"fixture-free", cost:{text:{input:{price:0},output:{price:0}}}}]});
    });
    // Node starts the file named "acp" in the same way the native client receives its ACP subcommand.
    await writeFile(join(cwd, "acp"), `
      const fs = require("node:fs");
      const { HTTPS_PROXY, ALL_PROXY, NO_PROXY, no_proxy } = process.env;
      fs.writeFileSync("proxy-result.json", JSON.stringify({ HTTPS_PROXY, ALL_PROXY, NO_PROXY, no_proxy }));
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id } = JSON.parse(line);
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "fixture complete" } }));
      });
    `);
    for (const key of ["HTTPS_PROXY", "ALL_PROXY"]) {
      for (const name of proxyNames) delete process.env[name];
      process.env[key] = "http://proxy.example:8888";
      await assert.rejects(session(cwd, { cwd, providerId: "opencode", binaryPath: process.execPath }, {}, true));
      const child = JSON.parse(await readFile(join(cwd, "proxy-result.json"), "utf8"));
      assert.equal(child[key], process.env[key]);
      if (process.platform !== "win32") assert.equal(child.no_proxy, child.NO_PROXY);
      for (const host of ["a.example", "b.example", "127.0.0.1", "localhost", "::1", "[::1]"])
        assert.ok((child.NO_PROXY ?? child.no_proxy).split(",").includes(host), key + " bypasses " + host);
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(cwd, { recursive: true, force: true });
  }
});
test("exact UTF8 bytes retained in both native adapter payloads; invalid binary rejected pre-send", () => {
  const bytes = Buffer.from("\ufeffGlint\r\n中文\n");
  const attachment = {
    name: "notes.txt",
    bytesBase64: bytes.toString("base64"),
  };
  for (const id of ["codex", "antigravity", "opencode"] as const) {
    const message = blocks("review", [attachment], id);
    assert.deepEqual(
      Buffer.from(message[1].text.substring("附件 notes.txt\n".length), "utf8"),
      bytes,
    );
    assert.throws(
      () => blocks("review", [{ name: "binary", bytesBase64: "//8=" }], id),
      { delivery: "not_sent" },
    );
  }
});
test("custom profile saved independently of task cwd and existing builtin profiles cannot be overwritten", async () => {
  const root = await mkdtemp(join(tmpdir(), "glint-test-profile-"));
  try {
    const app = createAdapters({ dataDir: root }),
      spec = { id: "drafting", name: "写作", version: "1" };
    const p = await app.call("profile.saveCustom", {
      id: spec.id,
      manifest: spec,
      instructionsMarkdown: "Keep the appendix.",
    });
    assert.equal((p as any).profile.name, "写作");
    const detail = (await app.call("profile.getDetail", {
      profileId: spec.id,
    })) as any;
    assert.equal(detail.instructionsMarkdown, "Keep the appendix.");
    assert.equal(
      ((await app.call("profile.list", {})) as any).profiles.length,
      4,
    );
    await assert.rejects(
      app.call("profile.saveCustom", {
        id: "general",
        manifest: spec,
        instructionsMarkdown: "x",
      }),
      { code: "ERR_PROFILE_BUILTIN" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("OS layer denies child writes and rename inside locked tree, leaves ordinary output writable, refuses aliases", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "glint-test-lock-")),
  );
  try {
    const locked = join(root, "raw");
    await mkdir(locked);
    await writeFile(join(locked, "in"), "original");
    let command;
    try {
      if (process.platform === "win32") {
        await writeFile(join(root, "probe.cmd"), [
          "@echo off", "echo bad > raw\\in", "mklink /H temp-link raw\\in",
          "move raw moved", "echo ok > result", "",
        ].join("\r\n"));
        command = await guardCommand(root, [locked], process.env.ComSpec!, ["/d", "/c", "probe.cmd"]);
      } else command = await guardCommand(root, [locked], "/bin/sh", [
        "-c",
        '(echo bad > "$1/raw/in") 2>/dev/null; ln "$1/raw/in" "$1/temp-link" 2>/dev/null; mv "$1/raw" "$1/moved" 2>/dev/null; echo ok > "$1/result"',
        "glint",
        root,
      ]);
    } catch (err: any) {
      assert.equal(err.code, "ERR_LOCK_UNSUPPORTED");
      t.diagnostic("No viable OS facility; fail-closed observed.");
      return;
    }
    await exec(command.command, command.args, { cwd: root, env: {...process.env, ...command.env} });
    assert.equal(await readFile(join(locked, "in"), "utf8"), "original");
    assert.equal((await readFile(join(root, "result"), "utf8")).trim(), "ok");
    await assert.rejects(readFile(join(root, "temp-link")), { code: "ENOENT" });
    if (process.platform === "win32") await symlink(root, join(locked, "alias"), "junction");
    else await symlink(join(root, "result"), join(locked, "alias"));
    await assert.rejects(guardCommand(root, [locked], "/bin/true"), {
      code: "ERR_LOCK_UNSUPPORTED",
    });
    await rm(join(locked, "alias"));
    await link(join(locked, "in"), join(root, "hard-alias"));
    await assert.rejects(guardCommand(root, [locked], "/bin/true"), {
      code: "ERR_LOCK_UNSUPPORTED",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("handoff resolution without cached model evidence does not start a target process", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "glint-test-preflight-")),
  );
  try {
    const binary = join(root, "deny-launch"),
      marker = join(root, "started");
    await writeFile(binary, '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n', {
      mode: 0o700,
    });
    const a = createAdapters({ dataDir: root });
    await a.call("provider.setBinaryPath", {
      providerId: "codex",
      customPath: binary,
    });
    // The explicit configuration action runs version diagnostics. Only measure the following preview.
    await rm(marker, { force: true });
    await assert.rejects(
      a.resolveLaunch({
        providerId: "codex",
        cwd: root,
        noProbe: true,
        modelId: "fixture",
      }),
      { code: "ERR_MODEL_DIAGNOSIS_REQUIRED" },
    );
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("optional MCP is explicitly enabled on this host and does not edit the builtin profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "glint-test-tools-"));
  try {
    const a = createAdapters({ dataDir: root });
    const before = (await a.call("profile.getDetail", {
      profileId: "data-analysis",
    })) as any;
    assert.equal(before.manifest.mcpServers[0].enabled, false);
    const result = (await a.call("profile.setToolEnabled", {
      profileId: "data-analysis",
      name: "jupyter-kernel",
      enabled: true,
      customPath: process.execPath,
    })) as any;
    assert.equal(result.manifest.mcpServers[0].enabled, true);
    assert.equal(result.manifest.mcpServers[0].command, process.execPath);
    const other = createAdapters({ dataDir: join(root, "other-host") });
    assert.equal(
      (
        (await other.call("profile.getDetail", {
          profileId: "data-analysis",
        })) as any
      ).manifest.mcpServers[0].enabled,
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace delete toggle only relaxes confirmed ordinary files and never covers ambiguous or elevated native calls", async () => {
  const { allowWorkspaceDeletion } =
    await import("../packages/daemon/src/providers/permissions.ts");
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "glint-delete-policy-")),
  );
  try {
    await writeFile(join(root, "one"), "1");
    await writeFile(join(root, "two"), "2");
    const params = {
      cwd: root,
      permissionMode: "workspace_auto",
      protectInstallDelete: false,
      protectedPaths: [],
    };
    const req = (command: string, extra = {}) => ({
      options: [{ kind: "allow_once" }],
      toolCall: { rawInput: { command, cwd: root, ...extra } },
    });
    const method = "session/request_permission";
    const cmd = "/bin/rm -- one two";
    assert.equal(await allowWorkspaceDeletion(params, method, req(cmd)), true);
    assert.equal(
      await allowWorkspaceDeletion(
        { ...params, protectInstallDelete: true },
        method,
        req(cmd),
      ),
      false,
    );
    assert.equal(
      await allowWorkspaceDeletion(
        { ...params, permissionMode: "read_only" },
        method,
        req(cmd),
      ),
      false,
    );
    assert.equal(
      await allowWorkspaceDeletion(
        params,
        method,
        req(cmd, { BypassSandbox: true }),
      ),
      false,
    );
    assert.equal(
      await allowWorkspaceDeletion(params, method, req(cmd + "; echo unknown")),
      false,
    );
    assert.equal(
      await allowWorkspaceDeletion(
        params,
        method,
        req("/bin/rm -- one ../two"),
      ),
      false,
    );
    assert.equal(
      await allowWorkspaceDeletion(
        { ...params, protectedPaths: [root] },
        method,
        req(cmd),
      ),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
