// Isolate cached sidebar and first editing costs in the real packaged renderer.
// No provider is used. Host RPC stays pending to model cached offline startup.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";

const [report, ...dirs] = process.argv.slice(2);
assert(report && dirs.length >= 1);
const catalogs = dirs.map((d) => path.resolve(d));
const server = createServer(async (req, res) => {
  const file = new URL(req.url, "http://127.0.0.1").pathname;
  if (file === "/seed") {
    res.end("<title>Private fixture</title>");
    return;
  }
  const [, v, ...rest] = file.split("/");
  const root = catalogs[Number(v)],
    absolute = root && path.resolve(root, ...rest);
  if (!absolute || !absolute.startsWith(root + path.sep)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const mime = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".png": "image/png",
    };
    const body = await readFile(absolute);
    res.writeHead(200, {
      "Content-Type":
        mime[path.extname(absolute)] || "application/octet-stream",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ channel: "chrome", headless: true });
const rounds = Number(process.env.GLINT_RENDER_ROUNDS || 4);
const sizes = (process.env.GLINT_RENDER_SIZES || "0,70,700")
  .split(",")
  .map(Number);
const samples = [];
try {
  for (const count of sizes)
    for (let n = 0; n < rounds; n++) {
      const order = dirs.map((_, i) => i);
      if (n % 2) order.reverse();
      for (const v of order) {
        const context = await browser.newContext();
        try {
          await context.addInitScript(() => {
            window.glint = {
              rpc: () => new Promise(() => {}),
              onEvent: () => () => {},
              badge: () => {},
            };
            const field = new MutationObserver(() => {
              if (document.querySelector("#root textarea")) {
                field.disconnect();
                window.__firstEditableDOMCommit = performance.now();
              }
            });
            field.observe(document, { childList: true, subtree: true });
          });
          const page = await context.newPage();
          await page.goto(origin + "/seed");
          await page.evaluate((count) => {
            const projects = [],
              tasks = [];
            for (let i = 0; i < count; i++) {
              const cwd =
                "/private/Glint benchmark/p" + String(i).padStart(4, "0");
              const id = "w" + i;
              projects.push({
                id,
                cwd,
                displayName: "Project " + i,
                archived: false,
                isParallelMember: false,
              });
              for (let j = 0; j < 10; j++)
                tasks.push({
                  id: "t" + i + "-" + j,
                  cwd,
                  workspaceId: id,
                  hostId: "local",
                  title: "Analysis " + i + "-" + j,
                  status: "completed",
                  attentionState: "idle",
                  updatedAt: "2026-01-01T00:00:00Z",
                  parallelGroupId: null,
                });
            }
            for (const [kind, items] of [
              ["projects", projects],
              ["inbox", tasks],
            ]) {
              localStorage.setItem("glint." + kind + ".migrated", "true");
              localStorage.setItem("glint." + kind + ".hosts", '["local"]');
              localStorage.setItem(
                "glint." + kind + ".v2.local",
                JSON.stringify(items),
              );
            }
          }, count);
          await page.goto(origin + "/" + v + "/index.html", {
            waitUntil: "domcontentloaded",
          });
          const input = page.locator("#root textarea").first();
          await input.waitFor({ state: "visible" });
          await input.fill("A real draft under pending Host reads");
          assert.equal(
            await input.inputValue(),
            "A real draft under pending Host reads",
          );
          const metrics = await page.evaluate(() => ({
            commitMs: window.__firstEditableDOMCommit,
            domLoadedMs:
              performance.getEntriesByType("navigation")[0]
                .domContentLoadedEventEnd,
            rows: document.querySelectorAll(".sidebar .task-row").length,
            firstFolder:
              document.querySelector(".project-line button")?.title ?? null,
            folders: document.querySelectorAll(".project-line").length,
          }));
          assert(Number.isFinite(metrics.commitMs));
          if (count) {
            assert(metrics.rows > 0);
            assert(metrics.folders > 0);
          }
          samples.push({
            variant: dirs[v],
            round: n,
            projects: count,
            tasks: count * 10,
            ...metrics,
          });
          await writeFile(
            report,
            JSON.stringify(
              {
                method:
                  "Headless Chrome rendering actual build assets and production persisted-cache format with synthetic projects/tasks. All Host reads are held pending; timestamps are from document navigation to the first real composer DOM commit. Verifies visible editable text each time. Excludes macOS/Electron launch.",
                samples,
              },
              null,
              2,
            ) + "\n",
          );
        } finally {
          await context.close();
        }
      }
    }
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
