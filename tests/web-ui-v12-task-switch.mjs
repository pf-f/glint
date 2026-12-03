import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, loadavg, platform } from "node:os";
import { join } from "node:path";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function verifyRenderer(page, root) {
  const dir = process.env.GLINT_RENDERER_DIR;
  const archive = process.env.GLINT_SWITCH_ASAR;
  assert.ok(dir && archive, "Set GLINT_RENDERER_DIR and GLINT_SWITCH_ASAR to the release renderer and installed app.asar");
  const pnpm = join(root, "node_modules/.pnpm");
  const library = (await readdir(pnpm)).find((name) => name.startsWith("@electron+asar@"));
  const asar = createRequire(import.meta.url)(join(pnpm, library, "node_modules/@electron/asar"));
  const requests = await page.evaluate(() => performance.getEntriesByType("resource")
    .filter((entry) => new URL(entry.name).origin === location.origin)
    .map((entry) => ({ path: new URL(entry.name).pathname.slice(1), status: entry.responseStatus })));
  const resources = [];
  for (const { path, status } of requests) {
    if (path === "favicon.ico" && status === 404) continue;
    assert.ok(status === 200 || status === 304, "Unexpected response " + status + " for " + path);
    resources.push(path);
  }
  const verified = [];
  for (const path of new Set(["index.html", ...resources])) {
    const bytes = await readFile(join(dir, path));
    assert.ok(bytes.equals(asar.extractFile(archive, "web/" + path)), "Packaged renderer differs: " + path);
    verified.push({ path, sha256: sha256(bytes) });
  }
  return { appVersion: JSON.parse(asar.extractFile(archive, "package.json")).version,
    asarSha256: sha256(await readFile(archive)), resources: verified };
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.50) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

export async function measureTaskSwitch({ page, editor, db, vendor, evidence, errors, root }) {
  assert.ok(evidence, "Provide a new evidence directory for the switch-only run");
  const startTime = new Date().toISOString();
  const loadStart = loadavg();
  const rows = db.prepare(`SELECT t.id, t.title, (
    SELECT json_extract(e.payload,'$.text') FROM events e
     WHERE e.taskId=t.id AND e.type='user.message' ORDER BY e.seq DESC LIMIT 1
    ) AS marker FROM tasks t ORDER BY t.id`).all();
  assert.equal(rows.length, 12);
  assert.equal(new Set(rows.map((row) => row.marker)).size, rows.length);
  const counts = () => ({
    adapterSends: vendor.length,
    deliveryRows: db.prepare("SELECT COUNT(*) AS n FROM deliveries").get().n,
    dispatchEvents: db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='delivery.dispatching'").get().n,
  });
  const before = counts();
  const sidebar = page.locator(".inbox-body");
  const taskButton = (row) => sidebar.getByText(row.title, { exact: true }).locator("..").locator("..");
  const targetMessage = (row) => page.locator(".message.user .message-content").getByText(row.marker, { exact: true });
  const drafts = new Map();

  for (const row of rows) {
    const button = taskButton(row);
    assert.ok(await button.evaluate((el) => el.matches("button.task-row")));
    await button.click();
    await targetMessage(row).waitFor({ state: "visible" });
    const draft = "Unsent private draft for " + row.id;
    await editor.fill(draft);
    assert.equal(await editor.inputValue(), draft);
    drafts.set(row.id, draft);
  }
  const samples = [];
  let previous = rows.at(-1);
  for (let pass = 0; pass < 2; pass++) {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[(index * 5 + pass * 2) % rows.length];
      const draft = drafts.get(row.id);
      assert.notEqual(previous.id, row.id);
      await page.evaluate(({ title, marker, previousMarker, draft }) => {
        const measure = window.__switchSample = {};
        const check = () => {
          const field = document.querySelector('textarea[aria-label="Task message"]');
          const visible = [...document.querySelectorAll(".message.user .message-content p")]
            .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility === "visible")
            .map((el) => el.textContent);
          if (visible.includes(marker) && !visible.includes(previousMarker)) {
            measure.message ??= performance.now();
            if (field && !field.disabled && !field.readOnly && field.value === draft) {
              measure.restored = performance.now();
              return;
            }
          }
          requestAnimationFrame(check);
        };
        const begin = (event) => {
          const button = event.target.closest(".inbox-body button.task-row");
          if (button?.querySelector("strong")?.textContent !== title || !event.isTrusted) return;
          document.removeEventListener("click", begin, true);
          measure.click = performance.now();
          requestAnimationFrame(check);
        };
        document.addEventListener("click", begin, true);
      }, { title: row.title, marker: row.marker, previousMarker: previous.marker, draft });
      await taskButton(row).click();
      await page.waitForFunction(() => Number.isFinite(window.__switchSample?.restored));
      assert.equal(await editor.inputValue(), draft);
      await editor.press("End");
      await editor.press("x");
      const expected = draft + "x";
      const timings = await page.evaluate((expected) => new Promise((resolve) => requestAnimationFrame(() => {
        const { click, message, restored } = window.__switchSample;
        const field = document.querySelector('textarea[aria-label="Task message"]');
        resolve({ messageMs: message - click, restoredMs: restored - click,
          inputReadbackMs: performance.now() - click, accepted: field?.value === expected });
      })), expected);
      assert.equal(timings.accepted, true);
      drafts.set(row.id, expected);
      samples.push({ from: previous.id, to: row.id, title: row.title, marker: row.marker, ...timings });
      previous = row;
    }
  }
  for (const row of rows) {
    await taskButton(row).click();
    await targetMessage(row).waitFor({ state: "visible" });
    assert.equal(await editor.inputValue(), drafts.get(row.id));
  }
  const after = counts();
  assert.deepEqual(after, before);
  assert.deepEqual(errors, []);
  const summary = Object.fromEntries(["messageMs", "restoredMs", "inputReadbackMs"]
    .map((key) => [key, summarize(samples.map((s) => s[key]))]));
  const result = {
    passed: true, startTime, finishedAt: new Date().toISOString(),
    method: "Headless Chrome; trusted click on the real sidebar task row. A renderer animation frame observed the destination task's unique SQLite user message and absence of the previous one, then its exact unsent draft. Playwright pressed End and x and the following frame read the changed draft. Readback includes controller round trips. Each task was revisited independently to check its final draft.",
    scope: "Production renderer verified byte-for-byte against installed app.asar; real task domain and SQLite, controlled offline provider. Warm task switching in one running window. No SSH, provider network, Electron app launch, or physical compositor timing.",
    platform: platform(), arch: arch(), chrome: page.context().browser().version(), loadStart, loadEnd: loadavg(),
    renderer: await verifyRenderer(page, root), tasks: rows.length, switches: samples.length,
    before, after, finalDraftsVerified: drafts.size, summary, samples,
  };
  assert.equal(result.renderer.appVersion, "1.2.0");
  await writeFile(join(evidence, "mac-task-switch.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ summary, before, after, tasks: rows.length }));
}
