import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";

export async function measureModelFeedback({ page, editor, db, vendor, errors, id, evidence, viewportWidth }) {
  const installed = process.env.GLINT_QA_APP, renderer = process.env.GLINT_RENDERER_DIR;
  assert(installed && renderer && evidence, "Use a signed bundle, its extracted web directory, and a receipt directory");
  const asar = await readFile(join(installed, "Contents/Resources/app.asar"));
  const index = JSON.parse(asar.subarray(16, 16 + asar.readUInt32LE(12)));
  const bytesStart = 8 + asar.readUInt32LE(4);
  const sha = (input) => createHash("sha256").update(input).digest("hex");
  const assets = await readdir(join(renderer, "assets"));
  const matchedAssets = {};
  for (const name of ["index.html", ...assets.filter(n => /^index-.*\.(js|css)$/.test(n)).map(n => "assets/" + n)]) {
    const item = name.split("/").reduce((asset, part) => asset.files[part], index.files.web);
    const start = bytesStart + Number(item.offset);
    const digest = sha(await readFile(join(renderer, name)));
    assert.equal(sha(asar.subarray(start, start + item.size)), digest);
    matchedAssets[name] = digest;
  }
  assert(Object.keys(matchedAssets).length >= 3);

  const btn = (name) => page.getByRole("button", { name, exact:true });
  const deliveries = () => db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE taskId=?").get(id).n;
  const initial = deliveries(), before = vendor.length, draft = "Keep these unsent notes.";
  await editor.fill(draft);
  const permission = btn("Workspace access");
  await expect(permission).toBeVisible();
  const bounds = await permission.boundingBox();
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewportWidth);
  await permission.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name:"Target permissions" })).toHaveValue("workspace_auto");
  await dialog.getByRole("button", {name:"Cancel",exact:true}).click();
  await expect(editor).toHaveValue(draft);
  const oldTitle = "Carbon review fixture", title = "Reviewed local model choices";
  await btn("Rename task · " + oldTitle).click();
  const titleInput = page.getByRole("textbox", { name:"Task name" });
  await titleInput.fill("Discarded title");
  await titleInput.press("Escape");
  await expect(page.getByRole("heading", {name:oldTitle,exact:true})).toBeVisible();
  await btn("Rename task · " + oldTitle).click();
  await titleInput.fill(title);
  await titleInput.press("Enter");
  await expect(page.getByRole("heading", {name:title,exact:true})).toBeVisible();
  assert.equal(db.prepare("SELECT title FROM tasks WHERE id=?").get(id).title, title);
  await page.reload();
  await expect(editor).toHaveValue(draft);
  await expect(permission).toBeVisible();
  await expect(page.getByRole("heading", {name:title,exact:true})).toBeVisible();
  await btn("Model and reasoning effort").click();
  await page.getByRole("option", {name:"beta-exact",exact:true}).waitFor();
  await page.evaluate(() => {
    const samples = window.__localModelFeedback = [];
    document.addEventListener("click", event => {
      const row = event.target.closest('[role="option"][data-model-id]');
      if (!row) return;
      const start = event.timeStamp, model = row.dataset.modelId;
      let frames = 0;
      const frame = () => {
        frames++;
        const label = document.querySelector(".model-capsule");
        if (label?.offsetWidth && row.getAttribute("aria-selected") === "true" && label.textContent.includes(model)) {
          samples.push({model, elapsedMs:Number((performance.now() - start).toFixed(3)), frames, trusted:event.isTrusted});
        } else if (frames < 120) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    }, {capture:true});
  });
  for (let i=0; i<60; i++) {
    const model = i % 2 ? "alpha-exact" : "beta-exact";
    await page.getByRole("option", {name:model,exact:true}).click();
    await page.waitForFunction(n => window.__localModelFeedback.length >= n, i + 1, { timeout:4000 });
  }
  const samples = await page.evaluate(() => window.__localModelFeedback);
  const sorted = samples.map(s => s.elapsedMs).sort((a,b)=>a-b);
  const p = q => sorted[Math.ceil(sorted.length*q)-1];
  const pass = p(.95) <= 150;
  assert(samples.every(s => s.trusted));
  assert.equal(vendor.length, before);
  assert.equal(deliveries(), initial);
  assert.deepEqual(errors, []);
  await editor.click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(draft);
  const result = { pass, n:samples.length, localFeedbackP50Ms:p(.5),localFeedbackP95Ms:p(.95),maxMs:sorted.at(-1),
    firstFrame:samples.filter(s=>s.frames===1).length, thresholdMs:150, percentile:"nearest rank",
    scope:"Already-loaded model catalog. Trusted browser click timestamp through first requestAnimationFrame with updated option selection and visible composer label. No OS input latency, compositor presentation, provider or network time.",
    renderer:"Headless Chromium, " + page.context().browser().version(), viewportWidth,
    installedAsarSha256:sha(asar), matchedAssets, extraDeliveries:deliveries()-initial,
    permission:"Visible button inside viewport; opened current workspace_auto setting; cancel retained editor draft",
    titleAndDraft:"Cancelled rename preserved accessible heading; saved rename persisted in SQLite and on reload with original unsent draft",
    samples };
  await writeFile(join(evidence, "model-feedback.json"), JSON.stringify(result,null,2) + "\n");
  console.log(JSON.stringify({ pass, n:samples.length, p50:p(.5), p95:p(.95), max:sorted.at(-1) }));
  assert(pass);
}
