import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createRemote } from "../packages/daemon/src/remote.ts";

test("SSH onboarding pins the displayed fingerprint and keeps login credentials out of persisted state", { skip: process.platform === "win32" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "glint-ssh-test-"));
  const originalPath = process.env.PATH;
  const bin = join(home, "bin");
  const trusted = join(home, "trusted");
  const changed = join(home, "changed");
  const proxy = join(home, "proxy");
  const remoteHome = join(home, "remote");
  const authorized = join(remoteHome, ".ssh", "authorized_keys");
  const fixtureLog = join(home, "fixture.log");
  const fingerprint = "SHA256:" + "A".repeat(43);
  const other = "SHA256:" + "B".repeat(43);
  const secret = "fixture !%$ passphrase";
  try {
    await mkdir(join(home, "runtime"));
    await mkdir(bin);
    await mkdir(remoteHome);
    await writeFile(join(home, "runtime", "manifest.json"), '{"buildId":"abcdefabcdef"}');
    await writeFile(join(home, "fixture.cjs"), `
      const { spawnSync } = require("node:child_process");
      const { existsSync, readFileSync, writeFileSync } = require("node:fs");
      const { createHash } = require("node:crypto");
      const args = process.argv.slice(2);
      if (args.includes("-G")) {
        console.log("user alex\\nhostname fixture.invalid\\nport 22");
        if (existsSync(${JSON.stringify(proxy)})) console.log("proxyjump bastion");
        process.exit();
      }
      if (args.includes("-O")) process.exit(1);
      if (args.join(" ").includes(${JSON.stringify(secret)}) || Object.values(process.env).includes(${JSON.stringify(secret)})) process.exit(77);
      console.error("debug1: Server host key: ssh-ed25519 " + (existsSync(${JSON.stringify(changed)}) ? ${JSON.stringify(other)} : ${JSON.stringify(fingerprint)}));
      if (!existsSync(${JSON.stringify(trusted)})) {
        if (args.includes("StrictHostKeyChecking=ask")) {
          const r = spawnSync(process.env.SSH_ASKPASS, ["fixture"], { encoding: "utf8", env: process.env });
          if (r.stdout.trim() === ${JSON.stringify(fingerprint)}) writeFileSync(${JSON.stringify(trusted)}, "");
        }
        if (!existsSync(${JSON.stringify(trusted)})) {
          console.error("No ED25519 host key is known for fixture.invalid and you have requested strict checking.\\nHost key verification failed.");
          process.exit(255);
        }
      }
      if (args.includes("BatchMode=no") && args.includes("StrictHostKeyChecking=yes")) {
        const r = spawnSync(process.env.SSH_ASKPASS, ["fixture"], { encoding: "utf8", env: process.env });
        if (r.stdout.trim() === ${JSON.stringify(secret)}) {
          if (args.at(-1).includes("authorized_keys")) {
            const installed = spawnSync("/bin/sh", ["-c", args.at(-1)], { env: { ...process.env, HOME: ${JSON.stringify(remoteHome)} }, encoding: "utf8" });
            if (installed.status !== 0) writeFileSync(${JSON.stringify(fixtureLog)}, installed.stderr);
            process.exit(installed.status ?? 1);
          }
          console.log("Linux x86_64");
          process.exit();
        }
      }
      const identity = args[args.indexOf("-i") + 1];
      if (identity && existsSync(identity + ".pub") && existsSync(${JSON.stringify(authorized)})) {
        const publicKey = readFileSync(identity + ".pub", "utf8").trim();
        if (readFileSync(${JSON.stringify(authorized)}, "utf8").includes(publicKey)) {
          const fingerprint = createHash("sha256").update(Buffer.from(publicKey.split(" ")[1], "base64")).digest("base64").replace(/=+$/, "");
          console.error("debug1: Server accepts key: fixture ED25519 SHA256:" + fingerprint + " explicit");
          console.log("Linux x86_64");
          process.exit();
        }
      }
      console.error("fixture.invalid: Permission denied (publickey,password).");
      process.exit(255);
    `);
    await writeFile(join(bin, "ssh"), "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(join(home, "fixture.cjs")) + ' "$@"\n', { mode: 0o700 });
    process.env.PATH = bin + delimiter + originalPath;
    const remote = createRemote(home, join(home, "runtime"), () => {});
    const { host } = await remote.call("host.save", { sshTarget: "alex@fixture.invalid" });
    const initial = await remote.call("host.testSsh", { hostId: host.id });
    assert.equal(initial.errorCode, "ERR_SSH_UNKNOWN_HOST");
    assert.deepEqual(initial.hostKey, { algorithm: "ssh-ed25519", fingerprint });
    await writeFile(changed, "");
    const refused = await remote.call("host.verifySshKey", { hostId: host.id, ...initial.hostKey });
    assert.equal(refused.errorCode, "ERR_SSH_HOST_KEY_CHANGED");
    await assert.rejects(readFile(trusted), { code: "ENOENT" });
    await rm(changed);
    const verified = await remote.call("host.verifySshKey", { hostId: host.id, ...initial.hostKey });
    assert.equal(verified.errorCode, "ERR_SSH_AUTH_REQUIRED");
    await writeFile(proxy, "");
    const unsafe = await remote.call("host.authenticateSsh", { hostId: host.id, credential: secret, kind: "password" });
    assert.equal(unsafe.errorCode, "ERR_SSH_INTERACTIVE_PROXY");
    await rm(proxy);
    const login = await remote.call("host.authenticateSsh", { hostId: host.id, credential: secret, kind: "password" });
    assert.equal(login.reachable, true);
    assert.equal(login.temporaryAuth, true);
    await assert.rejects(readFile(authorized), { code: "ENOENT" });
    assert.equal(JSON.stringify(login).includes(secret), false);
    for (let retry = 0; retry < 2; retry++) {
      const deployed = await remote.call("host.authenticateSsh", { hostId: host.id, credential: secret, kind: "password", deployKey: true });
      assert.equal(deployed.keyDeployed, true, [JSON.stringify(deployed), await readFile(fixtureLog, "utf8").catch(() => "")].join("\n"));
      assert.equal(deployed.reachable, true);
    }
    const saved = await readFile(join(home, "hosts.json"), "utf8");
    assert.equal(saved.includes(secret), false);
    const { glintIdentityFile } = JSON.parse(saved)[0];
    assert.equal((await stat(glintIdentityFile)).mode & 0o777, 0o600);
    assert.equal((await readFile(authorized, "utf8")).trim().split("\n").length, 1);
    await remote.close();
  } finally {
    process.env.PATH = originalPath;
    await rm(home, { recursive: true, force: true });
  }
});
