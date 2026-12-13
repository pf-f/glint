import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { windowsTaskToast } from "../packages/desktop/src/identity.ts";
import { revealWindow, TaskNavigation, WindowsTaskToasts, type TaskTarget } from "../packages/desktop/src/windows-toasts.ts";

async function profile(t: TestContext) {
  const data = await mkdtemp(path.join(os.tmpdir(), "glint-task-toast-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  return data;
}

function card() {
  const { id, toastXml } = windowsTaskToast({ title: "Glint", body: "private message", silent: false });
  const args = /launch="([^"]+)"/.exec(toastXml)![1].replaceAll("&amp;", "&");
  return { id, details: { type: "click", arguments: args } };
}
const first = { hostId: randomUUID(), taskId: "01M9NQ5G2EFRA610Y5FQJ8D07T", focusApproval: true };
const next = { hostId: "local", taskId: "01M9NQ5F6ANDQ56FF4KZNV5VDK", focusApproval: false };

test("older Windows cards route independently after a newer click and instance disposal", async t => {
  const data = await profile(t);
  const opened: TaskTarget[] = [];
  const toasts = new WindowsTaskToasts(data, target => opened.push(target));
  const a = card(), b = card();
  await toasts.remember(a.id, first);
  await toasts.remember(b.id, next);
  await toasts.activate(b.details);
  await toasts.click(b.id);
  await toasts.activate(a.details);
  await toasts.activate(a.details);
  assert.deepEqual(opened, [next, first]);
  const c = card();
  await toasts.remember(c.id, next);
  await toasts.click(c.id);
  await toasts.activate(c.details);
  assert.deepEqual(opened, [next, first, next]);
});

test("Windows cold activation survives restart, waits for the renderer and restores the task once", async t => {
  const data = await profile(t);
  const opened: TaskTarget[] = [];
  const nav = new TaskNavigation(target => opened.push(target));
  const a = card();
  const old = new WindowsTaskToasts(data, () => assert.fail("old process is gone"));
  await old.remember(a.id, first);
  assert.doesNotMatch(await readFile(path.join(data, "desktop-index", "toast-targets.json"), "utf8"), /private message/);
  const current = new WindowsTaskToasts(data, target => nav.select(target));
  await current.restore();
  await current.activate(a.details);
  assert.deepEqual(opened, []);
  nav.subscribe();
  nav.subscribe();
  assert.deepEqual(opened, [first]);
  nav.reset();
  nav.select(first);
  nav.select(next);
  nav.subscribe();
  assert.deepEqual(opened, [first, next]);
  const third = new WindowsTaskToasts(data, () => assert.fail("consumed card opened twice"));
  await third.restore();
  await third.activate(a.details);
});

test("Windows activation ignores foreign, failed and malformed cards and never accepts an external destination", async t => {
  const data = await profile(t);
  const opened: TaskTarget[] = [];
  const toasts = new WindowsTaskToasts(data, target => opened.push(target));
  const a = card(), other = card();
  await toasts.remember(a.id, first);
  await toasts.remember(other.id, next);
  await toasts.forget(other.id);
  for (const bad of [
    other.details, card().details, { ...a.details, type: "reply" },
    { type: "click", arguments: a.details.arguments + "&hostId=local&taskId=" + next.taskId },
    { type: "click", arguments: "type=action&tag=" + a.id },
    { type: "click", arguments: a.details.arguments + "&tag=" + other.id },
  ]) await toasts.activate(bad);
  assert.deepEqual(opened, []);
  const file = path.join(data, "desktop-index", "toast-targets.json");
  await writeFile(file, JSON.stringify([{ ...first, id: a.id, taskId: "../wrong" }]));
  const restored = new WindowsTaskToasts(data, () => assert.fail("malformed target accepted"));
  await restored.restore();
  await restored.activate(a.details);
  await toasts.activate(a.details);
  assert.deepEqual(opened, [first]);
});

test("a minimized task window restores before show and focus, a hidden window simply shows", () => {
  for (const minimized of [false, true]) {
    const actions: string[] = [];
    revealWindow({
      isMinimized: () => minimized, restore: () => actions.push("restore"),
      show: () => actions.push("show"), focus: () => actions.push("focus"),
    });
    assert.deepEqual(actions, minimized ? ["restore", "show", "focus"] : ["show", "focus"]);
  }
});

test("Windows toast routes are bounded per profile and discard obsolete or corrupted entries", async t => {
  const data = await profile(t);
  const cards = Array.from({ length: 129 }, () => card());
  const opened: TaskTarget[] = [];
  const toasts = new WindowsTaskToasts(data, target => opened.push(target));
  await Promise.all(cards.map(c => toasts.remember(c.id, first)));
  const file = path.join(data, "desktop-index", "toast-targets.json");
  assert.equal(JSON.parse(await readFile(file, "utf8")).length, 128);
  await toasts.activate(cards[0].details);
  const another = new WindowsTaskToasts(await profile(t), target => opened.push(target));
  await another.restore();
  await another.activate(cards[1].details);
  await writeFile(file, "not valid JSON");
  const restored = new WindowsTaskToasts(data, target => opened.push(target));
  await restored.restore();
  await restored.activate(cards[1].details);
  assert.deepEqual(opened, []);
  await toasts.activate(cards[1].details);
  assert.deepEqual(opened, [first]);
});
