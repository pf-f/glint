import { strict as assert } from "node:assert";
import { test } from "node:test";
import { curateChatHistory, unpackChatHistory } from "../packages/core/src/activity-curator.ts";

const user = (text: string) => ({ type: "user.message", payload: { text } });
const reply = (text: string) => ({ type: "agent.message", payload: { text } });

test("long conversations preserve the original request and recent user corrections in order", () => {
  const summary = curateChatHistory([
    reply("latest answer"), user("new request"),
    reply("💡<&>".repeat(35_000)),
    { type: "approval.resolved", payload: { decision: "answered", answerText: "updated boundary" } },
    user("earlier correction"), reply("very old result"),
    user("important first instruction"),
  ]);
  assert.ok(summary.length <= 100_000);
  assert.match(summary, /important first instruction[\s\S]*earlier correction[\s\S]*updated boundary[\s\S]*new request[\s\S]*latest answer/);
  assert.doesNotMatch(summary, /very old result/);
});

test("truncation bounds XML after encoding, including massive opening and closing turns", () => {
  const long = "💡<>&".repeat(60_000);
  const summary = curateChatHistory([
    reply("latest " + long + " end"), user("approved " + long + " boundary"),
    user("initial " + long + " requirement"),
  ]);
  assert.ok(summary.length <= 100_000);
  assert.ok(summary.length >= 99_900);
  assert.match(summary, /initial [\s\S]* requirement[\s\S]*approved [\s\S]* boundary[\s\S]*latest [\s\S]* end/);
  assert.doesNotMatch(summary, /�|&(?!amp;|gt;|lt;)/);
});

test("history never claims old attachments arrived, even across repeated forks", () => {
  const prompt = { type: "user.message", payload: {
    text: "see original attachment", attachments: [{ path: "upload:secret", bytesBase64: "abcdef" }],
  } };
  const frozen = curateChatHistory([reply("already seen"), prompt]);
  const summary = curateChatHistory([prompt, { type: "source.history", payload: { text: unpackChatHistory(frozen) } }]);
  assert.equal(summary.split("以本次实际收到的附件为准").length, 2);
  assert.doesNotMatch(summary, /upload:secret|abcdef/);
});
