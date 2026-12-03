import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { macDataAlias } from "./fixtures/mac-data-alias.ts";
import { digest } from "../packages/core/src/handoff.ts";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "glint-parallel-test-")),
    cwd = join(root, "source"),
    dataDir = join(root, "state");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "seed.txt"), "snapshot-17");
  const release = new Map<string, () => void>(),
    sends: any[] = [],
    probes: string[] = [];
  const interrupted: string[] = [];
  let isolated = true,
    paused = true;
  const files = {
    async verifyReviewMember(_groupId: string, memberId: string, hash: string) {
      if (hash !== digest("baseline") || readFileSync(join(root, memberId, "seed.txt"), "utf8") !== "snapshot-17")
        throw Object.assign(Error("changed baseline"), { code: "ERR_PARALLEL_STALE" });
    },
    async prepare(p: any) {
      const rows = p.branchIds.map((id: string) => {
        const dir = join(root, id);
        mkdirSync(dir);
        writeFileSync(
          join(dir, "seed.txt"),
          readFileSync(join(cwd, "seed.txt")),
        );
        return { id, cwd: dir, protectedPaths: [] };
      });
      return {
        branches: rows,
        baselineDigest: digest("baseline"),
        filesCount: 1,
        bytes: 11,
      };
    },
    async describe() {
      return {};
    },
    async compare() {
      return {};
    },
    async apply() {
      return {};
    },
    async undo() {
      return {};
    },
    async recover() {
      return {};
    },
    async cleanup() {
      return {};
    },
  };
  const start = () =>
    createTaskService({
      dataDir,
      parallel: {
        maxRunning: 2,
        managedWorktrees: join(root, "worktrees"),
        files,
        async assertIsolation(dir) {
          probes.push(dir);
          if (!isolated)
            throw Object.assign(Error("unsupported"), {
              code: "ERR_PARALLEL_ISOLATION_UNSUPPORTED",
            });
        },
      },
      adapter: {
        async open(p, hooks) {
          const id = "native-" + p.segmentId;
          return {
            vendorSessionId: id,
            loadSession: true,
            async close() {},
            async interrupt() {
              interrupted.push(p.modelId);
              release.get(p.modelId)?.();
            },
            async send(text, attachments) {
              sends.push({
                model: p.modelId,
                provider: p.providerId,
                text,
                attachments,
                cwd: p.cwd,
                launch: p.frozenLaunch,
                resumed: p.vendorSessionId,
              });
              if (p.modelId !== "parent" && paused)
                await new Promise<void>((done) => release.set(p.modelId, done));
              if (p.modelId === "partial" && !p.vendorSessionId)
                hooks.onEvent({ type: "tool.finished", ok: false });
              return {
                status: interrupted.includes(p.modelId) ? "interrupted" : "completed",
                vendorSessionId: id,
                vendorTurnId: "turn-" + p.segmentId,
                text: p.modelId === "empty" || text === "Return empty" || (p.modelId === "first-empty" && !p.vendorSessionId)
                  ? "" : "output-" + p.modelId,
              };
            },
          };
        },
      },
    });
  let service = start();
  const call = async (m: string, p: any = {}) => service.call(m, p);
  const { task } = await call("task.create", {
    cwd,
    initialPrompt: "Parent",
    providerId: "codex",
    modelId: "parent",
  });
  await service.waitForIdle();
  const args = (ids: string[]) => ({
    sourceTaskId: task.id,
    mode: "review",
    prompt: "Compare",
    members: ids.map((id) => ({
      providerId: id === "google" ? "antigravity" : "codex",
      modelId: id,
    })),
    attachments: ["seed.txt"],
    requestId: "prepare1",
  });
  const poll = async (f: () => any) => {
    for (const end = Date.now() + 60000; Date.now() < end;) {
      if (await f()) return;
      await sleep(5);
    }
    throw Error("timeout");
  };
  return {
    task,
    args,
    call,
    sends,
    probes,
    interrupted,
    files,
    poll,
    release,
    cwd,
    dataDir,
    service,
    paused: (x: boolean) => (paused = x),
    isolated: (x: boolean) => (isolated = x),
    reopen(beforeOpen?: () => void) {
      service.close();
      beforeOpen?.();
      service = start();
    },
    async done() {
      paused = false;
      for (const cb of release.values()) cb();
      await service.shutdown();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("trusted collaboration requires project opt-in and never overrides a directory lock", async () => {
  const f = await fixture();
  try {
    f.paused(false);
    const input = { ...f.args(["reviewer"]), protection: "trusted" };
    await assert.rejects(f.call("parallel.prepare", input), { code: "ERR_TRUST_REQUIRED" });
    await f.call("parallel.setProjectPolicy", {
      taskId: f.task.id, protection: "trusted", requestId: "trusted-on",
    });
    const draft = await f.call("parallel.prepare", input);
    assert.equal(draft.group.protection, "trusted");
    await f.call("parallel.confirm", {
      groupId: draft.group.id, digest: draft.group.digest, requestId: "confirm-trusted",
    });
    await f.poll(() => f.sends.some((r) => r.model === "reviewer"));
    assert.equal(f.probes.length, 0);
    mkdirSync(join(f.cwd, "protected"));
    await f.call("fs.setProtectedPaths", { taskId: f.task.id, protectedPaths: ["protected"] });
    await assert.rejects(
      f.call("parallel.prepare", { ...input, requestId: "locked" }),
      { code: "ERR_TRUST_PROTECTED" },
    );
  } finally {
    await f.done();
  }
});

test("git children have separate branches and hand back results without writing the parent branch", async () => {
  const f = await fixture();
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  try {
    f.paused(false);
    git(f.cwd, "init", "-b", "main");
    git(f.cwd, "add", "seed.txt");
    git(f.cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "seed");
    const main = git(f.cwd, "rev-parse", "HEAD");
    await f.call("parallel.setProjectPolicy", { taskId: f.task.id, protection: "trusted", requestId: "trusted-on" });
    const input = {
      ...f.args(["lane-a", "lane-b"]), attachments: [], mode: "write", strategy: "worktree", protection: "trusted",
    };
    const { group: draft } = await f.call("parallel.prepare", input);
    assert.equal(draft.strategy, "worktree");
    assert.equal(git(f.cwd, "worktree", "list").split("\n").length, 1);
    const confirm = { groupId: draft.id, digest: draft.digest, requestId: "worktree-confirm" };
    await Promise.all([f.call("parallel.confirm", confirm), f.call("parallel.confirm", confirm)]);
    await f.poll(async () => {
      const members = (await f.call("parallel.get", { groupId: draft.id })).group.members;
      assert.deepEqual(members.filter((m: any) => m.status === "failed").map((m: any) => [m.errorCode, m.errorMessage]), []);
      return members.every((m: any) => m.status === "completed");
    });
    const { group } = await f.call("parallel.get", { groupId: draft.id });
    const [one, two] = group.members;
    assert.notEqual(one.cwd, two.cwd);
    const opened = await f.call("task.open", { taskId: one.taskId });
    assert.equal(opened.task.parentTaskId, f.task.id);
    assert.equal(opened.task.cwd, one.cwd);
    writeFileSync(join(one.cwd, "seed.txt"), "lane A");
    writeFileSync(join(two.cwd, "seed.txt"), "lane B");
    git(one.cwd, "add", "seed.txt");
    git(one.cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "lane A");
    const deliver = { groupId: draft.id, memberId: one.id, note: "Review lane A", tests: "Passed fixture", requestId: "worktree-delivered" };
    await Promise.all([f.call("parallel.deliverWorktree", deliver), f.call("parallel.deliverWorktree", deliver)]);
    const source = await f.call("task.open", { taskId: f.task.id });
    assert.equal(source.events.filter((e: any) => e.type === "parallel.worktree_delivered").length, 1);
    assert.equal(git(f.cwd, "rev-parse", "HEAD"), main);
    assert.equal(readFileSync(join(f.cwd, "seed.txt"), "utf8"), "snapshot-17");
    assert.equal(f.sends.filter((s) => s.model === "lane-a").length, 1);
    git(f.cwd, "merge", "--ff-only", git(one.cwd, "branch", "--show-current"));
    assert.equal((await f.call("parallel.get", { groupId: draft.id })).group.members[0].delivery.integrated, true);
    assert.equal(readFileSync(join(two.cwd, "seed.txt"), "utf8"), "lane B");
  } finally {
    await f.done();
  }
});

test("one reviewer reads a frozen copy and returns an opinion without taking over the source task", async () => {
  const f = await fixture();
  try {
    f.paused(false);
    const source = (await f.call("task.open", { taskId: f.task.id })).task;
    const request = f.args(["reviewer"]);
    await assert.rejects(f.call("parallel.prepare", { ...request, mode: "write" }), { code: "ERR_INVALID" });
    const { group } = await f.call("parallel.prepare", request);
    writeFileSync(join(f.cwd, "seed.txt"), "edited in the IDE");
    await f.call("parallel.confirm", { groupId: group.id, digest: group.digest, requestId: "single-confirm" });
    await f.poll(async () => (await f.call("parallel.get", { groupId: group.id })).group.status === "completed");
    const [reviewer] = (await f.call("parallel.get", { groupId: group.id })).group.members;
    assert.equal(f.sends.length, 2);
    assert.equal(f.sends[1].launch.permissionMode, "read_only");
    assert.equal(f.sends[1].launch.parallelIsolation, true);
    assert.equal(readFileSync(join(reviewer.cwd, "seed.txt"), "utf8"), "snapshot-17");
    await f.call("parallel.adopt", { groupId: group.id, memberId: reviewer.id, eventId: reviewer.outputEventId, requestId: "single-adopt" });
    const after = await f.call("task.open", { taskId: source.id });
    assert.equal(after.task.activeSegmentId, source.activeSegmentId);
    assert.equal(after.segments.length, 1);
    const adopted = after.events.find((event: any) => event.type === "parallel.adopted");
    assert.equal(adopted?.payload.providerId, reviewer.providerId);
    assert.equal(adopted?.payload.modelId, reviewer.modelId);
    assert.equal(adopted?.payload.sourceEventId, reviewer.outputEventId);
    assert.equal(f.sends.length, 2);
  } finally {
    await f.done();
  }
});
test("one explicit follow-up resumes the verified reviewer and leaves separately attributable results", async () => {
  const f = await fixture();
  try {
    f.paused(false);
    const { group } = await f.call("parallel.prepare", f.args(["partial"]));
    const getMember = async () => (await f.call("parallel.get", { groupId: group.id })).group.members[0];
    await f.call("parallel.confirm", { groupId: group.id, digest: group.digest, requestId: "confirm" });
    await f.poll(async () => (await getMember()).status === "partial");
    const first = await getMember();
    assert.equal(first.initialOutcome, "partial");
    const params = { groupId: group.id, memberId: first.id };
    const next = { ...params, prompt: "Narrow this down", digest: group.digest, expectedDispatchId: first.dispatchId, requestId: "follow" };
    const check = { taskId: first.taskId, expectedSegmentId: first.segmentId, path: "seed.txt" };
    await f.call("task.verifyOutput", { ...check, requestId: "segment-check" });
    await f.call("task.verifyOutput", { ...check, expectedDispatchId: first.dispatchId, requestId: "turn-check" });
    const detail = await f.call("task.open", {taskId: first.taskId});
    assert.equal(detail.segments[0].outcome.kind, "partial");
    assert.equal(detail.segments[0].outcome.sha256, digest("snapshot-17"));
    f.reopen();
    await assert.rejects(f.call("task.sendPrompt", { taskId: first.taskId, prompt: "bypass" }), { code: "ERR_GROUP_MEMBER_BOUND" });
    writeFileSync(join(first.cwd, "seed.txt"), "changed after first run");
    await assert.rejects(f.call("parallel.followUpReview", next), { code: "ERR_PARALLEL_STALE" });
    writeFileSync(join(first.cwd, "seed.txt"), "snapshot-17");
    writeFileSync(join(f.cwd, "seed.txt"), "later human edits");
    f.paused(true);
    await Promise.all([f.call("parallel.followUpReview", next), f.call("parallel.followUpReview", next)]);
    await f.poll(() => f.sends.length === 3);
    const running = await getMember();
    assert.equal(f.sends[2].resumed, "native-" + first.segmentId);
    assert.equal(f.sends[2].cwd, first.cwd);
    assert.equal(f.sends[2].launch.permissionMode, "read_only");
    assert.equal(running.liveActivity.dispatchId, running.turns[1].dispatchId);
    assert.equal(running.initialOutcome, "partial");
    await f.call("parallel.stopMember", { ...params, expectedDispatchId: first.dispatchId, requestId: "stale-stop" });
    assert.equal((await getMember()).status, "working");
    await assert.rejects(f.call("parallel.followUpReview", { ...next, requestId: "third" }), { code: "ERR_REVIEW_FOLLOWUP" });
    f.release.get("partial")!();
    await f.poll(async () => (await getMember()).status === "completed");
    const finished = await getMember();
    assert.deepEqual(finished.turns.map((r: any) => r.outcomeKind), ["partial", "reply"]);
    assert.deepEqual(finished.turns.map((r: any) => r.verifiedArtifacts.length), [1, 0]);
    assert.equal(finished.legacyArtifacts.length, 1);
    await assert.rejects(f.call("task.verifyOutput", { ...check, expectedDispatchId: "not-a-turn", requestId: "other-check" }), { code: "ERR_GROUP_CHANGED" });
    await assert.rejects(f.call("task.verifyOutput", { ...check, expectedDispatchId: first.dispatchId, requestId: "outdated-check" }), { code: "ERR_GROUP_CHANGED" });
    for (const turn of finished.turns) {
      await f.call("parallel.adopt", { ...params, eventId: turn.outputEventId, requestId: "choose-" + turn.turnIndex });
    }
    const source = await f.call("task.open", { taskId: f.task.id });
    const refs = source.events.filter((e: any) => e.type === "parallel.adopted").map((e: any) => e.payload);
    assert.deepEqual(refs.map((r: any) => [r.dispatchId, r.outcomeKind, r.turnIndex]), finished.turns.map((r: any) => [r.dispatchId,r.outcomeKind,r.turnIndex]));
    f.reopen();
    await f.call("parallel.followUpReview", next);
    assert.equal((await getMember()).turnCount, 2);
    assert.equal(f.sends.length, 3);
  } finally { await f.done(); }
});

test("an empty and a populated round remain distinguishable in either order", async () => {
  for (const model of ["first-empty","next-empty"]) {
    const f = await fixture();
    try {
      f.paused(false);
      const {group} = await f.call("parallel.prepare", f.args([model]));
      const member = async () => (await f.call("parallel.get", {groupId:group.id})).group.members[0];
      await f.call("parallel.confirm", {groupId:group.id, digest:group.digest, requestId:"confirm"});
      await f.poll(async () => (await member()).turns[0]?.terminal);
      const first = await member();
      await f.call("parallel.followUpReview", {groupId:group.id, memberId:first.id, expectedDispatchId:first.dispatchId,
        digest:group.digest, prompt:model === "next-empty" ? "Return empty" : "Please clarify", requestId:"second"});
      await f.poll(async () => (await member()).turns[1]?.terminal);
      const done = await member();
      const replies = model === "first-empty" ? ["no_output","reply"] : ["reply","no_output"];
      assert.equal(done.initialOutcome,replies[0]);
      assert.deepEqual(done.turns.map((x: any) => x.outcomeKind),replies);
      assert.deepEqual(done.turns.map((x: any) => !!x.outputEventId),replies.map(x => x==="reply"));
      assert.equal(!!done.outputText,replies[1]==="reply");
    } finally { await f.done(); }
  }
});

test("stop targets the later running reviewer without changing the earlier response", async () => {
  const f = await fixture();
  try {
    f.paused(false);
    const {group} = await f.call("parallel.prepare", f.args(["reviewer"]));
    const member = async () => (await f.call("parallel.get", {groupId:group.id})).group.members[0];
    await f.call("parallel.confirm", {groupId:group.id, digest:group.digest, requestId:"confirm"});
    await f.poll(async () => (await member()).status === "completed");
    const first = await member();
    f.paused(true);
    await f.call("parallel.followUpReview", {groupId:group.id, memberId:first.id, expectedDispatchId:first.dispatchId,
      digest:group.digest, prompt:"Please clarify", requestId:"second"});
    await f.poll(() => f.sends.length === 3);
    const second = (await member()).liveActivity;
    await f.call("parallel.stopMember", {groupId:group.id, memberId:first.id, expectedDispatchId:second.dispatchId, requestId:"stop-current"});
    await f.poll(async () => (await member()).status === "interrupted");
    assert.deepEqual(f.interrupted,["reviewer"]);
    assert.equal((await member()).turns[0].outputEventId, first.outputEventId);
  } finally { await f.done(); }
});

test("Google manual seals retain the first round across a second round and legacy records", async () => {
  const f = await fixture();
  try {
    f.paused(false);
    const { group } = await f.call("parallel.prepare", f.args(["google"]));
    const member = group.members[0], params = { groupId: group.id, memberId: member.id };
    const getMember = async () => (await f.call("parallel.get", { groupId: group.id })).group.members[0];
    await f.call("parallel.confirm", { groupId: group.id, digest: group.digest, requestId: "confirm" });
    assert.equal(f.sends.length, 1);
    await f.call("parallel.startManual", { ...params, prompt: "My own request", requestId: "first" });
    await f.poll(async () => (await getMember()).awaitingSeal);
    const first = await getMember();
    const next = { ...params, digest: group.digest, expectedDispatchId: first.dispatchId, prompt: "My own follow-up", requestId: "next" };
    await assert.rejects(f.call("parallel.followUpReview",next), { code: "ERR_REVIEW_FOLLOWUP" });
    await f.call("parallel.sealManual", { ...params, text:"My first record", requestId:"seal" });
    const original = (await getMember()).manualEventId;
    f.reopen(() => {
      const db = new DatabaseSync(join(f.dataDir, "host.sqlite"));
      // Model an on-disk prior release record in this disposable fixture.
      db.exec("DROP TRIGGER immutable_event");
      db.prepare("UPDATE events SET payload=json_remove(payload,'$.dispatchId','$.turnIndex') WHERE id=?").run(original);
      db.close();
    });
    await f.call("parallel.followUpReview", next);
    await f.poll(async () => (await getMember()).awaitingSeal);
    const second = (await getMember()).turns[1];
    await assert.rejects(f.call("parallel.sealManual", { ...params, text:"stale", expectedDispatchId:first.dispatchId, requestId:"stale" }), { code:"ERR_MANUAL_REQUIRED" });
    await f.call("parallel.sealManual", { ...params, text:"My second record", expectedDispatchId:second.dispatchId, requestId:"seal2" });
    assert.deepEqual((await getMember()).turns.map((r:any) => r.manualText), ["My first record","My second record"]);
    await f.call("parallel.adopt", { ...params, eventId:original, requestId:"adopt-old" });
    assert.equal(f.sends.length, 3);
  } finally { await f.done(); }
});

test("merge and undo respect active writers in nested directories in both directions", async () => {
  const f = await fixture();
  let finishMerge!: () => void;
  const mergeGate = new Promise<void>((resolve) => { finishMerge = resolve; });
  try {
    f.paused(false);
    const { group } = await f.call("parallel.prepare", { ...f.args(["a","b"]), mode: "write" });
    await f.call("parallel.confirm", { groupId: group.id, digest: group.digest, requestId: "confirm-write" });
    await f.poll(async () => (await f.call("parallel.get", {groupId: group.id})).group.status === "completed");
    const memberRoot = join(f.cwd, "nested");
    mkdirSync(memberRoot);
    const nested = macDataAlias(memberRoot) ?? memberRoot;
    f.paused(true);
    const writer = await f.call("task.create", {cwd: nested, initialPrompt: "hold", providerId: "codex", modelId: "nested"});
    await f.poll(() => f.release.has("nested"));
    for (const op of ["apply", "undo", "recover"]) {
      await assert.rejects(f.call("parallel." + op, {groupId: group.id, requestId: op}), {code: "ERR_GROUP_BUSY"});
    }
    f.release.get("nested")!();
    await f.service.waitForIdle();
    let applying = false;
    f.files.apply = async () => { applying = true; await mergeGate; return {}; };
    const applied = f.call("parallel.apply", {groupId: group.id, requestId: "apply"});
    await f.poll(() => applying);
    try {
      await assert.rejects(f.call("task.sendPrompt", {taskId: writer.task.id, prompt: "again"}), {code: "ERR_GROUP_BUSY"});
      await assert.rejects(f.call("task.create", {cwd: nested, initialPrompt: "other", providerId: "codex"}), {code: "ERR_GROUP_BUSY"});
      assert.throws(() => f.service.checkTerminal(writer.task.id), {code: "ERR_GROUP_BUSY"});
      await assert.rejects(f.call("parallel.undo", {groupId: group.id, requestId: "undo"}), {code: "ERR_GROUP_BUSY"});
    } finally { finishMerge(); await applied; }
    await f.call("parallel.undo", {groupId: group.id, requestId: "undo"});
    f.paused(false);
    await f.call("task.sendPrompt", {taskId: writer.task.id, prompt: "again"});
    await f.service.waitForIdle();
  } finally {
    finishMerge();
    await f.done();
  }
});
test("members remain owned through a macOS system alias, including their subdirectories", async (t) => {
  const f = await fixture();
  try {
    const { group } = await f.call("parallel.prepare", f.args(["a","b"]));
    const member = group.members[0].cwd;
    const alias = macDataAlias(member);
    if (!alias) return t.skip("requires a macOS Data volume firmlink for the member directory");
    mkdirSync(join(member, "subproject"));
    for (const cwd of [alias, join(alias, "subproject")]) {
      await assert.rejects(f.call("task.create", { cwd, initialPrompt: "write", providerId: "codex" }),
        { code: "ERR_GROUP_MEMBER_BOUND" });
      await assert.rejects(f.call("fs.setProtectedPaths", { cwd, protectedPaths: [] }),
        { code: "ERR_GROUP_MEMBER_BOUND" });
    }
    const sibling = member + "-ordinary";
    mkdirSync(sibling);
    await f.call("task.create", { cwd: macDataAlias(sibling), initialPrompt: "allowed", providerId: "codex", modelId: "parent" });
    await f.service.waitForIdle();
  } finally { await f.done(); }
});

test("group members run independently under a Host limit, with immutable inputs; explicit Google send and adoption are idempotent", async () => {
  const f = await fixture();
  try {
    const p = f.args(["a", "b", "empty", "google"]);
    const [{ group: g }, dupe] = await Promise.all([
      f.call("parallel.prepare", p),
      f.call("parallel.prepare", p),
    ]);
    assert.equal(g.id, dupe.group.id);
    assert.equal(g.status, "draft");
    assert.equal(f.sends.length, 1);
    assert.equal(new Set(g.members.map((m: any) => m.cwd)).size, 4);
    writeFileSync(join(f.cwd, "seed.txt"), "later");
    const confirm = { groupId: g.id, digest: g.digest, requestId: "confirm1" };
    await Promise.all([
      f.call("parallel.confirm", confirm),
      f.call("parallel.confirm", confirm),
    ]);
    await f.poll(() => f.sends.length === 3);
    assert.deepEqual(
      f.sends.slice(1).map((s) => s.model),
      ["a", "b"],
    );
    assert(
      f.sends
        .slice(1)
        .every(
          (s) =>
            s.launch.permissionMode === "read_only" &&
            s.launch.parallelIsolation === true &&
            s.attachments[0].sha256 === digest("snapshot-17"),
        ),
    );
    let detail = (await f.call("parallel.get", { groupId: g.id })).group;
    assert.equal(detail.members[3].status, "awaiting_manual");
    await assert.rejects(
      f.call("parallel.startManual", {
        groupId: g.id,
        memberId: g.members[3].id,
        prompt: "written",
        requestId: "manual1",
      }),
      { code: "ERR_HOST_CAPACITY" },
    );
    await assert.rejects(
      f.call("task.update", { taskId: f.task.id, archived: true }),
      { code: "ERR_ARCHIVE_BUSY" },
    );
    f.release.get("a")!();
    await f.poll(() => f.sends.length === 4);
    f.release.get("b")!();
    f.release.get("empty")!();
    await f.poll(
      async () =>
        (await f.call("parallel.get", { groupId: g.id })).group.members[2]
          .status === "no_output",
    );
    f.paused(false);
    await f.call("parallel.startManual", {
      groupId: g.id,
      memberId: g.members[3].id,
      prompt: "human typed",
      requestId: "manual2",
    });
    await f.poll(
      async () =>
        (await f.call("parallel.get", { groupId: g.id })).group.members[3]
          .status === "completed",
    );
    await f.call("parallel.sealManual", {
      groupId: g.id,
      memberId: g.members[3].id,
      text: "Human corroboration",
      requestId: "seal1",
    });
    detail = (await f.call("parallel.get", { groupId: g.id })).group;
    assert.equal(detail.status, "partial");
    assert.equal(f.sends.filter((s) => s.model === "google").length, 1);
    const select = {
      groupId: g.id,
      memberId: g.members[3].id,
      eventId: detail.members[3].manualEventId,
      requestId: "adopt1",
    };
    await f.call("parallel.adopt", select);
    await f.call("parallel.adopt", { ...select, requestId: "adopt2" });
    await assert.rejects(
      f.call("parallel.adopt", {
        ...select,
        requestId: "other",
        eventId: detail.members[0].outputEventId,
      }),
      { code: "ERR_INVALID" },
    );
    const excerpt = { start: 0, end: 5, sha256: digest("Human") };
    await f.call("parallel.adopt", {
      ...select,
      requestId: "excerpt1",
      excerpt,
    });
    await assert.rejects(
      f.call("parallel.adopt", {
        ...select,
        requestId: "stale-hash",
        excerpt: { ...excerpt, sha256: "wrong" },
      }),
      { code: "ERR_GROUP_STALE" },
    );
    const parent = await f.call("task.open", { taskId: f.task.id });
    assert(
      parent.events.some(
        (e: any) =>
          e.type === "parallel.adopted" &&
          e.payload.text === "Human" &&
          e.payload.sourceEventId === select.eventId,
      ),
    );
    assert.equal(
      parent.events.filter((e: any) => e.type === "parallel.adopted").length,
      2,
    );
    assert.equal(f.sends.length, 5);
    f.reopen();
    assert.equal(
      (await f.call("parallel.confirm", confirm)).group.members[3].manualText,
      "Human corroboration",
    );
    assert.equal(f.sends.length, 5);
  } finally {
    await f.done();
  }
});
test("failed OS isolation is recorded per member before dispatch", async () => {
  const f = await fixture();
  try {
    const db = new DatabaseSync(join(f.dataDir, "host.sqlite"), {
      readOnly: true,
    });
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
    db.close();
    f.isolated(false);
    const { group: g } = await f.call("parallel.prepare", {
      ...f.args(["a", "b"]),
      mode: "write",
    });
    await f.call("parallel.confirm", {
      groupId: g.id,
      digest: g.digest,
      requestId: "go",
    });
    await f.poll(async () =>
      (await f.call("parallel.get", { groupId: g.id })).group.members.every(
        (m: any) =>
          m.status === "failed" &&
          m.errorCode === "ERR_PARALLEL_ISOLATION_UNSUPPORTED",
      ),
    );
    assert.equal(f.sends.length, 1);
  } finally {
    await f.done();
  }
});

test("v3 backup preserves original row and upgrades without changing task history", async () => {
  const f = await fixture();
  try {
    const before = await f.call("task.open", { taskId: f.task.id });
    f.reopen(() => {
      const db = new DatabaseSync(join(f.dataDir, "host.sqlite"));
      db.exec(
        "DROP TABLE parallelSelections; DROP TABLE parallelMembers; DROP TABLE parallelGroups; ALTER TABLE workspaces DROP COLUMN isScratch; PRAGMA user_version=3",
      );
      db.close();
    });
    const file = readdirSync(join(f.dataDir, "backups")).find((n) =>
      n.startsWith("host-v3-"),
    );
    assert(file);
    const backup = new DatabaseSync(join(f.dataDir, "backups", file), {
      readOnly: true,
    });
    assert.equal(backup.prepare("PRAGMA user_version").get()?.user_version, 3);
    assert.equal(backup.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    assert.equal(
      backup.prepare("SELECT id FROM tasks WHERE id=?").get(f.task.id)?.id,
      f.task.id,
    );
    backup.close();
    const after = await f.call("task.open", { taskId: f.task.id });
    assert.deepEqual(
      after.events.map((x: any) => x.id),
      before.events.map((x: any) => x.id),
    );
    assert.deepEqual((await f.call("parallel.list")).groups, []);
  } finally {
    await f.done();
  }
});
test("restart holds confirmed yet undispatched children until explicit resume, even with a new confirm key", async () => {
  const f = await fixture();
  try {
    const { group } = await f.call(
      "parallel.prepare",
      f.args(["alpha", "beta"]),
    );
    const confirm = {
      groupId: group.id,
      digest: group.digest,
      requestId: "original",
    };
    await f.call("parallel.confirm", confirm);
    f.reopen();
    assert.equal(
      (await f.call("parallel.get", { groupId: group.id })).group
        .resumeRequired,
      true,
    );
    await f.call("parallel.confirm", {
      ...confirm,
      requestId: "another-window",
    });
    await sleep(25);
    assert.equal(f.sends.length, 1);
    f.paused(false);
    await f.call("parallel.resume", { ...confirm, requestId: "resume" });
    await f.poll(
      async () =>
        (await f.call("parallel.get", { groupId: group.id })).group.status ===
        "completed",
    );
    await f.call("parallel.resume", { ...confirm, requestId: "resume" });
    assert.deepEqual(
      f.sends.map((x) => x.model),
      ["parent", "alpha", "beta"],
    );
  } finally {
    await f.done();
  }
});
