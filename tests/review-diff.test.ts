import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTurnReview } from "../packages/daemon/src/tasks/review-diff.ts";

test("a turn review freezes one dispatch and excludes locked and credential files", async () => {
  const root = await mkdtemp(join(tmpdir(), "glint-review-test-"));
  try {
    const cwd = join(root, "project");
    const locked = join(cwd, "raw");
    await mkdir(locked, { recursive: true });
    const input = { taskId: "source", dispatchId: "round", cwd, protectedPaths: [locked] };
    const review = createTurnReview(join(root, "host"));
    await writeFile(join(cwd, "sample.txt"), "previous line\n");
    await review.capture("before", input);
    await writeFile(join(locked, "sample.txt"), "private sample");
    await writeFile(join(cwd, ".env"), "private secret");
    await writeFile(join(cwd, "sample.txt"), "updated line\n");
    await review.capture("after", input);
    const frozen = await review.freeze(input);
    assert.match(frozen.text, /-previous line\n\+updated line/);
    assert.doesNotMatch(frozen.text, /private|raw\/sample|\.env/);
    await writeFile(join(cwd, "sample.txt"), "edited later\n");
    assert.deepEqual(await review.freeze(input), frozen);
    await assert.rejects(review.freeze({ ...input, dispatchId: "other" }), { code: "ERR_REVIEW_SCOPE" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("frozen messages bound UTF-8 bytes including truncation and retain both content digests", async () => {
  const { boundedReview } = await import("../packages/daemon/src/tasks/review-diff.ts");
  const { compileFrozenReviewPrompt } = await import("../packages/daemon/src/tasks/parallel.ts");
  const { digest } = await import("../packages/core/src/handoff.ts");
  const source = "标记🗂️\n".repeat(12000);
  const sent = boundedReview(source);
  assert.ok(sent.truncated);
  assert.ok(Buffer.byteLength(sent.text) <= 96 * 1024);
  assert.equal(sent.bytes, Buffer.byteLength(sent.text));
  assert.equal(sent.sourceDigest, digest(source));
  assert.equal(sent.digest, digest(sent.text));
  assert.doesNotMatch(sent.text, /\uFFFD/);
  assert.ok(compileFrozenReviewPrompt("审阅", {...sent,deliveryMode:"inline"}).endsWith(sent.text));
  assert.equal(compileFrozenReviewPrompt("审阅",sent).includes(sent.text),false);
});

test("read-only observation hashes same-length external edits, protects material, and does not replace the writable diff", async t => {
  const { utimes, readFile, stat, unlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(),"glint-read-observe-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cwd = join(root,"project"), data = join(root,"host"), lock = join(cwd,"private");
  await mkdir(lock,{recursive:true});
  const review = createTurnReview(data);
  const input = {taskId:"task",dispatchId:"writer",cwd,protectedPaths:[lock]};
  const file = join(cwd,"records.csv"), missing = join(cwd,"removed.txt");
  await writeFile(file,"A,1\n");
  await writeFile(missing,"remove");
  await writeFile(join(lock,"sensitive-path.txt"),"sensitive");
  await writeFile(join(cwd,".env"),"sensitive");
  await review.capture("before",input);
  await writeFile(file,"A,2\n");
  await review.capture("after",input);
  const frozen = await review.freeze(input);
  const ro = {...input,dispatchId:"reader",readOnly:true};
  const ts = 1750000000;
  await utimes(file,ts,ts);
  const before = await review.capture("before",ro);
  assert.ok(before.observation.files["records.csv"].hash);
  assert.equal((await stat(file)).mtimeMs,ts*1000);
  const raw = JSON.parse(await readFile(join(data,"review-turns/task-reader.before.json"),"utf8"));
  assert.deepEqual(raw.bodies,{});
  assert.doesNotMatch(JSON.stringify(raw), /sensitive-path|\.env/);
  await writeFile(file,"B,3\n"); await utimes(file,ts,ts);
  await unlink(missing);
  const after = await review.capture("after",ro);
  assert.deepEqual(after.changes?.map(x => [x.path,x.kind]),[["records.csv","modified"],["removed.txt","deleted"]]);
  assert.deepEqual(await review.freeze(input),frozen);
  await assert.rejects(review.freeze({...input,protectedPaths:[...input.protectedPaths, file]}),{code:"ERR_REVIEW_SCOPE"});
});

test("observations distinguish metadata, excluded links and unvisited paths in partial inventories", async t => {
  const { link, symlink } = await import("node:fs/promises");
  const { observeWorkspace, observationChanges, materialScope } = await import("../packages/daemon/src/tasks/file-observation.ts");
  const root = await mkdtemp(join(tmpdir(),"glint-coverage-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cwd = join(root,"project"); await mkdir(cwd);
  await writeFile(join(cwd,"a.txt"),"existing");
  await writeFile(join(cwd,"z.txt"),"selected");
  await writeFile(join(cwd,"large.txt"),"x".repeat(129*1024));
  await writeFile(join(root,"sensitive"),"private");
  await link(join(root,"sensitive"),join(cwd,"linked.txt"));
  if (process.platform === "win32") await symlink(root,join(cwd,"alias.txt"),"junction");
  else await symlink(join(root,"sensitive"),join(cwd,"alias.txt"));
  const full=(await observeWorkspace({cwd})).observation;
  assert.equal(full.files["large.txt"].hash,undefined);
  assert.ok(full.omitted.includes("linked.txt") && full.omitted.includes("alias.txt"));
  const partial=(await observeWorkspace({cwd,entryLimit:1,priority:["z.txt"],previousPaths:Object.keys(full.files)})).observation;
  assert.ok(partial.partial && partial.files["z.txt"].hash);
  assert.deepEqual(observationChanges(full,partial,materialScope(cwd)),[]);
  const protectedRoot=await observeWorkspace({cwd,protectedPaths:[root]});
  assert.deepEqual(Object.keys(protectedRoot.observation.files),[]);
});

test("previous-version projects show uncertainty until their first Host observation", async t => {
  const { openStore } = await import("../packages/daemon/src/tasks/store.ts");
  const { handoffObservation } = await import("../packages/daemon/src/tasks/file-handoff.ts");
  const root = await mkdtemp(join(tmpdir(),"glint-old-ledger-"));
  const cwd=join(root,"project"); await mkdir(cwd); await writeFile(join(cwd,"file.csv"),"A,2");
  const store=openStore(join(root,"host"));
  t.after(async () => { store.db.close(); await rm(root,{recursive:true,force:true}); });
  const old=await handoffObservation(store,{taskId:"old",branchId:"oldA",cwd,locks:[],references:["file.csv"],observedPaths:[".env"],selectedOnly:false});
  assert.equal(old.previousSeq,null); assert.match(old.text,/缺少可比较的历史文件指纹/);
  assert.deepEqual(old.entries,[{path:"file.csv",kind:"legacy"}]);
  assert.deepEqual(old.selected,[{path:"file.csv",status:"内容已核对"}]); assert.doesNotMatch(old.text,/\.env/);
});
