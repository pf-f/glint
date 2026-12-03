import assert from "node:assert/strict";
import { test } from "node:test";
import {
  historyStep,
  mergeHistory,
} from "../packages/web/src/promptHistory.ts";
const base = {
  active: false,
  text: "",
  selected: false,
  composing: false,
  modifiers: false,
  menu: null,
};
test("prompt recall preserves IME, selection, normal multiline editing and existing shortcuts", () => {
  assert.equal(historyStep({ ...base, key: "ArrowUp" }), "older");
  for (const change of [
    { composing: true },
    { modifiers: true },
    { menu: "files" },
    { selected: true },
    { text: "a\nb" },
  ])
    assert.equal(historyStep({ ...base, ...change, key: "ArrowUp" }), null);
  assert.equal(historyStep({ ...base, key: "ArrowDown" }), null);
  assert.equal(
    historyStep({ ...base, active: true, key: "ArrowDown" }),
    "newer",
  );
  assert.equal(
    historyStep({ ...base, active: true, key: "Escape" }),
    "restore",
  );
});
test("paging deduplicates event identity while allowing intentional repeated text", () => {
  const first = { id: "a", text: "same" },
    second = { id: "b", text: "same" };
  assert.deepEqual(
    mergeHistory([first], [first, second, { id: "zero", text: "" }]),
    [first, second],
  );
});
