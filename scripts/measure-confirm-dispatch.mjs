// Run with node --import tsx. A private task DB and workspace share only the
// existing Glint-managed native Codex login, as in verify-branch-relay.ts.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const [source, output, live, mode] = process.argv.slice(2);
if (!source || !output || live !== "--live" || (mode && mode !== "--free-only"))
  throw Error("Pass source-checkout, new evidence directory, --live and optionally --free-only");
const root = await realpath(source), out = resolve(output);
await mkdir(dirname(out), { recursive: true });
await mkdir(out);
const work = await realpath(await mkdtemp(join(tmpdir(), "glint-confirm-timing-")));
const cwd = join(work, "project"), data = join(work, "qa");
await mkdir(cwd);
const load = (path) => import(pathToFileURL(join(root, "packages/daemon/src", path)));
const [{ createAdapters }, { createTaskService }, {createTurnReview}, {createFiles}] = await Promise.all([
  load("providers/index.ts"), load("tasks/service.ts"), load("tasks/review-diff.ts"), load("files.ts")
]);
const fileCount = Number(process.env.GLINT_TIMING_FILES || 1);
assert(Number.isSafeInteger(fileCount) && fileCount >= 0 && fileCount <= 10000);
for (let i=0; i<fileCount; i+=50) {
  await Promise.all(Array.from({length:Math.min(50,fileCount-i)}, (_,j) =>
    writeFile(join(cwd, "example-"+String(i+j).padStart(5,"0")+".txt"), "Private timing fixture "+(i+j)+"\n")));
}
const review = createTurnReview(data);
const files = createFiles(data, async id => (await host.call("task.open",{taskId:id,limit:1})).task);
const provider = {
  ...(mode === "--free-only" ? {} : { codex: createAdapters({ dataDir: join(homedir(), ".glint") }) }),
  opencode: createAdapters({ dataDir: data }),
};
const firstText = new Map();
const host = createTaskService({ dataDir: join(data, "state"), captureReview:review.capture, discardReview:review.discard,
  beforeFirstTurn:t=>files.begin(t.taskId,t.cwd), fileChanges:id=>files.call("fs.changedFiles",{taskId:id}),
  changedFiles:async id=>(await files.call("fs.changedFiles",{taskId:id})).files.map(row=>row.path), publish(event) {
  const dispatch = event.payload?.dispatchId;
  if (dispatch && event.type === "stream.delta" && event.payload?.channel === "text" &&
      event.payload?.text && !firstText.has(dispatch)) firstText.set(dispatch, Date.parse(event.ts));
}, adapter: {
  resolveLaunch: p => provider[p.providerId].resolveLaunch(p),
  beginHandoffPriceCheck: p => provider[p.providerId].beginHandoffPriceCheck?.(p),
  open: (p,h) => provider[p.providerId].open(p,h),
}});
const db = new DatabaseSync(join(data, "state", "host.sqlite"), { readOnly: true });
const sha = value => createHash("sha256").update(value).digest("hex");
const receipt = { startedAt: new Date().toISOString(), project: cwd, taskDataDir: join(data, "state"), source: {},
  method: "Private application TaskService, native adapters, no tools approved. Timing uses the same Host event clock. Model calls only on confirmed deliveries.",
  fileCount, models: {}, steps: [], priceRequests: [], passed: false };
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  if (String(args[0]) !== "https://opencode.ai/zen/v1/models") return realFetch(...args);
  const row = { startedAt: Date.now() }; receipt.priceRequests.push(row);
  try { const r = await realFetch(...args); row.http = r.status; return r; }
  finally { row.elapsedMs = Date.now() - row.startedAt; }
};
const save = () => writeFile(join(out, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
let taskId, firstNative, firstBranch;
try {
  for (const file of [
    "providers/index.ts", "providers/rpc.ts", "providers/session.ts",
    "providers/session-codex.ts", "providers/session-acp.ts", "providers/session-antigravity.ts",
    "providers/session-opencode.ts", "providers/session-models.ts", "tasks/runner.ts",
  ])
    receipt.source[file] = sha(await readFile(join(root,"packages/daemon/src",file)));
  const providers = mode === "--free-only" ? ["opencode"] : ["codex", "opencode"];
  for (const id of providers) {
    const result = await provider[id].call("provider.listModels", { providerId: id });
    const desired = id === "codex" ? "gpt-6.2-sol" : "opencode/deepseek-v4.1-flash-free";
    const selected = result.models.find(m => m.id === desired);
    assert.ok(selected && (id !== "opencode" || selected.verifiedFree === true), "Required verified native model unavailable: " + desired);
    receipt.models[id] = selected.id;
    if (mode === "--free-only") {
      const alternate = result.models.find(m => m.id === "opencode/big-pickle" && m.verifiedFree === true);
      assert.ok(alternate, "Second explicitly free upstream unavailable");
      receipt.models.alternate = alternate.id;
    }
  }
  const route = mode === "--free-only" ? ["opencode", "opencode", "opencode"] : ["codex","opencode","codex"];
  for (const [i,id] of route.entries()) {
    const marker = "GLINT-" + randomUUID().split("-")[0];
    const prompt = "Do not use any tools. Reply with exactly this marker: " + marker;
    const step = { id, model: mode === "--free-only" && i === 1 ? receipt.models.alternate : receipt.models[id],
      mode: i === 2 ? "resume" : "new", started: Date.now() }; receipt.steps.push(step);
    if (!taskId) {
      const result = await host.call("task.create", { cwd, title: "QA handoff timing", providerId: id,
        modelId: step.model, initialPrompt: prompt, requestId: randomUUID() });
      taskId = result.task.id; step.segment = result.segment.id;
    } else {
      const preview = await host.call("handoff.preparePreview",{taskId,toProviderId:id,toModelId:step.model,branchMode:step.mode,
        ...(step.mode==="resume" ? {branchId:firstBranch} : {}),userExtraNote:prompt,requestId:randomUUID()});
      const params = { handoffId: preview.handoffDraft.id, digest: preview.digest, requestId: randomUUID() };
      step.frozenSha256 = sha(preview.handoffDraft.compiledPrompt);
      step.confirmAt = Date.now();
      const confirm = await host.call("handoff.confirm",params);
      step.confirmRpcMs = Date.now() - step.confirmAt;
      const replay = await host.call("handoff.confirm",params);
      step.segment = confirm.newSegment.id;
      assert.equal(replay.newSegment.id,step.segment);
    }
    await save();
    const deadline = Date.now() + 160_000;
    for (;;) {
      const result = await host.call("task.open", {taskId,tail:true,limit:120});
      for (const item of result.pendingApprovals) await host.call("approval.resolve",{approvalId:item.id,decision:"deny"});
      const segment = result.segments.find(s => s.id === step.segment);
      if (["completed","failed","interrupted","delivery_uncertain","status_uncertain"].includes(segment.status)) {
        step.status = segment.status;
        if (segment.status !== "completed") step.error = result.events.filter(e => e.segmentId === step.segment && /failed|rejected|uncertain/.test(e.type)).map(e=>({type:e.type,code:e.payload?.errorCode??e.payload?.code}));
        assert.equal(segment.status,"completed");
        break;
      }
      assert.ok(Date.now() < deadline,"Native QA timeout");
      await new Promise(r => setTimeout(r,150));
    }
    const events = db.prepare("SELECT type,payload,ts FROM events WHERE segmentId=? ORDER BY seq").all(step.segment);
    const one = type => { const a = events.filter(e => e.type===type); assert.equal(a.length,1,type); return {...a[0],data:JSON.parse(a[0].payload)}; };
    const message = one("user.message"), dispatch = one("delivery.dispatching"), received = one("delivery.received");
    const delivery = db.prepare("SELECT * FROM deliveries WHERE segmentId=?").all(step.segment);
    assert.equal(delivery.length,1); assert.equal(delivery[0].state,"delivered");
    assert.equal(message.data.dispatchId,delivery[0].id); assert.equal(received.data.dispatchId,delivery[0].id); assert.equal(dispatch.data.dispatchId,delivery[0].id);
    if (step.frozenSha256) assert.equal(sha(message.data.text),step.frozenSha256);
    const segment = db.prepare("SELECT branchId,vendorSessionId FROM segments WHERE id=?").get(step.segment);
    const reply = one("agent.message");
    assert.ok(segment.vendorSessionId); assert.ok(reply.data.text.includes(marker));
    if (!i) {firstNative=segment.vendorSessionId;firstBranch=segment.branchId;}
    if (i===2) {assert.equal(segment.vendorSessionId,firstNative);assert.equal(segment.branchId,firstBranch);}
    Object.assign(step,{branchId:segment.branchId,nativeIdSha256:sha(segment.vendorSessionId),dispatchCount:1,readMarker:true,
      stageMs:dispatch.data.stageMs,dispatchToReceiptMs:Date.parse(received.ts)-Date.parse(dispatch.ts),
      dispatchToFirstTextMs:firstText.has(delivery[0].id) ? firstText.get(delivery[0].id)-Date.parse(dispatch.ts) : null,
      dispatchToSavedReplyMs:Date.parse(reply.ts)-Date.parse(dispatch.ts),
      persistedToDispatchMs:Date.parse(dispatch.ts)-Date.parse(message.ts),confirmToDispatchMs:i ? Date.parse(dispatch.ts)-step.confirmAt : undefined});
    console.log(i,id,step.persistedToDispatchMs);
    await save();
  }
  receipt.passed=true;
} catch(e) {
  receipt.failure = {code:e.code??null,message:String(e.message).slice(0,240)}; process.exitCode=1;
} finally {
  await host.shutdown?.(); host.close(); db.close(); globalThis.fetch=realFetch;
  receipt.finishedAt=new Date().toISOString(); await save();
}
