import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkedTurnOptions, codexTiers, codexTurnParameters } from "../packages/daemon/src/providers/codex-turn.ts";
import { session } from "../packages/daemon/src/providers/session.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";

const launch = { providerId: "codex", modelId: "sample" };
const options = { modelId: "sample", serviceTier: "priority", plan: true } as const;
const unavailable = { code: "ERR_TURN_OPTION_UNAVAILABLE" };

test("turn options are bound to the selected Codex model and cannot change permission or steering", () => {
  assert.deepEqual(checkedTurnOptions(undefined, launch), {});
  assert.deepEqual(checkedTurnOptions(options, launch), { turnOptions: options });
  assert.throws(() => checkedTurnOptions(options, launch, true), { code: "ERR_TURN_OPTION_STEER" });
  for (const providerId of ["opencode", "antigravity"])
    assert.throws(() => checkedTurnOptions(options, { ...launch, providerId }), unavailable);
  for (const wrong of [null, {}, false, { ...options, plan: "no" }, { ...options, permissionMode: "full_access" },
    { ...options, serviceTier: "fast\n" }, { ...options, modelId: "other" }])
    assert.throws(() => checkedTurnOptions(wrong, launch), unavailable);
});

test("only catalog tiers are valid and a normal turn explicitly exits plan mode", () => {
  const row = { id: "priority", name: "Fast" };
  const serviceTiers = codexTiers([null, "fast", row, row, { id: "default", name: "default" }, { id: "x" }]);
  assert.deepEqual(serviceTiers, [row]);
  const model = { id: "sample", supportsPlan: true, serviceTiers };
  assert.throws(() => codexTurnParameters({ ...model, supportsPlan: false }, "high", options), unavailable);
  assert.throws(() => codexTurnParameters({ ...model, serviceTiers: [] }, "high", options), unavailable);
  assert.deepEqual(codexTurnParameters(model, "high", options), {
    serviceTierForTurn: "priority",
    collaborationMode: { mode: "plan", settings: { model: model.id, reasoning_effort: "high", developer_instructions: null } },
  });
  assert.deepEqual(codexTurnParameters(model, "high"), {
    collaborationMode: { mode: "default", settings: { model: model.id, reasoning_effort: "high", developer_instructions: null } },
  });
  assert.deepEqual(codexTurnParameters({ id: "older-client" }), {});
});

test("task creation, follow-up and model changes each honor only their own turn controls", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-turn-controls-")));
  const received: unknown[] = [];
  const service = createTaskService({
    dataDir: join(root, "host"),
    adapter: {
      async open(p) {
        const vendorSessionId = p.vendorSessionId || "test-" + p.modelId;
        return {
          vendorSessionId, loadSession: true,
          async send(_prompt, _files, selection) {
            received.push(selection);
            return { status: "completed", vendorSessionId, text: "fixture" };
          },
          async interrupt() {}, async close() {},
        };
      },
    },
  });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true }); });
  const { task } = await service.call("task.create", { cwd: root, ...launch, initialPrompt: "first", turnOptions: options });
  await service.waitForIdle();
  const next = { taskId: task.id, expectedSegmentId: task.activeSegmentId };
  await service.call("task.sendPrompt", { ...next, prompt: "normal" });
  await service.waitForIdle();
  await assert.rejects(service.call("task.sendPrompt", {
    ...next, prompt: "wrong provider", target: { providerId: "antigravity", modelId: "sample" }, turnOptions: options,
  }), unavailable);
  await service.call("task.sendPrompt", { ...next, prompt: "second", turnOptions: options });
  await service.waitForIdle();
  const changed = { ...options, modelId: "changed" };
  await service.call("task.sendPrompt", {
    ...next, prompt: "other model", target: { providerId: "codex", modelId: changed.modelId }, turnOptions: changed,
  });
  await service.waitForIdle();
  assert.deepEqual(received, [options, undefined, options, changed]);
  const detail = await service.call("task.open", { taskId: task.id });
  assert.equal(detail.segments.length, 2);
  assert.deepEqual(detail.events.filter((e: any) => e.type === "user.message").map((e: any) => e.payload.turnOptions), received);
});

test("Codex wire sends the selected tier once and renders the completed plan without running it", {
  skip: process.platform === "win32",
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-turn-wire-")));
  const cli = join(root, "fixture");
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(cli, `#!${process.execPath}
const fs = require("node:fs");
const push = data => console.log(JSON.stringify(data));
let n=0;
require("node:readline").createInterface({input:process.stdin}).on("line", row=>{
  const {method, id, params} = JSON.parse(row);
  if (id === undefined) return;
  if (method === "turn/start") {
    const turnId="turn-"+(++n), threadId="thread";
    fs.appendFileSync("sent", JSON.stringify(params)+"\\n");
    push({id,result:{turn:{id:turnId}}});
    push({method:"turn/started",params:{turn:{id:turnId}}});
    const item={id:"p",type:"plan",text:"## Test plan"};
    push({method:"item/completed",params:{threadId,turnId:"other",item:{...item,text:"stale"}}});
    if (n===1) push({method:"item/completed",params:{threadId,turnId,item}});
    else push({method:"item/agentMessage/delta",params:{threadId,turnId,delta:"normal"}});
    push({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed"}}});
    return;
  }
  const result = method==="account/read" ? {account:{type:"chatgpt"}} :
    method==="model/list" ? {data:[{model:"sample",serviceTiers:[{id:"priority",name:"Fast"}]}]} :
    method==="collaborationMode/list" ? {data:[{mode:"plan"},{mode:"default"}]} :
    method==="thread/start" ? {model:"sample",thread:{id:"thread"}} : {};
  push({id,result});
});`, { mode: 0o700 });
  const handle = await session(root, { ...launch, cwd: root, binaryPath: cli, permissionMode: "workspace_auto" });
  try {
    assert.equal(handle.offeredModels[0].supportsPlan, true);
    await assert.rejects(handle.send("unavailable", [], { ...options, serviceTier: "other" }), unavailable);
    assert.equal((await handle.send("plan", [], options)).text, "## Test plan");
    assert.equal((await handle.send("follow up")).text, "normal");
    const requests = (await readFile(join(root, "sent"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
    assert.equal(requests.length, 2);
    assert.equal(requests[0].serviceTierForTurn, "priority");
    assert.equal(requests[0].collaborationMode.mode, "plan");
    assert.equal(requests[1].serviceTierForTurn, undefined);
    assert.equal(requests[1].collaborationMode.mode, "default");
    assert(requests.every(row => !row.serviceTier && !row.sandboxPolicy && !row.approvalPolicy));
  } finally { await handle.close(); }
});
