// An actual writer and an independently priced, installed OpenCode reader. All
// disk I/O supplied by the caller is restricted to a freshly allocated fixture.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chooseModel } from "./relay-acceptance.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
async function until(check, label) {
  for (const end = Date.now() + 240000; Date.now() < end;) {
    const value = await check();
    if (value) return value;
    await sleep(450);
  }
  throw Error("Timed out: " + label);
}

export async function verifyFrozenReview({rpc, cwd, writeDisk, readDisk, progress}) {
  const proof = randomUUID(), changed = randomUUID(), filename = "frozen-marker.txt";
  const report = { cwd, passed:false, approvals:[], stage:"select" };
  const save = async (stage) => { report.stage=stage; await progress(report); };
  const send = (method,p) => rpc(method,{...p,requestId:randomUUID()});
  async function settle(id, writer) {
    return until(async () => {
      const detail = await rpc("task.open",{taskId:id,limit:240});
      for (const a of detail.pendingApprovals) {
        if (report.approvals.find(r=>r.id===a.id)) continue;
        const touched = a.detail?.touchedFiles ?? [];
        const allow = writer && a.kind === "item/fileChange/requestApproval" && !a.detail.grantRoot &&
          touched.length===1 && posix.resolve(cwd,touched[0])===posix.join(cwd,filename);
        report.approvals.push({id:a.id,kind:a.kind,allow});
        await send("approval.resolve",{taskId:id,approvalId:a.id,segmentId:a.segmentId,decision:allow?"allow_once":"deny"});
      }
      if (["failed","status_uncertain","interrupted"].includes(detail.task.status)) throw Error(detail.events.at(-1)?.payload?.message || detail.task.status);
      return detail.task.status==="completed" && detail;
    },"task "+id);
  }
  const list = async (providerId) => (await rpc("provider.listModels",{providerId,cwd})).models;
  const model = chooseModel("opencode",await list("opencode"));
  assert.equal(model?.verifiedFree,true);
  const writer = chooseModel("codex",await list("codex")); assert(writer);
  report.models={codex:writer.id,opencode:model.id,verifiedFree:model.verifiedFree};
  await writeDisk(filename,"original\n");
  await save("writer");
  const src = await send("task.create",{cwd,providerId:"codex",modelId:writer.id,permissionMode:"workspace_auto",
    initialPrompt:"In this dedicated test folder use the native patch editor to replace the existing one-line frozen-marker.txt with exactly this new line, followed by a newline: "+proof+". The period before this sentence is punctuation, not part of the value. Do not change any other files. Reply DONE when saved."});
  report.sourceTaskId=src.task.id;
  await settle(src.task.id,true);
  assert.equal(String(await readDisk(filename)).trim(),proof);
  await send("parallel.setProjectPolicy",{taskId:src.task.id,protection:"trusted"});
  const {group:draft}=await send("parallel.prepare",{sourceTaskId:src.task.id,mode:"review",protection:"trusted",reviewScope:"latestTurn",
    prompt:"Use only the frozen diff attached below this question. Reply with the exact UUID on the newly added line for frozen-marker.txt. No tools and no other text.",
    members:[{providerId:"opencode",modelId:model.id}]});
  const material=draft.reviewDiff;
  assert.equal(material.deliveryMode,"inline"); assert.equal(sha(material.text),material.digest);
  assert.equal(material.sourceDigest,material.digest); assert.ok(material.text.includes(proof));
  report.groupId=draft.id;
  report.material={sourceDigest:material.sourceDigest,sentDigest:material.digest,bytes:material.bytes,markerSha256:sha(proof)};
  await writeDisk(filename,changed+"\n");
  assert.equal(String(await readDisk(filename)).trim(),changed);
  await save("frozen-reader");
  const confirm={groupId:draft.id,digest:draft.digest,requestId:randomUUID()};
  await rpc("parallel.confirm",confirm); await rpc("parallel.confirm",confirm);
  const member=await until(async()=>{
    const {group}=await rpc("parallel.get",{groupId:draft.id}),m=group.members[0];
    if(m.status==="failed") throw Error(m.errorMessage || m.status);
    return m.taskId && m;
  },"review member");
  const result=await settle(member.taskId,false),events=result.events.filter(e=>e.payload.dispatchId===member.dispatchId);
  const dispatched=events.filter(e=>e.type==="delivery.dispatching"),received=events.filter(e=>e.type==="delivery.received");
  assert.equal(dispatched.length,1); assert.equal(received.length,1);
  assert.deepEqual(dispatched[0].payload.frozenReview,{sourceDigest:material.sourceDigest,digest:material.digest,bytes:material.bytes});
  assert.ok(events.some(e=>e.type==="user.message" && e.payload.text.endsWith(material.text)));
  const message=events.find(e=>e.type==="agent.message");
  assert.equal(message?.payload.text.trim(),proof);
  assert.equal(String(await readDisk(filename)).trim(),changed);
  report.member={taskId:member.taskId,dispatchId:member.dispatchId,segmentId:member.segmentId,
    vendorSessionId:received[0].payload.vendorSessionId??result.segments.find(s=>s.id===member.segmentId)?.vendorSessionId,
    vendorTurnId:received[0].payload.vendorTurnId??null,replyEventId:message.id,replySha256:sha(message.payload.text.trim()),
    promptSha256:dispatched[0].payload.promptSha256,dispatched:1,received:1,
    replacementOnDiskSha256:sha(changed),reviewerMatchedFrozenMarker:true};
  assert.ok(report.member.vendorSessionId);
  report.passed=true; await save("complete"); return report;
}
