// A dedicated Git fixture and two official free OpenCode models in the packaged Host.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [executable, runtime, out] = process.argv.slice(2);
assert(executable && runtime && out, "Pass packaged executable, packaged runtime, and output JSON");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-worktrees-live-")));
const hostHome = join(root, "host"), project = join(root, "main");
const report = { build: JSON.parse(await readFile(join(runtime, "manifest.json"))).buildId, startedAt: new Date().toISOString(), passed: false, checks: {} };
const save = () => writeFile(out, JSON.stringify(report, null, 2) + "\n");
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
await mkdir(project);
git(project, "init", "-b", "main");
git(project, "config", "user.name", "Glint QA");
git(project, "config", "user.email", "fixture@example.invalid");
const proof = randomUUID();
await writeFile(join(project, "seed.txt"), proof + "\n");
git(project, "add", "seed.txt");
git(project, "commit", "-m", "Fixture baseline");
const baseline = git(project, "rev-parse", "HEAD");
const child = spawn(executable, [join(runtime, "daemon.cjs")], {
  env: { ...process.env, GLINT_HOME: hostHome, GLINT_RUNTIME_DIR: runtime, ELECTRON_RUN_AS_NODE: "1" },
  stdio: "ignore",
});
let conn;
async function poll(fn, ms = 120000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    const value = await fn();
    if (value) return value;
    await sleep(350);
  }
  throw Error("Timed out");
}
const r = (m, params = {}) => conn.call(m, params);
const send = (m, params) => r(m, { ...params, requestId: randomUUID() });
const knownWrite = (cwd, file, value) => (a) => {
  const { toolCall: t } = a.detail ?? {}, raw = t?.rawInput ?? {};
  const location = raw.filePath ?? raw.file_path ?? raw.path;
  const pathname = join(cwd, file);
  if (a.kind === "session/request_permission" && t?.kind === "edit" &&
      raw.filepath === pathname && typeof raw.diff === "string" &&
      Object.keys(raw).every((key) => ["filepath", "diff"].includes(key)) &&
      t.content?.length === 1 && t.content[0].type === "diff" && t.content[0].path === pathname &&
      t.content[0].oldText === "" && [value, value + "\n"].includes(t.content[0].newText) &&
      (t.locations ?? []).every((loc) => loc.path === pathname)) {
    const expected = [
      "Index: " + pathname, "===================================================================",
      "--- " + pathname, "+++ " + pathname, "@@ -0,0 +1,1 @@", "+" + value,
    ].join("\n");
    const actual = raw.diff.replaceAll("\\n", "\n").trimEnd();
    return actual === expected || actual === expected + "\n\\ No newline at end of file";
  }
  return a.kind === "session/request_permission" && t?.kind === "edit" &&
    ["write", "write_file"].includes(t.name) && typeof location === "string" &&
    resolve(cwd, location) === join(cwd, file) &&
    [value, value + "\n"].includes(raw.content) &&
    Object.keys(raw).every((key) => ["filePath", "file_path", "path", "content"].includes(key)) &&
    (t.locations ?? []).every((loc) => typeof loc.path === "string" && resolve(cwd, loc.path) === join(cwd, file));
};
const readFileApproval = (cwd, file) => (a) => {
  const t = a.detail?.toolCall, raw = t?.rawInput ?? {};
  const target = raw.filePath ?? raw.file_path ?? raw.filepath ?? raw.path;
  return t?.kind === "read" && typeof target === "string" && resolve(cwd, target) === join(cwd, file);
};
const approvals = [];
async function settle(taskId, approval = () => false) {
  return poll(async () => {
    const d = await r("task.open", { taskId, limit: 150 });
    for (const a of d.pendingApprovals) {
      if (approvals.some((item) => item.id === a.id)) continue;
      const allow = approval(a);
      approvals.push({ id: a.id, allow, tool: a.detail?.toolCall?.kind });
      await send("approval.resolve", {
        approvalId: a.id, taskId, segmentId: a.segmentId, decision: allow ? "allow_once" : "deny",
      });
    }
    if (["failed", "interrupted", "status_uncertain"].includes(d.task.status))
      throw Error(d.events.at(-1)?.payload?.message || d.task.status);
    return d.task.status === "completed" && d;
  });
}
try {
  const lock = await poll(() => readFile(join(hostHome, "state/daemon.lock"), "utf8").then(JSON.parse).catch(() => null), 18000);
  const secret = (await readFile(join(hostHome, "state/auth-token"), "utf8")).trim();
  conn = new HostConnection(lock.port, lock.port, () => {}, () => {});
  await conn.hello(secret);
  const models = await r("provider.listModels", { providerId: "opencode", cwd: project, forceRefresh: true });
  const available = models.models.filter((m) => m.verifiedFree === true && m.id.startsWith("opencode/"));
  const first = available.find((m) => m.id === "opencode/deepseek-v4.1-flash-free") ?? available[0];
  const second = available.find((m) => m.id === "opencode/beam-free" && m.id !== first?.id)
    ?? available.find((m) => m.id !== first?.id);
  assert(first && second, "Two officially free models are required");
  report.models = [first.id, second.id];
  const parent = await send("task.create", {
    cwd: project, providerId: "opencode", modelId: first.id,
    permissionMode: "workspace_auto", initialPrompt: "Reply with this marker only: " + proof,
  });
  const p = await settle(parent.task.id);
  const mainSession = p.segments.at(-1).vendorSessionId;
  assert(p.events.some((e) => e.type === "agent.message" && e.payload.text.includes(proof)));
  await send("parallel.setProjectPolicy", { taskId: p.task.id, protection: "trusted" });
  const fixture = [first, second].map((model, i) => ({
    modelId: model.id, providerId: "opencode", title: "Lane " + (i + 1),
    file: "result-" + (i + 1) + ".txt", value: randomUUID(),
  }));
  const { group: draft } = await send("parallel.prepare", {
    sourceTaskId: p.task.id, strategy: "worktree", protection: "trusted", mode: "write",
    prompt: "Independent QA", members: fixture.map((entry) => ({
      ...entry, prompt: "Use the native Write tool once to create " + entry.file +
        " in this directory with exactly " + entry.value + ". Then reply DONE. No other file or command.",
    })),
  });
  assert.equal(git(project, "worktree", "list").split("\n").length, 1);
  const confirmation = { groupId: draft.id, digest: draft.digest, requestId: randomUUID() };
  await Promise.all([r("parallel.confirm", confirmation), r("parallel.confirm", confirmation)]);
  const group = await poll(async () => {
    const { group } = await r("parallel.get", { groupId: draft.id });
    for (const member of group.members) if (member.status === "failed") throw Error(member.errorMessage);
    return group.members.every((m) => m.taskId) && group;
  });
  const outcomes = await Promise.all(group.members.map((m, i) => settle(m.taskId, knownWrite(m.cwd, fixture[i].file, fixture[i].value))));
  const integration = [];
  for (let i = 0; i < group.members.length; i++) {
    const m = group.members[i], observed = outcomes[i], f = fixture[i];
    assert.equal(observed.task.parentTaskId, p.task.id);
    assert.equal(observed.task.cwd, m.cwd);
    assert.equal((await readFile(join(m.cwd, f.file), "utf8")).trim(), f.value);
    await assert.rejects(readFile(join(project, f.file)), { code: "ENOENT" });
    assert.equal(observed.events.filter((e) => e.type === "delivery.dispatching").length, 1);
    git(m.cwd, "add", f.file);
    git(m.cwd, "commit", "-m", f.title);
    const branch = git(m.cwd, "branch", "--show-current");
    await send("parallel.deliverWorktree", {
      groupId: group.id, memberId: m.id, note: f.title + " delivered", tests: "Verified expected fixture marker by independent read.",
    });
    integration.push(branch);
  }
  assert.equal(git(project, "rev-parse", "HEAD"), baseline);
  report.checks.children = { count: 2, branches: integration, nativeWrites: true, parentHeadUnchangedAtDelivery: true };
  await save();

  const merge = "git merge --no-edit " + integration.join(" ");
  await send("task.sendPrompt", {
    taskId: p.task.id, prompt: "In this dedicated fixture run exactly this one shell command to integrate both branches: " +
      merge + ". Do not run another command. Then reply MERGED.",
  });
  const merged = await settle(p.task.id, (a) => {
    const t = a.detail?.toolCall, raw = t?.rawInput ?? {};
    return t?.kind === "execute" && (t.name === "shell" || t.name === undefined) &&
      raw.command === merge && t.title === merge &&
      (raw.cwd === undefined || raw.cwd === project) &&
      (raw.workdir === undefined || raw.workdir === project) &&
      (t.locations ?? []).every((loc) => loc.path === project) &&
      Object.keys(raw).every((key) => ["command", "cwd", "workdir"].includes(key));
  });
  assert.equal(merged.segments.at(-1).vendorSessionId, mainSession);
  for (const f of fixture) assert.equal((await readFile(join(project, f.file), "utf8")).trim(), f.value);
  const checked = (await r("parallel.get", { groupId: group.id })).group;
  assert(checked.members.every((m) => m.delivery.integrated));
  report.checks.integrated = { head: git(project, "rev-parse", "HEAD"), originalSession: true };
  await save();

  const { group: reviewDraft } = await send("parallel.prepare", {
    sourceTaskId: p.task.id, mode: "review", protection: "trusted", reviewScope: "latestTurn",
    prompt: "Read review.diff. Reply with the exact newly added marker from " + fixture[0].file + ". No other tools.",
    members: [{ providerId: "opencode", modelId: second.id }],
  });
  assert(reviewDraft.reviewDiff.text.includes(fixture[0].value));
  assert(reviewDraft.reviewDiff.text.includes(fixture[1].value));
  await writeFile(join(project, fixture[0].file), "changed after freeze");
  await send("parallel.confirm", { groupId: reviewDraft.id, digest: reviewDraft.digest });
  const review = await poll(async () => {
    const m = (await r("parallel.get", { groupId: reviewDraft.id })).group.members[0];
    if (m.status === "failed") throw Error(m.errorMessage || "review failed");
    return m.taskId && m;
  });
  const reviewed = await settle(review.taskId, readFileApproval(review.cwd, "review.diff"));
  assert(reviewed.events.some((e) => e.type === "agent.message" && e.payload.text.includes(fixture[0].value)));
  report.checks.review = { digest: reviewDraft.reviewDiff.digest, expectedMarkerInReply: true };
  await save();

  const seed = randomUUID();
  await writeFile(join(project, "handoff.txt"), seed + "\n");
  const { preview } = await send("workspace.prepareWorktree", { taskId: p.task.id, carryPaths: ["handoff.txt"] });
  const createTarget = { taskId: p.task.id, previewId: preview.id, digest: preview.digest, requestId: randomUUID() };
  const copies = await Promise.all([r("workspace.confirmWorktree", createTarget), r("workspace.confirmWorktree", createTarget)]);
  assert.equal(copies[0].worktree.cwd, copies[1].worktree.cwd);
  const cwd = copies[0].worktree.cwd;
  assert.equal((await readFile(join(cwd, "handoff.txt"), "utf8")).trim(), seed);
  async function handoff(toWorktreeCwd, modelId, note) {
    const { handoffDraft: next } = await send("handoff.preparePreview", {
      taskId: p.task.id, toWorktreeCwd, toProviderId: "opencode", toModelId: modelId, userExtraNote: note,
    });
    const params = { handoffId: next.id, digest: next.digest, requestId: randomUUID() };
    const [a, b] = await Promise.all([r("handoff.confirm", params), r("handoff.confirm", params)]);
    assert.equal(a.newSegment.id, b.newSegment.id);
    const current = await settle(p.task.id, readFileApproval(toWorktreeCwd, "handoff.txt"));
    assert.equal(current.task.cwd, toWorktreeCwd);
    const events = current.events.filter((e) => e.segmentId === a.newSegment.id);
    assert.equal(events.filter((e) => e.type === "delivery.dispatching").length, 1);
    return { current, events, session: current.segments.find((s) => s.id === a.newSegment.id).vendorSessionId };
  }
  const move = await handoff(cwd, second.id, "Read only handoff.txt in this worktree and reply with its exact marker.");
  assert.notEqual(move.session, mainSession);
  assert(move.events.some((e) => e.type === "agent.message" && e.payload.text.includes(seed)));
  const back = await handoff(project, first.id, "Reply only RETURNED. Do not use any tools.");
  assert.equal(back.session, mainSession);
  assert.equal(back.current.task.projectCwd, project);
  report.checks.relay = { worktreeChanges: 2, originalSession: true, sourceAndSelectedCopyVerified: true };
  report.passed = true;
} catch (e) {
  report.error = String(e.stack || e);
} finally {
  report.approvals = approvals;
  report.finishedAt = new Date().toISOString();
  await save();
  if (conn) {
    await conn.call("system.shutdown", { stopRunningTasks: true }).catch(() => {});
    conn.close();
  }
  if (child.exitCode === null) child.kill();
}
console.log(JSON.stringify({ passed: report.passed, checks: report.checks, error: report.error }));
process.exitCode = report.passed ? 0 : 1;
