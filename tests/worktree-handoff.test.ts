import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  chmod,
  stat,
  readFile,
  realpath,
  rm,
  writeFile,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createFiles } from "../packages/daemon/src/files.ts";
import {
  createWorktree,
  describeGitState,
  validateWorktree,
} from "../packages/daemon/src/tasks/worktrees.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
async function fixture(t: { after(fn: () => unknown): void }) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "glint-worktrees-")),
  );
  // SQLite and ConPTY keep handles open. Release them before removing their cwd.
  const cleanup: (() => void)[] = [];
  t.after(async () => {
    for (const close of cleanup) close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = join(root, "original"),
    b = join(root, "alternate");
  await mkdir(a);
  git(a, "init", "-q");
  await writeFile(join(a, "same.txt"), "original\n");
  await writeFile(join(a, "obsolete"), "initial\n");
  git(a, "add", "--", "same.txt", "obsolete");
  git(
    a,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@invalid.test",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture baseline",
  );
  return { root, a, b, cleanup };
}
test("managed worktree carries staged, unstaged, untracked and removed files without changing original index or HEAD", async (t) => {
  const { a, b } = await fixture(t);
  await writeFile(join(a, "same.txt"), "staged\n");
  git(a, "add", "same.txt");
  await writeFile(join(a, "same.txt"), "unsaved in index\n");
  await unlink(join(a, "obsolete"));
  await writeFile(join(a, "new file"), "untracked Ω\n");
  await writeFile(join(a, ".env"), "fixture secret\n");
  const index = await readFile(join(a, ".git", "index")),
    before = await describeGitState(a);
  const created = await createWorktree(a, b, {
    branch: "glint/test-member",
    carryChanges: true,
    expectedDigest: before.digest,
    base: before.head,
  });
  assert.equal(created.branch, "glint/test-member");
  assert.equal(git(b, "show", ":same.txt"), "staged\n");
  assert.equal(
    await readFile(join(b, "same.txt"), "utf8"),
    "unsaved in index\n",
  );
  assert.equal(await readFile(join(b, "new file"), "utf8"), "untracked Ω\n");
  await assert.rejects(readFile(join(b, ".env")), { code: "ENOENT" });
  await assert.rejects(readFile(join(b, "obsolete")), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(a, ".git", "index")), index);
  assert.equal(git(a, "rev-parse", "HEAD").trim(), before.head);
  assert.equal((await describeGitState(a)).digest, before.digest);
  await assert.rejects(createWorktree(a, b, { branch: "glint/other" }));
  await assert.rejects(validateWorktree(a, tmpdir()));
});

test("managed worktree preserves LF and CRLF changed bytes side by side with Git autocrlf enabled", async t => {
  const {a, b} = await fixture(t);
  git(a, "config", "core.autocrlf", "true");
  git(a, "config", "core.safecrlf", "false");
  await writeFile(join(a, "same.txt"), "index\n");
  git(a, "add", "same.txt");
  await writeFile(join(a, "same.txt"), "disk\n");
  await writeFile(join(a, "obsolete"), "other\r\n");
  const before = await describeGitState(a);
  const after = await createWorktree(a, b, {carryChanges:true});
  assert.deepEqual(after.changes, before.changes);
  assert.equal(after.indexDigest, before.indexDigest);
  assert.equal(await readFile(join(b, "same.txt"), "utf8"), "disk\n");
  assert.equal(await readFile(join(b, "obsolete"), "utf8"), "other\r\n");
  assert.equal((await describeGitState(a)).digest, before.digest);
});

test("worktree carries mixed endings and staged renames/deletions without normalizing bytes twice", async t => {
  const {a, b} = await fixture(t);
  git(a, "config", "core.autocrlf", "input");
  git(a, "config", "core.safecrlf", "false");
  git(a, "mv", "same.txt", "renamed.txt");
  git(a, "rm", "obsolete");
  await writeFile(join(a, ".gitattributes"), "foo text eol=crlf\nbar text eol=lf\n");
  const files = {foo: "abc\n", bar: "abc\r\n", input: "stage\r\n", "renamed.txt": "a\r\nb\n"};
  for (const [file, body] of Object.entries(files)) await writeFile(join(a, file), body);
  git(a, "add", ".gitattributes", "foo", "bar", "input");
  const before = await describeGitState(a);
  const after = await createWorktree(a, b, {carryChanges:true});
  assert.deepEqual(after.changes, before.changes);
  assert.equal(after.indexDigest, before.indexDigest);
  for (const [file, body] of Object.entries(files))
    assert.equal(await readFile(join(b, file), "utf8"), body);
  for (const deleted of ["same.txt", "obsolete"])
    await assert.rejects(readFile(join(b, deleted)), {code:"ENOENT"});
  assert.equal((await describeGitState(a)).digest, before.digest);
});

test("partial carry keeps unselected tracked paths at HEAD and preserves binary bytes and modes", async t => {
  const { a, b } = await fixture(t);
  const binary = "样本 bin";
  const bytes = Buffer.from([0, 13, 10, 255]);
  await writeFile(join(a, binary), bytes);
  if (process.platform !== "win32") await chmod(join(a, binary), 0o755);
  await writeFile(join(a, "obsolete"), "other staged change\n");
  git(a, "add", binary, "obsolete");
  const before = await describeGitState(a);
  const after = await createWorktree(a, b, { carryChanges: [binary] });
  assert.deepEqual(after.changedPaths, [binary]);
  assert.deepEqual(await readFile(join(b, binary)), bytes);
  assert.equal((await stat(join(b, binary))).mode, (await stat(join(a, binary))).mode);
  assert.equal(git(b, "show", ":obsolete"), "initial\n");
  assert.equal((await readFile(join(b, "obsolete"), "utf8")).trimEnd(), "initial");
  assert.equal((await describeGitState(a)).digest, before.digest);
});

test("a sparse checkout cannot expand to a full tree while carrying tracked changes", async t => {
  const { a, b } = await fixture(t);
  git(a, "sparse-checkout", "set", "--no-cone", "/same.txt");
  await writeFile(join(a, "same.txt"), "edited\n");
  const before = await describeGitState(a);
  await assert.rejects(createWorktree(a, b, {carryChanges: true}), {code: "ERR_WORKTREE_UNAVAILABLE"});
  await assert.rejects(stat(b), {code: "ENOENT"});
  assert.equal((await describeGitState(a)).digest, before.digest);
});

test("same task freezes worktree and attaches source bytes; returns to its own session; stale, locked and duplicate requests do not dispatch", async (t) => {
  const { a, b, root, cleanup } = await fixture(t);
  await createWorktree(a, b, { branch: "glint/alternate" });
  await writeFile(join(b, "same.txt"), "alternate\n");
  const opens: any[] = [],
    calls: {
      cwd: string;
      file: string;
      session: string;
      attachment?: string;
    }[] = [];
  const captures: any[] = [];
  const svc = createTaskService({
    dataDir: join(root, "state"),
    adapter: {
      async open(p) {
        opens.push(p);
        const session = p.vendorSessionId ?? "native-" + opens.length;
        return {
          vendorSessionId: session,
          loadSession: true,
          close: async () => {},
          interrupt: async () => {},
          async send(_prompt, files) {
            calls.push({
              cwd: p.cwd,
              file: await readFile(join(p.cwd, "same.txt"), "utf8"),
              session,
              attachment: files?.[0]?.bytesBase64,
            });
            return {
              status: "completed",
              text: "read file",
              vendorSessionId: session,
              vendorTurnId: "t" + calls.length,
            };
          },
        };
      },
    },
    captureReview: async (stage, input) => {
      captures.push({ stage, ...input });
    },
    beforeFirstTurn: ({ taskId, cwd }) => files.begin(taskId, cwd),
  });
  const files = createFiles(root, async (id: string) => {
    const { task } = (await svc.call("task.open", { taskId: id })) as any;
    return { cwd: task.cwd, projectCwd: task.projectCwd };
  });
  cleanup.push(() => svc.close());
  const call = (m: string, p: any) => svc.call(m, p) as Promise<any>;
  const { task } = await call("task.create", {
    cwd: a,
    providerId: "codex",
    modelId: "fixture",
    initialPrompt: "read",
  });
  await svc.waitForIdle();
  const list = await call("workspace.listWorktrees", { taskId: task.id });
  assert.deepEqual(list.worktrees.map((w: any) => w.cwd).sort(), [a, b].sort());
  async function prepare(to: string, extra: any = {}) {
    return (
      await call("handoff.preparePreview", {
        taskId: task.id,
        toProviderId: "codex",
        toWorktreeCwd: to,
        ...extra,
      })
    ).handoffDraft;
  }
  const confirm = (h: any) =>
    call("handoff.confirm", { handoffId: h.id, digest: h.digest });
  const canceled = await prepare(b);
  await call("handoff.cancel", { handoffId: canceled.id });
  const stale = await prepare(b);
  await writeFile(join(b, "same.txt"), "changed independently\n");
  await assert.rejects(confirm(stale), { code: "ERR_HANDOFF_STALE" });
  assert.equal(opens.length, 1);
  const h = await prepare(b, { attachments: [{ path: "same.txt" }] });
  assert.equal(h.branch.mode, "new");
  assert.equal(h.worktree.sourceCwd, a);
  assert.equal(h.worktree.targetCwd, b);
  const [first, duplicate] = await Promise.all([confirm(h), confirm(h)]);
  assert.equal(first.newSegment.id, duplicate.newSegment.id);
  await svc.waitForIdle();
  assert.equal(
    calls[1].attachment,
    Buffer.from("original\n").toString("base64"),
  );
  assert.equal(calls[1].file, "changed independently\n");
  const bView = await call("task.open", { taskId: task.id });
  assert.equal(bView.task.projectCwd, a);
  assert.equal(bView.task.cwd, b);
  await writeFile(join(b, "b-only"), "separate\n");
  assert.ok(
    (
      (await files.call("fs.changedFiles", { taskId: task.id })) as any
    ).files.some((f: any) => f.path === "b-only"),
  );
  const back = await prepare(a);
  assert.equal(back.branch.mode, "resume");
  await confirm(back);
  await svc.waitForIdle();
  assert.deepEqual(
    calls.map((c) => c.cwd),
    [a, b, a],
  );
  assert.deepEqual(
    calls.map((c) => c.session),
    ["native-1", "native-2", "native-1"],
  );
  assert.equal(opens[0].storageScopeId, opens[2].storageScopeId);
  assert.notEqual(opens[0].storageScopeId, opens[1].storageScopeId);
  assert.deepEqual(
    (await call("task.open", { taskId: task.id })).segments.map(
      (s: any) => s.cwd,
    ),
    [a, b, a],
  );
  assert.ok(
    !(
      (await files.call("fs.changedFiles", { taskId: task.id })) as any
    ).files.some((f: any) => f.path === "b-only"),
  );
  assert.deepEqual(
    captures.map((c) => [c.stage, c.cwd]),
    [
      ["before", a],
      ["after", a],
      ["before", b],
      ["after", b],
      ["before", a],
      ["after", a],
    ],
  );
  await mkdir(join(a, "raw"));
  await call("fs.setProtectedPaths", {
    taskId: task.id,
    protectedPaths: ["raw"],
  });
  await assert.rejects(prepare(b), { code: "ERR_WORKTREE_PROTECTED" });
  assert.equal(opens.length, 3);
});

test("an explicit frozen managed-worktree preview copies only selected changes once, without dispatching a model", async (t) => {
  const { a, root, cleanup } = await fixture(t);
  const { randomUUID } = await import("node:crypto");
  let opens = 0;
  const service = createTaskService({
    dataDir: join(root, "state"),
    adapter: {
      async open() {
        opens++;
        return {
          vendorSessionId: randomUUID(),
          loadSession: true,
          send: async () => ({ status: "completed", text: "done" }),
          close: async () => {},
          interrupt: async () => {},
        };
      },
    },
  });
  cleanup.push(() => service.close());
  const call = (m: string, p: any) => service.call(m, p) as Promise<any>;
  const initial = await call("task.create", {
    cwd: a,
    initialPrompt: "read",
    providerId: "codex",
    modelId: "fixture",
  });
  await service.waitForIdle();
  const taskId = initial.task.id;
  await writeFile(join(a, "one"), "chosen\n");
  await writeFile(join(a, "two"), "not selected\n");
  const list = await call("workspace.listWorktrees", { taskId });
  assert.ok(list.canCreate && list.changes.some((c: any) => c.path === "one"));
  const first = await call("workspace.prepareWorktree", {
    taskId,
    carryPaths: ["one"],
    branchName: "glint/explicit",
  });
  await assert.rejects(readFile(join(first.preview.targetCwd, "one")), {
    code: "ENOENT",
  });
  await writeFile(join(a, "one"), "edited after preview\n");
  await assert.rejects(
    call("workspace.confirmWorktree", {
      taskId,
      previewId: first.preview.id,
      digest: first.preview.digest,
    }),
    { code: "ERR_HANDOFF_STALE" },
  );
  const newPreview = await call("workspace.prepareWorktree", {
    taskId,
    carryPaths: ["one"],
    branchName: "glint/explicit",
    requestId: "fixed-preview",
  });
  const request = {
    taskId,
    previewId: newPreview.preview.id,
    digest: newPreview.preview.digest,
  };
  const [ready, duplicate] = await Promise.all([
    call("workspace.confirmWorktree", { ...request, requestId: "first" }),
    call("workspace.confirmWorktree", { ...request, requestId: "second" }),
  ]);
  assert.deepEqual(ready, duplicate);
  assert.deepEqual(await call("workspace.confirmWorktree", request), ready);
  assert.equal(ready.worktree.branch, "glint/explicit");
  assert.equal(
    await readFile(join(ready.worktree.cwd, "one"), "utf8"),
    "edited after preview\n",
  );
  await assert.rejects(readFile(join(ready.worktree.cwd, "two")), {
    code: "ENOENT",
  });
  assert.equal((await call("task.open", { taskId })).task.cwd, a);
  assert.equal(opens, 1);
});

test("terminal keeps distinct PTYs for two worktrees of one task and rejects stale input", async (t) => {
  const { a, b, cleanup } = await fixture(t);
  await createWorktree(a, b, { branch: "glint/term" });
  const { createTerminals } =
    await import("../packages/daemon/src/terminal.ts");
  let cwd = a;
  // A fixed test shell keeps personal interactive startup scripts out of this cwd assertion.
  const prior = process.env.SHELL;
  if (process.platform !== "win32") process.env.SHELL = "/bin/sh";
  t.after(() => {
    if (prior === undefined) delete process.env.SHELL;
    else process.env.SHELL = prior;
  });
  const terms = createTerminals(
    async () => ({ task: { cwd }, segments: [{}] }),
    async () => ({}),
    () => {},
  );
  cleanup.push(() => terms.close());
  const original = await terms.call("terminal.open", { taskId: "one" });
  cwd = b;
  const alternate = await terms.call("terminal.open", { taskId: "one" });
  assert.notEqual(alternate.terminalId, original.terminalId);
  await assert.rejects(
    terms.call("terminal.write", {
      terminalId: original.terminalId,
      data: "echo wrong > misrouted\n",
    }),
    /ERR_TERMINAL_WORKSPACE_CHANGED/,
  );
  await terms.call("terminal.write", {
    terminalId: alternate.terminalId,
    data:
      process.platform === "win32"
        ? "echo hello > terminal-location.txt\r"
        : "printf hello > terminal-location.txt\n",
  });
  let content = "";
  for (let i = 0; i < 100 && !content; i++) {
    content = await readFile(join(b, "terminal-location.txt"), "utf8").catch(
      () => "",
    );
    if (!content) await new Promise((res) => setTimeout(res, 40));
  }
  assert.equal(content.trim(), "hello");
  await assert.rejects(readFile(join(a, "terminal-location.txt")), {
    code: "ENOENT",
  });
  cwd = a;
  assert.equal(
    (await terms.call("terminal.open", { taskId: "one" })).terminalId,
    original.terminalId,
  );
});
