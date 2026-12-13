import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { officialFreeModels, pricingUrl } from "../packages/daemon/src/providers/free.ts";
import { session } from "../packages/daemon/src/providers/session.ts";

const entry = (price = 0, id = "qa-free") =>
  ({ id, cost: { text: { input: { price }, output: { price: 0 } } } });
const modelId = "opencode/qa-free";
const blocked = { code: "ERR_FREE_MODEL_UNCONFIRMED", delivery: "not_sent" };
const good = () => Response.json({ data: [entry()] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  return { resolve, promise };
}

test("an interrupted price response body can be reread once from the same official endpoint", async () => {
  let reads = 0;
  const prices = await officialFreeModels(async (url, options) => {
    assert.equal(url, pricingUrl);
    assert.equal(options?.redirect, "error");
    assert.equal(options?.cache, "no-store");
    if (++reads === 1) return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
        controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
      },
    }));
    return good();
  });
  assert.equal(reads, 2);
  assert.ok(prices.has(modelId));
});

test("a duplicate, conflicting official price invalidates only that model in either order", async () => {
  for (const pair of [[entry(0), entry(1)], [entry(1), entry(0)], [entry(0), { id: "qa-free" }]]) {
    const prices = await officialFreeModels(async () =>
      Response.json({ data: [...pair, entry(0, "another-free")] }));
    assert.deepEqual([...prices], ["opencode/another-free"]);
  }
});

test("repeated body timeouts, malformed JSON and unauthorized responses all fail closed", async () => {
  for (const [response, expected] of [
    [() => new Response(new ReadableStream({ start(controller) {controller.error(new DOMException("aborted", "TimeoutError"));} })), 2],
    [() => new Response('{"data":['), 1],
    [() => Response.json({ data: [entry()] }, { status: 206 }), 1],
    [() => Response.json({ data: [null, entry()] }), 1],
    [() => Response.json({ error: "unavailable" }), 1],
    [() => new Response(null, { status: 401 }), 1],
  ] as const) {
    let reads = 0;
    await assert.rejects(officialFreeModels(async () => { reads++; return response(); }), blocked);
    assert.equal(reads, expected);
  }
});

test("stopping either OpenCode launch during pricing leaves a shared read without starting a child", { timeout: 15_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "glint-pricing-stop-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const stages: string[] = [];
  const reading = deferred();
  const gate = deferred();
  let reads = 0;
  globalThis.fetch = async () => { reads++; reading.resolve(); await gate.promise; return good(); };
  const controller = new AbortController();
  const opens = [undefined, "personal"].map(openCodeHistory =>
    session(cwd, { cwd, binaryPath: join(cwd, "should-not-start"), providerId: "opencode", modelId, openCodeHistory },
      { signal: controller.signal, onStartupStage: stage => stages.push(stage) }));
  const stopped = Promise.all(opens.map(p => p.catch(error => error.code)));
  try {
    await reading.promise;
    const shared = officialFreeModels();
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort();
    const result = await Promise.race([stopped, sleep(1000, "timed out", { ref: false })]);
    assert.deepEqual(result, ["ERR_CANCELLED", "ERR_CANCELLED"]);
    assert.deepEqual(stages, ["pricing", "pricing"]);
    gate.resolve();
    assert.ok((await shared).has(modelId));
    assert.equal(reads, 1);
  } finally { gate.resolve(); await stopped; }
});

test("stopping a price check sends no prompt and retrying a later GET only sends one prompt", { timeout: 20_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "glint-pricing-dispatch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  await writeFile(join(cwd, "acp"), `
    require("node:readline").createInterface({input:process.stdin}).on("line", row => {
      const {method,id} = JSON.parse(row);
      require("node:fs").appendFileSync("calls",method+"\\n");
      if (id == null) return;
      const result = method==="initialize" ? {protocolVersion:1,agentInfo:{name:"OpenCode"}} :
        method==="session/new" ? {sessionId:"demo",models:{currentModelId:"${modelId}", availableModels:[{modelId:"${modelId}"}]}} :
        method==="session/prompt" ? {stopReason:"end_turn"} : {modelId:"${modelId}"};
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    });
  `);
  globalThis.fetch = async () => good();
  const live = await session(cwd, { cwd, providerId: "opencode", modelId, binaryPath: process.execPath });
  const reading = deferred();
  const gate = deferred();
  try {
    globalThis.fetch = async () => { reading.resolve(); await gate.promise; return good(); };
    const stopped = live.send("Never send this").catch(error => error.code);
    try {
      await reading.promise;
      await live.interrupt();
      assert.equal(await Promise.race([stopped, sleep(1000, "timed out", { ref: false })]), "ERR_CANCELLED");
    } finally { gate.resolve(); await stopped; }
    let reads = 0;
    globalThis.fetch = async () => {
      if (++reads === 1) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
      return good();
    };
    assert.equal((await live.send("Send this once")).status, "completed");
    assert.equal(reads, 2);
    const methods = (await readFile(join(cwd, "calls"), "utf8")).split("\n");
    assert.equal(methods.filter(m => m === "session/prompt").length, 1);
    assert.ok(!methods.includes("session/cancel"));
  } finally { await live.close(); }
});
