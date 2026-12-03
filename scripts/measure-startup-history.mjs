// Compare two signed bundles against equivalent synthetic, persisted local histories.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron as electron } from "@playwright/test";
import { openStore, workspaceId } from "../packages/daemon/src/tasks/store.ts";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [destination, ...rawBins] = process.argv.slice(2);
assert(rawBins.length === 2 && destination);
const root = await mkdtemp("/tmp/glint-history-");
const projects = Number(process.env.GLINT_HISTORY_PROJECTS || 700),
  perProject = 10;
const stamp = "2026-01-01T00:00:00.000Z";
const bins = rawBins.map((b) => path.resolve(b)),
  homes = bins.map((_, i) => path.join(root, String(i)));
const result = {
  method:
    "Signed Electron/Playwright; each build opens an independent SQLite ledger with synthetic project and task rows. A first GUI launch materializes each version's normal localStorage cache. Timed GUI launches alternate and retain that version's own idle Host.",
  projects,
  tasks: projects * perProject,
  bins,
  priming: [],
  samples: [],
};
const folders = path.join(root, "projects");
await mkdir(folders);
for (let i = 0; i < projects; i++) mkdirSync(path.join(folders, "p" + i));
for (const home of homes) {
  const s = openStore(path.join(home, "state"));
  try {
    const folder = s.db.prepare(
      "INSERT INTO workspaces(id,cwd,displayName,createdAt,lastOpenedAt) VALUES(?,?,?,?,?)",
    );
    const task = s.db.prepare(
      "INSERT INTO tasks(id,workspaceId,cwd,title,goal,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)",
    );
    s.transaction(() => {
      for (let i = 0; i < projects; i++) {
        const cwd = path.join(folders, "p" + i),
          id = workspaceId(cwd);
        folder.run(id, cwd, "Project " + i, stamp, stamp);
        for (let j = 0; j < perProject; j++)
          task.run(
            "t-" + i + "-" + j,
            id,
            cwd,
            "Research " + i + "-" + j,
            "Prior task",
            stamp,
            stamp,
          );
      }
    });
    assert.equal(
      s.db.prepare("SELECT count(*) AS n FROM deliveries").get().n,
      0,
    );
  } finally {
    s.db.close();
  }
}
const save = async () => {
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, JSON.stringify(result, null, 2) + "\n");
};
async function run(i, prime) {
  const start = Date.now();
  const app = await electron.launch({
    executablePath: bins[i],
    env: { ...process.env, GLINT_HOME: homes[i] },
    timeout: 120000,
  });
  try {
    const page = await app.firstWindow({ timeout: 120000 });
    const field = page.locator("#root textarea").first();
    await field.fill("Research draft");
    assert.equal(await field.inputValue(), "Research draft");
    const inputMs = Date.now() - start;
    await field.fill("");
    await page.waitForFunction(
      ({ projects, tasks }) => {
        const projectsRaw = localStorage.getItem("glint.projects.v2.local");
        const tasksRaw = localStorage.getItem("glint.inbox.v2.local");
        return (
          projectsRaw &&
          tasksRaw &&
          JSON.parse(projectsRaw).length === projects &&
          JSON.parse(tasksRaw).length === tasks
        );
      },
      { projects, tasks: projects * perProject },
      { timeout: 30000, polling: 250 },
    );
    const ping = await page.evaluate(() =>
      window.glint.rpc("local", "system.ping", {}),
    );
    const rendered = await page.evaluate(() => ({
      displayedFolders: document.querySelectorAll(".sidebar .project-line").length,
      displayedTasks: document.querySelectorAll(".sidebar .task-row").length,
      cachedProjects: JSON.parse(localStorage.getItem("glint.projects.v2.local")).length,
      cachedTasks: JSON.parse(localStorage.getItem("glint.inbox.v2.local")).length,
    }));
    assert.equal(rendered.displayedFolders, Math.min(12, projects));
    assert.equal(rendered.displayedTasks, Math.min(30, projects * perProject));
    assert.equal(ping.activeTasksCount, 0);
    const row = {
      build: i === 0 ? "frozen" : "candidate",
      at: new Date(start).toISOString(),
      load1: os.loadavg()[0],
      inputMs,
      ...rendered,
      hostBuild: ping.buildId,
    };
    if (prime) result.priming.push(row);
    else {
      // A second navigation keeps the genuine signed renderer, caches and Host
      // while separating the React DOM commit from launching an Electron process.
      await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
          if (document.querySelector("#root textarea")) {
            observer.disconnect();
            window.__historyFirstComposer = performance.now();
          }
        });
        observer.observe(document, { childList: true, subtree: true });
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await field.fill("A reopened research draft");
      assert.equal(await field.inputValue(), "A reopened research draft");
      row.sameWindowReloadCommitMs = await page.evaluate(
        () => window.__historyFirstComposer,
      );
      assert(Number.isFinite(row.sameWindowReloadCommitMs));
      await field.fill("");
      result.samples.push(row);
    }
    await save();
  } finally {
    await app.close();
  }
}
try {
  result.asarSha256 = await Promise.all(
    bins.map(async (b) =>
      createHash("sha256")
        .update(
          await readFile(
            path.resolve(path.dirname(b), "../Resources/app.asar"),
          ),
        )
        .digest("hex"),
    ),
  );
  await run(0, true);
  await run(1, true);
  for (let n = 0; n < Number(process.env.GLINT_HISTORY_ROUNDS || 3); n++)
    for (const i of n % 2 ? [1, 0] : [0, 1]) await run(i, false);
  result.passed = true;
} catch (error) {
  result.error = error.message;
  result.privateFixtureOnFailure = root;
  process.exitCode = 1;
} finally {
  for (const home of homes) {
    const l = path.join(home, "state/daemon.lock");
    const lock = () =>
      readFile(l, "utf8")
        .then(JSON.parse)
        .catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
    const saved = await lock();
    if (saved) {
      const c = new HostConnection(
        saved.port,
        saved.port,
        () => {},
        () => {},
      );
      try {
        await c.hello(
          (await readFile(path.join(home, "state/auth-token"), "utf8")).trim(),
        );
        await c.call("system.shutdown", { stopRunningTasks: false });
      } finally {
        c.close();
      }
      for (let n = 0; n < 100 && (await lock()); n++) await sleep(100);
      assert.equal(await lock(), null);
    }
  }
  await save();
  if (result.passed)
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 120,
    });
}
