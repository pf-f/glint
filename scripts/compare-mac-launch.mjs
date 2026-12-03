// Alternate unchanged measure-launch trials with independent GUI/Host state per build.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [
  folder,
  frozen,
  candidate,
  coldArg = "10",
  warmArg = "20",
  order = "frozen",
] = process.argv.slice(2);
assert(
  folder && frozen && candidate,
  "Pass output directory, two signed executables, optional cold/warm counts and starting build",
);
const cold = Number(coldArg),
  warm = Number(warmArg);
assert(
  [cold, warm].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    cold + warm > 0,
);
assert(["frozen", "candidate"].includes(order));
await mkdir(folder, { recursive: true });
const env = { ...process.env, GLINT_ORDERED_LAUNCH: "1" };
const entries = [];
const script = fileURLToPath(new URL("./measure-launch.mjs", import.meta.url));
function start(id, binary, log) {
  const events = [],
    waiting = [];
  const child = fork(
    script,
    [binary, path.join(folder, id + ".json"), String(cold), String(warm)],
    {
      env,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", log.fd, log.fd, "ipc"],
    },
  );
  function receive(value) {
    if (waiting.length) waiting.shift()(value);
    else events.push(value);
  }
  child.on("message", receive);
  child.once("error", (error) =>
    receive({ state: "error", message: error.message }),
  );
  child.once("exit", (code, signal) =>
    receive({ state: "exit", code, signal }),
  );
  return {
    id,
    child,
    next: () =>
      events.length
        ? Promise.resolve(events.shift())
        : new Promise((resolve) => waiting.push(resolve)),
  };
}
const logs = [],
  workers = [];
const builds = {};
try {
  for (const [id, file] of [
    ["frozen", frozen],
    ["candidate", candidate],
  ]) {
    const binary = path.resolve(file);
    const resources = path.resolve(path.dirname(binary), "../Resources");
    const sha = createHash("sha256")
      .update(await readFile(path.join(resources, "app.asar")))
      .digest("hex");
    const manifest = JSON.parse(
      await readFile(path.join(resources, "runtime/manifest.json"), "utf8"),
    );
    builds[id] = {
      binary,
      asarSha256: sha,
      buildId: manifest.buildId,
      version: manifest.version,
    };
    const log = await open(path.join(folder, id + ".log"), "w");
    logs.push(log);
    workers.push(start(id, binary, log));
  }
  const ready = await Promise.all(workers.map((w) => w.next()));
  const save = () =>
    writeFile(
      path.join(folder, "order.json"),
      JSON.stringify(
        {
          builds,
          coldPerBuild: cold,
          warmPerBuild: warm,
          method:
            "Alternate frozen and candidate in reverse order on each successive pair. Every launch uses measure-launch.mjs and retains only its own preceding Host for warm trials.",
          entries,
        },
        null,
        2,
      ) + "\n",
    );
  for (let i = 0; i < cold + warm; i++) {
    const reverse = (i % 2 === 1) !== (order === "candidate");
    for (const index of reverse ? [1, 0] : [0, 1]) {
      const w = workers[index],
        permit = ready[index];
      assert(
        permit.state === "waiting" && permit.index === i,
        w.id +
          " did not reach its sampling boundary: " +
          JSON.stringify(permit),
      );
      const pause = process.env.GLINT_LAUNCH_PAUSE_FILE;
      if (pause && existsSync(pause)) {
        await writeFile(
          path.join(folder, "paused.json"),
          JSON.stringify({
            at: new Date().toISOString(),
            next: w.id,
            index: i,
          }),
        );
        while (existsSync(pause)) await sleep(350);
      }
      entries.push({
        index: i,
        build: w.id,
        mode: permit.mode,
        startedAt: new Date().toISOString(),
        load1: os.loadavg()[0],
      });
      await save();
      w.child.send("launch");
      ready[index] = await w.next();
      if (ready[index].state === "exit")
        assert.equal(ready[index].code, 0, w.id + " failed");
      entries.at(-1).finishedAt = new Date().toISOString();
      await save();
    }
  }
  assert(ready.every((e) => e.state === "exit" && e.code === 0));
} finally {
  for (const w of workers) if (w.child.connected) w.child.send("cancel");
  for (const log of logs) await log.close();
}
