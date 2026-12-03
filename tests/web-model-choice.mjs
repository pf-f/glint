import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";

export async function verifyModelChoices({ page, editor, db, vendor, errors, evidence, id, service }) {
  const before = vendor.length;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const picker = page.getByRole("combobox", { name: "Search models" });
  const capsule = button("Model and reasoning effort");
  const level = page.getByRole("combobox", { name: "Reasoning effort" });
  const draft = "保留草稿与光标";
  await editor.fill(draft);
  await capsule.click();
  await page.getByRole("option", {name:"alpha-exact"}).waitFor();
  await expect(level).toHaveCount(0);
  await picker.fill("beta");
  await expect(page.getByRole("option", { name: "beta-exact" })).toHaveAttribute("aria-selected", "false");
  await expect(capsule).toContainText("alpha-exact");
  await picker.dispatchEvent("keydown", {key:"Escape", isComposing:true});
  await expect(picker).toBeVisible();
  await picker.dispatchEvent("keydown", {key:"Enter", isComposing:true});
  await expect(capsule).toContainText("alpha-exact");
  await picker.press("Enter");
  await expect(page.getByRole("option", { name: "beta-exact" })).toHaveAttribute("aria-selected", "true");
  await level.selectOption("low");
  await expect(button("Done")).toHaveCount(0);
  await editor.click();
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(draft);
  await button("Reference file").click();
  await expect(page.locator(".compose-menu")).toBeVisible();
  await capsule.click();
  await expect(picker).toBeVisible();
  await capsule.click();
  await expect(picker).toHaveCount(0);
  await editor.fill("/");
  await editor.press("ArrowDown");
  await expect(page.locator(".compose-menu :focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("/");
  await editor.fill(draft);
  await expect(capsule).toContainText("beta-exact · low");
  await button("Discard switch").click();
  await expect(capsule).toContainText("alpha-exact");
  assert.equal(vendor.length, before);
  await capsule.click();
  await expect(picker).toHaveValue("beta");
  await expect(page.getByRole("option", { name:"beta-exact" })).toBeVisible();
  await picker.press("Enter");
  await level.selectOption("low");
  await picker.press("Escape");
  await expect(editor).toBeFocused();
  await page.reload();
  await expect(button("Discard switch")).toBeVisible();
  await expect(capsule).toContainText("beta-exact · low");
  await editor.fill("First instruction to the pending model");
  await button("Send message").click();
  await expect.poll(() => vendor.length, { timeout: 15000 }).toBe(before + 1);
  await service.waitForIdle();
  const detail = await service.call("task.open", { taskId: id });
  const changed = detail.segments.at(-1);
  assert.equal(changed.modelId, "beta-exact");
  assert.equal(changed.reasoningEffort, "low");
  assert(vendor.at(-1).prompt.includes("First instruction to the pending model"));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM handoffs WHERE taskId=? AND toSegmentId IS NOT NULL").get(id).n, 1);
  await expect(editor).toHaveValue("");
  await expect(button("Discard switch")).toHaveCount(0);
  await page.reload();
  await expect(capsule).toContainText("beta-exact · low");
  await capsule.click();
  await page.getByRole("option", { name: "alpha-exact" }).click();
  await button("Attach file").click();
  await expect(picker).toHaveCount(0);
  await editor.fill("Read the attached fixture");
  await button("Send message").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".route-summary")).toContainText("Attached files 1");
  assert.equal(vendor.length, before + 1);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(editor).toHaveValue("Read the attached fixture");
  assert.equal(vendor.length, before + 1);
  const { handoffDraft } = await service.call("handoff.preparePreview", { taskId:id,
    expectedSegmentId:changed.id, toProviderId:"codex", toModelId:"alpha-exact", branchMode:"auto",
    userExtraNote:"Independent window updated the segment", requestId:crypto.randomUUID() });
  await service.call("handoff.confirm", {handoffId:handoffDraft.id, digest:handoffDraft.digest, requestId:crypto.randomUUID()});
  await service.waitForIdle();
  await expect(page.getByText("Segment changed; choose again", {exact:true})).toBeVisible();
  await expect(button("Send message")).toBeDisabled();
  assert.equal(await editor.inputValue(), "Read the attached fixture");
  await button("Discard switch").click();
  await expect(button("Send message")).toBeEnabled();
  assert.deepEqual(errors, []);
  const result = { passed: true, route: "isolated production task service, deterministic provider",
    checks: ["Filtering or composing Enter did not select; composing Escape kept the panel open",
      "Clicking the editor closed the model panel, focused the first click and preserved the draft",
      "Fixed-effort control hidden; file and model menus switched on the first click; slash menu supported ArrowDown and Escape",
      "Keyboard selected an exact model and preserved query",
      "Cancelling the pending choice made zero dispatches", "Same-provider switch submitted the user's words exactly once with low effort",
      "Unsent model-only choice and completed segment persisted across reload",
      "A concurrent segment change kept the user’s draft and blocked stale model selection", "Attached material required full review, with cancellation retaining the draft"] };
  if (evidence) await writeFile(join(evidence, "model-choice.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(result);
}
