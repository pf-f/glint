// Run only LSBackgroundOnly probes built by prepare-mac-startup-probe.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [destination, ...inputs] = process.argv.slice(2);
assert(
  destination && inputs.length && inputs.length % 2 === 0,
  "Pass output, then bundle/log-directory pairs",
);
const variants = [];
for (let i = 0; i < inputs.length; i += 2) {
  const bundle = path.resolve(inputs[i]);
  const plist = path.join(bundle, "Contents/Info.plist");
  assert.equal(
    execFileSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :LSBackgroundOnly", plist],
      { encoding: "utf8" },
    ).trim(),
    "true",
  );
  variants.push({ bundle, logs: path.resolve(inputs[i + 1]) });
}
const samples = [];
await mkdir(path.dirname(destination), { recursive: true });
const front = () =>
  execFileSync(
    "/usr/bin/osascript",
    [
      "-l",
      "JavaScript",
      "-e",
      'ObjC.import("AppKit"); Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);',
    ],
    { encoding: "utf8" },
  ).trim();
const count = Number(process.env.GLINT_MILESTONE_ROUNDS || 3);
for (let round = 0; round < count; round++)
  for (const v of round % 2 ? [...variants].reverse() : variants) {
    const home = await mkdtemp(
      path.join(os.tmpdir(), "glint-hidden-milestones-"),
    );
    const previousFront = front(),
      start = Date.now(),
      load1 = os.loadavg()[0];
    const child = spawn(path.join(v.bundle, "Contents/MacOS/Glint"), [], {
      env: { ...process.env, GLINT_HOME: home },
      stdio: "ignore",
    });
    const exited = once(child, "exit");
    const lock = path.join(home, "state/daemon.lock");
    const load = () =>
      readFile(lock, "utf8")
        .then(JSON.parse)
        .catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
    try {
      let marks;
      for (let i = 0; i < 500; i++) {
        assert.equal(child.exitCode, null, "Probe exited before loading");
        try {
          marks = JSON.parse(
            await readFile(path.join(v.logs, child.pid + ".json"), "utf8"),
          );
        } catch (e) {
          if (e.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
        }
        if (marks?.some(([name]) => name === "nativeMenuReady")) break;
        await sleep(100);
      }
      assert(marks?.some(([name]) => name === "nativeMenuReady"));
      const activeFront = front();
      assert.notEqual(Number(activeFront), child.pid);
      samples.push({
        bundle: v.bundle,
        at: new Date(start).toISOString(),
        load1,
        previousFrontStayedActive: previousFront === activeFront,
        marks: Object.fromEntries(marks.map(([k, t]) => [k, t - start])),
      });
      await writeFile(
        destination,
        JSON.stringify(
          {
            method:
              "Background-only packaged diagnostic, new empty private home per process, no displayed windows. Measures the Electron main process through first document load; excludes ordinary activation, interaction and FCP.",
            samples,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      // A first background render starts its private Host asynchronously. Wait for
      // its advertised endpoint before closing the owner or removing its state.
      for (
        let i = 0;
        i < 200 && !(await load()) && child.exitCode === null;
        i++
      )
        await sleep(100);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
      await exited;
      const saved = await load();
      if (saved) {
        const c = new HostConnection(
          saved.port,
          saved.port,
          () => {},
          () => {},
        );
        try {
          await c.hello(
            (
              await readFile(path.join(home, "state/auth-token"), "utf8")
            ).trim(),
          );
          await c.call("system.shutdown", { stopRunningTasks: false });
        } finally {
          c.close();
        }
        for (let i = 0; i < 100 && (await load()); i++) await sleep(100);
      }
      assert.equal(await load(), null);
      if (saved)
        await rm(home, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 150,
        });
    }
  }
