import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error The untyped browser module is exercised directly.
import { draftKey, flushDrafts, moveUnboundDraft, readDraft, writeDraft } from "../packages/web/src/viewState.js";

test("review source lookups survive formatting and are pruned when the editable citation is removed", t => {
  t.mock.method(globalThis, "setTimeout", () => 0);
  const key = draftKey("local", "task-with-review", "");
  const a = { short: "— Reviewer [#1]", full: "— Reviewer\nSource event-A" };
  const b = { short: "— Reviewer [#12]", full: "— Reviewer\nSource event-B" };
  const retained = { attachments: ["source.txt"] };
  writeDraft(key, { ...retained, text: a.full + "\n" + b.short, reviewSources: [a,b] });
  assert.deepEqual(readDraft(key).reviewSources, [a,b]);
  writeDraft(key, { ...readDraft(key), text: "Edited text\n" + b.short });
  assert.deepEqual(readDraft(key).reviewSources, [b]);
  writeDraft(key, { ...readDraft(key), text: "" });
  assert.deepEqual(readDraft(key), { ...retained, text: "" });
  writeDraft(key, {});
});

test("changing a new task's folder never clears its only up-to-date draft", (t) => {
  const saved = new Map<string, string>();
  let refused = "";
  t.mock.method(globalThis, "setTimeout", () => 0);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key === refused) throw new Error("storage write refused");
      saved.set(key, value);
    },
    removeItem: (key: string) => saved.delete(key),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  const [a, b, c, d] = ["/a", "/b", "/c", "/d"].map((path) => draftKey("local", null, path));
  writeDraft(a, { text: "old" });
  flushDrafts();
  writeDraft(a, { text: "latest unsent" });
  writeDraft(b, { text: "" });
  assert.equal(moveUnboundDraft(a, b), true);
  assert.equal(saved.get(b), JSON.stringify({ text: "latest unsent" }));
  assert.deepEqual(readDraft(a), {});
  assert.equal(moveUnboundDraft(b, c), true);
  flushDrafts();
  assert.deepEqual(readDraft(c), { text: "latest unsent" });
  assert.deepEqual(readDraft(b), {});

  writeDraft(a, { text: "directory A already has a draft" });
  assert.equal(moveUnboundDraft(c, a), false);
  assert.equal(readDraft(a).text, "directory A already has a draft");
  assert.equal(readDraft(c).text, "latest unsent");
  assert.equal(moveUnboundDraft(c, c), false);

  for (const context of [{ attachments: ["/c/data.csv"] }, { reference: { id: "task" } }, { nextModel: { id: "model" } }]) {
    const draft = { text: "directory-bound draft", ...context };
    writeDraft(c, draft);
    assert.equal(moveUnboundDraft(c, d), false);
    assert.deepEqual(readDraft(c), draft);
    assert.deepEqual(readDraft(d), {});
  }
  writeDraft(c, { text: "keep on storage failure" });
  refused = d;
  assert.equal(moveUnboundDraft(c, d), false);
  flushDrafts();
  assert.deepEqual(readDraft(c), { text: "keep on storage failure" });
  assert.deepEqual(readDraft(d), {});
});
