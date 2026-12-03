import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createCollaborationProbe, type ProbeInput } from "../packages/daemon/src/providers/collaboration-probe.ts";

// Mock sessions must not depend on the workstation's proxy or PAC settings.
const fixtureNetwork = async () => "fixture-network";

test("capability checks separate policy, volume, empty session and dispatch; cache respects changes", async t => {
  const root = await mkdtemp(join(tmpdir(),"glint-probe-test-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const host = join(root,"host"), cwd = join(root,"project"), cli = join(root,"cli");
  await Promise.all([mkdir(host),mkdir(cwd),writeFile(cli,"program")]);
  let opens = 0, closes = 0, boundaries = 0;
  const probe = createCollaborationProbe(host,async () => ({path:cli}),async (_data,p,hooks) => {
    opens++;
    assert.notEqual(p.cwd,cwd);
    assert.notEqual(p.cwd,p.parallelSourceRoot);
    assert.notEqual(dirname(p.cwd),dirname(p.parallelSourceRoot));
    assert.notEqual(dirname(p.cwd),dirname(_data));
    assert.deepEqual(p.protectedPaths,[]);
    hooks.onStartupStage?.("session");
    if (p.parallelIsolation) throw Object.assign(Error("private runtime detail"),{code:"ERR_PROVIDER_REJECTED"});
    return { vendorSessionId:"empty", async close(){closes++;} };
  },async () => {boundaries++;}, fixtureNetwork);
  const request: ProbeInput = {providerId:"codex",cwd,protection:"trusted",mode:"review"};
  assert.equal((await probe(request)).state,"unknown");
  const run = {...request,forceRefresh:true};
  const [one,two] = await Promise.all([probe(run),probe(run)]);
  assert.deepEqual(one,two);
  assert.equal(one.state,"ready");
  assert.equal(one.stage,"session");
  assert.equal(one.modelDispatches,0);
  assert.deepEqual([opens,closes,boundaries],[1,1,0]);
  assert.deepEqual(await probe(request),one);
  assert.equal((await probe({...request,mode:"write"})).state,"unknown");
  const protectedRun = {...run,protection:"strict" as const};
  const failure = await probe(protectedRun);
  assert.equal(failure.state,"blocked");
  assert.equal(failure.errorCode,"ERR_PROVIDER_REJECTED");
  assert.ok(!JSON.stringify(failure).includes("private runtime"));
  assert.deepEqual([opens,closes,boundaries],[2,1,1]);
  assert.equal((await probe({...run,providerId:"antigravity"})).stage,"permission");
  assert.equal((await probe({...protectedRun,providerId:"antigravity"})).state,"manual");
  await writeFile(cli,"upgraded program");
  assert.equal((await probe(request)).state,"unknown");
  assert.deepEqual((await readdir(root)).sort(),["cli","host","project"]);
});

test("overlapping refreshes share one empty session even when CLI discovery finishes late", async t => {
  const root = await mkdtemp(join(tmpdir(), "glint-probe-delay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  let lookups = 0, opens = 0;
  const probe = createCollaborationProbe(join(root, "host"), async () => {
    if (++lookups === 2) await promise;
    return { path: process.execPath };
  }, async () => {
    opens++;
    return { vendorSessionId: "fixture", async close() {} };
  }, undefined, fixtureNetwork);
  const input: ProbeInput = { providerId: "codex", cwd: root, protection: "trusted", mode: "review", forceRefresh: true };
  const first = probe(input), delayed = probe(input);
  const receipt = await first;
  resolve();
  assert.deepEqual(await delayed, receipt);
  assert.equal(opens, 1);
  await probe(input);
  assert.equal(opens, 2); // A later explicit refresh must still probe.
});

test("a failed proxy lookup cannot reuse a receipt or open a session", async t => {
  const root = await mkdtemp(join(tmpdir(), "glint-probe-network-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let opens = 0, network = "first";
  const probe = createCollaborationProbe(join(root, "host"), async () => ({path:process.execPath}),
    async () => {
      opens++;
      return { vendorSessionId: "fixture", async close() {} };
    }, undefined, async () => {
      if (!network) throw Error("private proxy detail");
      return network;
    });
  const input: ProbeInput = { providerId: "codex", cwd: root, protection: "trusted", mode: "write" };
  assert.equal((await probe({...input, forceRefresh:true})).state, "ready");
  network = "";
  for (const forceRefresh of [false, true]) {
    const result = await probe({...input, forceRefresh});
    assert.equal(result.state, "unknown");
    assert.equal(result.stage, "network");
    assert.equal(result.errorCode, "ERR_PROVIDER_PROXY");
    assert.ok(!JSON.stringify(result).includes("private proxy detail"));
  }
  network = "second";
  assert.equal((await probe(input)).state, "unknown");
  assert.equal(opens, 1);
});

test("a priced OpenCode selection cannot create a probe session", async t => {
  const root = await mkdtemp(join(tmpdir(),"glint-probe-free-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const host=join(root,"host");
  await mkdir(host);
  const prior=globalThis.fetch;
  t.after(() => {globalThis.fetch=prior;});
  globalThis.fetch=async () => Response.json({data:[{
    id:"example-free",cost:{text:{input:{price:0},output:{price:1}}},
  }]});
  let opens=0;
  const probe=createCollaborationProbe(host,async()=>({path:process.execPath}),async()=>{
    opens++;
    throw Error("unexpected open");
  }, undefined, fixtureNetwork);
  const result=await probe({providerId:"opencode",mode:"write",protection:"trusted",cwd:root,
    modelId:"opencode/example-free",forceRefresh:true});
  assert.equal(result.state,"unknown");
  assert.equal(result.stage,"pricing");
  assert.equal(result.errorCode,"ERR_FREE_MODEL_UNCONFIRMED");
  assert.equal(result.modelDispatches,0);
  assert.equal(opens,0);
});

test("single task checks inherit selected permissions and sample locks without parallel guards or prompts", async t => {
  const root = await mkdtemp(join(tmpdir(), "glint-task-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = join(root, "host");
  const cwd = join(root, "project");
  await mkdir(cwd);
  const probe = createCollaborationProbe(host, async () => ({ path: process.execPath }), async (_data, params) => {
    assert.equal(params.parallelIsolation, undefined);
    assert.equal(params.parallelSourceRoot, undefined);
    assert.equal(params.permissionMode, "read_only");
    assert.notEqual(params.cwd, cwd);
    assert.deepEqual(params.protectedPaths, [join(params.cwd, "locked")]);
    assert.deepEqual(await readdir(params.cwd), ["locked"]);
    return { vendorSessionId: "fixture", async close() {} };
  }, undefined, fixtureNetwork);
  const input: ProbeInput = { cwd, providerId: "codex", mode: "review", protection: "strict",
    taskSample: { permissionMode: "read_only", locked: true } };
  const receipt = await probe({ ...input, forceRefresh: true });
  assert.equal(receipt.state, "ready");
  assert.equal(receipt.modelDispatches, 0);
  assert.deepEqual(await probe(input), receipt);
  assert.equal((await probe({ ...input, taskSample: { ...input.taskSample!, locked: false } })).state, "unknown");
  assert.equal((await probe({ ...input, taskSample: undefined })).state, "unknown");
  assert.deepEqual(await readdir(cwd), []);
});
