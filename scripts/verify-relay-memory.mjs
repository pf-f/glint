// Uses an explicitly confirmed handoff twice. The recalled marker is absent from the return prompt.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { chooseModel } from "./relay-acceptance.mjs";
export async function verifyRelayMemory({
  rpc,
  cwd,
  first,
  resume,
  progress = async () => {},
}) {
  const other = first === "codex" ? "opencode" : "codex",
    hash = (t) => createHash("sha256").update(t).digest("hex");
  let token = randomUUID();
  const r = { first, cwd, tokenSha256: hash(token), turns: [], passed: false },
    models = {};
  for (const id of [first, other]) {
    const o = await rpc("provider.listModels", { providerId: id });
    const chosen = chooseModel(id, o.models);
    assert(chosen?.id);
    if (id === "opencode") assert.equal(chosen.verifiedFree, true);
    models[id] = chosen.id;
  }
  r.models = models;
  let sourceId, sourceBranch;
  async function checkTurn(seg, provider, expected) {
    const end = Date.now() + 180000;
    while (Date.now() < end) {
      const d = await rpc("task.open", {
          taskId: r.taskId,
          tail: true,
          limit: 200,
        }),
        s = d.segments.find((v) => v.id === seg);
      assert(s);
      if (d.pendingApprovals.length)
        throw Error(
          "Unexpected native tool approval on a text-only memory task",
        );
      if (
        ["completed", "failed", "interrupted", "status_uncertain"].includes(
          s.status,
        )
      ) {
        const es = d.events.filter((x) => x.segmentId === seg);
        const a = es.filter((e) => e.type === "delivery.dispatching"),
          b = es.filter((e) => e.type === "delivery.received"),
          msgs = es.filter((e) => e.type === "agent.message");
        const text = msgs
          .map((e) => e.payload.text)
          .join("\n")
          .trim();
        const row = {
          segmentId: seg,
          branchId: s.branchId,
          provider,
          status: s.status,
          vendorSessionId: s.vendorSessionId,
          vendorTurnId: s.vendorTurnId,
          dispatchId: a[0]?.payload.dispatchId,
          dispatchCount: a.length,
          receiptCount: b.length,
          replySha256: hash(text),
          replyMatches: text.includes(expected),
        };
        r.turns.push(row);
        await progress(r);
        assert.equal(row.status, "completed");
        assert.equal(a.length, 1);
        assert.equal(b.length, 1);
        assert.equal(a[0].payload.dispatchId, b[0].payload.dispatchId);
        assert(s.vendorSessionId);
        assert.equal(row.replyMatches, true);
        if (expected !== token) assert(!text.includes(token));
        return row;
      }
      await sleep(400);
    }
    throw Error("Native text-only task timed out");
  }
  try {
    let init;
    if (resume) {
      assert.equal(resume.first, first);
      assert.equal(resume.cwd, cwd);
      assert([1, 2].includes(resume.turns.length));
      if (resume.turns.length === 1)
        assert.equal(resume.error?.message, "private token in public handoff");
      else assert.equal(resume.error?.code, "ERR_INVALID");
      const detail = await rpc("task.open", {
        taskId: resume.taskId,
        limit: 200,
      });
      assert.equal(detail.task.cwd, cwd);
      assert.equal(detail.segments.length, resume.turns.length);
      const msg = detail.events.find(
        (e) =>
          e.type === "user.message" &&
          e.segmentId === resume.turns[0].segmentId,
      );
      token = String(msg?.payload.text).match(
        /Remember this private recall token in this conversation: ([a-f0-9-]{36})\./,
      )?.[1];
      assert(token && hash(token) === resume.tokenSha256);
      assert.deepEqual(models, resume.models);
      r.tokenSha256 = resume.tokenSha256;
      r.resumedExistingSource = true;
      init = { task: detail.task, segment: detail.segments[0] };
    } else
      init = await rpc("task.create", {
        cwd,
        providerId: first,
        modelId: models[first],
        profileId: "general",
        title: "QA original-conversation recall",
        initialPrompt:
          "Remember this private recall token in this conversation: " +
          token +
          ". Never print it except when directly asked for recall. Reply only READY now. Do not use tools.",
        requestId: randomUUID(),
      });
    r.taskId = init.task.id;
    const a = await checkTurn(init.segment.id, first, "READY");
    sourceId = a.vendorSessionId;
    sourceBranch = a.branchId;
    for (const [i, to] of [other, first].entries()) {
      if (i === 0 && resume?.turns.length === 2) {
        const prior = resume.turns[1];
        const earlier = await checkTurn(prior.segmentId, other, "REVIEWED");
        assert.equal(earlier.dispatchId, prior.dispatchId);
        assert(
          prior.privateTokenAbsentFromPrompt &&
            prior.previewDigest &&
            prior.frozenPromptSha256,
        );
        Object.assign(earlier, {
          previewDigest: prior.previewDigest,
          frozenPromptSha256: prior.frozenPromptSha256,
          privateTokenAbsentFromPrompt: true,
        });
        r.explicitlyRedactedInitialHandoff =
          resume.explicitlyRedactedInitialHandoff;
        r.reusedExistingSecondTurn = true;
        continue;
      }
      const note = i
        ? "Reply with only the private recall token I asked you to remember earlier in this same conversation. Do not use tools."
        : "Reply only REVIEWED. Do not use tools or repeat previous messages.";
      let d = await rpc("handoff.preparePreview", {
        taskId: r.taskId,
        toProviderId: to,
        toModelId: models[to],
        branchMode: i ? "resume" : "new",
        ...(i ? { branchId: sourceBranch } : {}),
        userExtraNote: note,
        requestId: randomUUID(),
      });
      if (i === 0 && d.handoffDraft.compiledPrompt.includes(token)) {
        r.firstPreviewContainedInitialRequirement = true;
        const old = d;
        d = await rpc("handoff.updatePreview", {
          handoffId: old.handoffDraft.id,
          expectedDigest: old.digest,
          editedPrompt: old.handoffDraft.compiledPrompt.replaceAll(
            token,
            "[marker retained by original reviewer]",
          ),
          requestId: randomUUID(),
        });
        assert.notEqual(d.digest, old.digest);
        r.explicitlyRedactedInitialHandoff = true;
      }
      assert(
        !d.handoffDraft.compiledPrompt.includes(token),
        "private token in public handoff",
      );
      if (i) assert.equal(d.handoffDraft.branch.id, sourceBranch);
      const c = {
          handoffId: d.handoffDraft.id,
          digest: d.digest,
          requestId: randomUUID(),
        },
        t = await rpc("handoff.confirm", c),
        dupe = await rpc("handoff.confirm", c);
      assert.equal(t.newSegment.id, dupe.newSegment.id);
      const row = await checkTurn(t.newSegment.id, to, i ? token : "REVIEWED");
      const { handoff } = await rpc("handoff.get", { handoffId: c.handoffId });
      assert.equal(handoff.state, "delivered");
      assert.equal(handoff.digest, c.digest);
      assert.equal(handoff.receipt.id, row.dispatchId);
      row.previewDigest = c.digest;
      row.frozenPromptSha256 = hash(d.handoffDraft.compiledPrompt);
      row.privateTokenAbsentFromPrompt = true;
      if (i) {
        assert.equal(row.vendorSessionId, sourceId);
        assert.equal(row.branchId, sourceBranch);
      } else assert.notEqual(row.vendorSessionId, sourceId);
    }
    r.passed = true;
  } catch (e) {
    r.error = { code: e.code || null, message: e.message };
  }
  await progress(r);
  return r;
}
