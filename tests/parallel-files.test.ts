import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fsPromises from "node:fs/promises";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createParallelFiles } from "../packages/daemon/src/tasks/parallel-files.ts";
import { makeWritableForCleanup } from "../packages/daemon/src/tasks/parallel-files-storage.ts";
import { macDataAlias } from "./fixtures/mac-data-alias.ts";
const exec = promisify(execFile);
async function fixture(t: TestContext) {
  const tmp = await mkdtemp(join(tmpdir(), "glint-parfiles-")),
    root = join(tmp, "project"),
    data = join(tmp, "host");
  await mkdir(root);
  const files = createParallelFiles(data);
  t.after(async () => {
    await makeWritableForCleanup(tmp);
    await rm(tmp, { recursive: true, force: true });
  });
  const prepare = (locks: string[] = []) =>
    files.prepare({
      groupId: "group",
      projectRoot: root,
      branchIds: ["alpha", "beta"],
      protectedPaths: locks,
    });
  const compare = () => files.compare({ groupId: "group" });
  const read = (p: string) => readFile(join(root, p), "utf8");
  return { tmp, root, data, files, prepare, compare, read };
}
test("a reviewer can reuse the exact frozen material after the temporary source is removed", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "review.diff"), "frozen bytes\n");
  const { baselineDigest, branches } = await f.prepare();
  await rm(f.root, {recursive:true});
  await f.files.verifyReviewMember("group", "alpha", baselineDigest);
  await assert.rejects(f.files.verifyReviewMember("group", "alpha", "stale"), {code:"ERR_PARALLEL_STALE"});
  const cwd = branches[0].cwd;
  await writeFile(join(cwd, ".env"), "unexpected");
  await assert.rejects(f.files.verifyReviewMember("group", "alpha", baselineDigest), {code:"ERR_PARALLEL_STALE"});
  await rm(join(cwd, ".env"));
  await writeFile(join(cwd, "review.diff"), "changed bytes\n");
  await assert.rejects(f.files.verifyReviewMember("group", "alpha", baselineDigest), {code:"ERR_PARALLEL_STALE"});
});
test("macOS system aliases cannot make Host storage into a parallel project", async (t) => {
  const f = await fixture(t);
  await mkdir(f.data);
  const alias = macDataAlias(f.data);
  if (!alias) return t.skip("requires a macOS Data volume firmlink for the Host directory");
  const subdir = join(alias, "subdir");
  await mkdir(subdir);
  for (const projectRoot of [alias, subdir]) {
    await assert.rejects(f.files.prepare({
      groupId: "group", projectRoot, branchIds: ["alpha", "beta"], protectedPaths: [],
    }), { code: "ERR_PARALLEL_PATH" });
  }
  const group = await f.prepare();
  assert.equal(group.branches.length, 2);
});
test("plain folders prepare isolated same-version inputs, hidden project files and accountable exclusions", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, "raw"));
  await mkdir(join(f.root, "empty"));
  await writeFile(join(f.root, "raw", "source.tsv"), "a\t7\n");
  await writeFile(join(f.root, ".editorconfig"), "root=true\n");
  await writeFile(join(f.root, ".env"), "fixture");
  await mkdir(join(f.root, "node_modules"));
  await writeFile(join(f.root, "node_modules", "dep"), "omitted");
  await writeFile(join(f.root, "report"), "before");
  if (process.platform === "win32")
    await symlink(join(f.root, "raw"), join(f.root, "link"), "junction");
  else await symlink(join(f.root, "report"), join(f.root, "link"));
  const m = await f.prepare(["raw"]);
  assert.equal(m.git, false);
  assert.equal(m.filesCount, 3);
  assert.equal(m.branches.length, 2);
  for (const b of m.branches) {
    assert.equal(
      await readFile(join(b.cwd, "raw/source.tsv"), "utf8"),
      "a\t7\n",
    );
    assert.equal(
      await readFile(join(b.cwd, ".editorconfig"), "utf8"),
      "root=true\n",
    );
    assert.deepEqual(await readdir(join(b.cwd, "empty")), []);
    assert.deepEqual(b.protectedPaths, ["raw"]);
    assert.equal((await stat(join(b.cwd, "report"))).nlink, 1);
    assert.ok(!b.cwd.startsWith(f.data + "/"));
  }
  assert.deepEqual(
    m.excluded.map((x) => [x.path, x.reason]),
    [
      [".env", "credential"],
      ["link", "link"],
      ["node_modules", "metadata_or_cache"],
    ],
  );
  assert.equal(m.excluded.find((x) => x.path === "node_modules")?.size, 7);
  await writeFile(join(m.branches[0].cwd, "report"), "A");
  assert.equal(await f.read("report"), "before");
  assert.equal(
    await readFile(join(m.branches[1].cwd, "report"), "utf8"),
    "before",
  );
  assert.equal((await f.prepare(["raw"])).baselineDigest, m.baselineDigest);
  await assert.rejects(f.prepare([]), { code: "ERR_PARALLEL_REQUEST" });
  // Even a manually tampered copy cannot be merged into the protected source.
  await chmod(join(m.branches[0].cwd, "raw/source.tsv"), 0o600);
  await writeFile(join(m.branches[0].cwd, "raw/source.tsv"), "tamper");
  await assert.rejects(f.compare(), { code: "ERR_PARALLEL_PROTECTED" });
  assert.equal(await f.read("raw/source.tsv"), "a\t7\n");
});
test("dirty Git work content and untracked sources are prepared without touching index, refs or working tree", async (t) => {
  const f = await fixture(t),
    git = (...args: string[]) => exec("git", ["-C", f.root, ...args]);
  await git("init", "-q");
  await writeFile(join(f.root, "tracked"), "staged");
  await writeFile(join(f.root, ".gitignore"), "*.scratch\n");
  await git("add", "tracked", ".gitignore");
  await writeFile(join(f.root, "tracked"), "dirty");
  await writeFile(join(f.root, "new"), "untracked");
  await writeFile(join(f.root, "bad.scratch"), "cache");
  const index = await readFile(join(f.root, ".git/index"));
  const m = await f.prepare();
  assert.equal(m.git, true);
  for (const b of m.branches) {
    assert.equal(await readFile(join(b.cwd, "tracked"), "utf8"), "dirty");
    assert.equal(await readFile(join(b.cwd, "new"), "utf8"), "untracked");
    assert.equal(await lstat(join(b.cwd, ".git")).catch(() => null), null);
  }
  assert.ok(
    m.excluded.some(
      (x) => x.path === "bad.scratch" && x.reason === "git_ignored",
    ),
  );
  await writeFile(join(m.branches[0].cwd, "only.scratch"), "ignored");
  assert.equal((await f.compare()).files.length, 0);
  assert.deepEqual(await readFile(join(f.root, ".git/index")), index);
});
test("chosen text hunks preserve CRLF and external edits; receipts are idempotent, undo refuses changed targets", async (t) => {
  const f = await fixture(t),
    before = "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n";
  await writeFile(join(f.root, "notes.txt"), before);
  const g = await f.prepare();
  await writeFile(
    join(g.branches[0].cwd, "notes.txt"),
    before.replace("one", "Alpha"),
  );
  await writeFile(
    join(g.branches[1].cwd, "notes.txt"),
    before.replace("five", "Beta"),
  );
  await writeFile(join(f.root, "notes.txt"), before.replace("three", "User"));
  const preview = await f.compare(),
    v = preview.files[0];
  assert.equal(v.kind, "text");
  assert.equal(v.hunks.length, 3);
  const params = {
    groupId: "group",
    expectedDigest: preview.digest,
    requestId: "edit",
    selections: [
      {
        path: "notes.txt",
        hunks: v.hunks
          .filter((h) => h.base.startsWith("one") || h.base.startsWith("five"))
          .map((h) => ({
            id: h.id,
            source: h.base.startsWith("one") ? "alpha" : "beta",
          })),
      },
    ],
  };
  const r = await f.files.apply(params),
    intended = "Alpha\r\ntwo\r\nUser\r\nfour\r\nBeta\r\n";
  assert.equal(await f.read("notes.txt"), intended);
  assert.equal(r.status, "applied");
  assert.equal((await f.files.apply(params)).mergeId, r.mergeId);
  await assert.rejects(
    f.files.apply({
      ...params,
      selections: [{ path: "notes.txt", hunks: [] }],
    }),
    { code: "ERR_PARALLEL_REQUEST" },
  );
  await writeFile(join(f.root, "notes.txt"), "later external edit");
  await assert.rejects(
    f.files.undo({ groupId: "group", mergeId: r.mergeId, requestId: "undo" }),
    { code: "ERR_PARALLEL_STALE" },
  );
  assert.equal(await f.read("notes.txt"), "later external edit");
  await writeFile(join(f.root, "notes.txt"), intended);
  assert.equal(
    (
      await f.files.undo({
        groupId: "group",
        mergeId: r.mergeId,
        requestId: "undo",
      })
    ).status,
    "undone",
  );
  assert.equal(await f.read("notes.txt"), before.replace("three", "User"));
});
test("CSV hunk boundaries are whole logical records; malformed, reordered, or duplicate keys fall back to whole-file selection", async (t) => {
  const f = await fixture(t),
    csv = 'id,note\r\n1,"first\nfield"\r\n2,"x,y"\r\n3,last\r\n';
  await writeFile(join(f.root, "table.csv"), csv);
  const g = await f.prepare();
  await writeFile(
    join(g.branches[0].cwd, "table.csv"),
    csv.replace("first\nfield", "alpha\nline"),
  );
  await writeFile(
    join(g.branches[1].cwd, "table.csv"),
    csv.replace('"x,y"', '"p,""q"""'),
  );
  const p = await f.compare(),
    v = p.files[0];
  assert.equal(v.kind, "csv");
  assert.equal(v.hunks.length, 2);
  assert.equal(v.hunks[0].base, '1,"first\nfield"\r\n');
  await f.files.apply({
    groupId: "group",
    expectedDigest: p.digest,
    requestId: "csv",
    selections: [
      {
        path: "table.csv",
        hunks: v.hunks.map((h, i) => ({
          id: h.id,
          source: i === 0 ? "alpha" : "beta",
        })),
      },
    ],
  });
  assert.equal(
    await f.read("table.csv"),
    csv.replace("first\nfield", "alpha\nline").replace('"x,y"', '"p,""q"""'),
  );
  await writeFile(
    join(g.branches[0].cwd, "table.csv"),
    "id,note\n1,one\n1,two\n",
  );
  assert.equal((await f.compare()).files[0].kind, "whole");
});
test("binary rename, delete, executable-mode change, new nested file and save-as are reversible; stale previews never overwrite", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "old.bin"), Buffer.from([0, 65]));
  await writeFile(join(f.root, "script"), "run\n", { mode: 0o644 });
  await writeFile(join(f.root, "remove.txt"), "remove");
  const g = await f.prepare(),
    c = g.branches[0].cwd;
  await rename(join(c, "old.bin"), join(c, "new.bin"));
  // Windows has no POSIX executable bit. Keep a real change on this path for
  // the stale-preview, selection, and undo checks.
  if (process.platform === "win32") await writeFile(join(c, "script"), "run changed\n");
  else await chmod(join(c, "script"), 0o755);
  await rm(join(c, "remove.txt"));
  await mkdir(join(c, "sub"));
  await writeFile(join(c, "sub/out"), "result");
  const p = await f.compare();
  assert.equal(
    p.files.find((x) => x.path === "new.bin")!.branches[0].renamedFrom,
    "old.bin",
  );
  const selection = p.files.map((v) => ({
    path: v.path,
    source: "alpha",
    ...(v.path === "sub/out" ? { saveAs: "published/out" } : {}),
  }));
  await writeFile(join(f.root, "script"), "changed");
  await assert.rejects(
    f.files.apply({
      groupId: "group",
      requestId: "bad",
      expectedDigest: p.digest,
      selections: selection,
    }),
    { code: "ERR_PARALLEL_STALE" },
  );
  assert.equal(await f.read("remove.txt"), "remove");
  await writeFile(join(f.root, "script"), "run\n");
  const a = await f.files.apply({
    groupId: "group",
    requestId: "ok",
    expectedDigest: p.digest,
    selections: selection,
  });
  assert.deepEqual(
    await readFile(join(f.root, "new.bin")),
    Buffer.from([0, 65]),
  );
  assert.equal(await f.read("published/out"), "result");
  if (process.platform === "win32") assert.equal(await f.read("script"), "run changed\n");
  else assert.equal((await stat(join(f.root, "script"))).mode & 0o111, 0o111);
  await f.files.undo({
    groupId: "group",
    requestId: "undo",
    mergeId: a.mergeId,
  });
  assert.ok(await lstat(join(f.root, "old.bin")));
  assert.equal(await lstat(join(f.root, "published")).catch(() => null), null);
  assert.equal(await f.read("remove.txt"), "remove");
  assert.equal(await f.read("script"), "run\n");
  assert.equal((await stat(join(f.root, "script"))).mode & 0o111, 0);
});
test("selections cannot escape, target protected paths, replace aliases or silently drop intervening changes", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, "lock"));
  await writeFile(join(f.root, "lock/input"), "r");
  await writeFile(join(f.root, "memo"), "same");
  const g = await f.prepare(["lock"]);
  await writeFile(join(g.branches[0].cwd, "memo"), "branch");
  const p = await f.compare();
  const apply = (saveAs: string, requestId: string) =>
    f.files.apply({
      groupId: "group",
      expectedDigest: p.digest,
      requestId,
      selections: [{ path: "memo", source: "alpha", saveAs }],
    });
  for (const target of [
    "../escape",
    "lock/input",
    "LOCK/no",
    ".git/info",
    "file:stream",
  ])
    await assert.rejects(apply(target, "no" + target));
  await symlink(f.tmp, join(f.root, "alias"), "junction");
  await assert.rejects(apply("alias/z", "link"));
  assert.equal(await lstat(join(f.tmp, "z")).catch(() => null), null);
  await link(join(f.root, "memo"), join(f.tmp, "other"));
  await assert.rejects(
    f.files.apply({
      groupId: "group",
      expectedDigest: p.digest,
      requestId: "alias",
      selections: [{ path: "memo", source: "alpha" }],
    }),
  );
  assert.equal(await f.read("memo"), "same");
});
test("staged sync holds write access through final permissions, rolls back on denial, and leaves read-only objects intact", async (t) => {
  const f = await fixture(t);
  const names = ["one.bin", "two.bin"];
  for (const name of names) await writeFile(join(f.root, name), "original " + name);
  const group = await f.prepare();
  const member = group.branches[0].cwd;
  const bytes = Buffer.alloc(256 * 1024 + 17, 7);
  bytes[0] = 0;
  await writeFile(join(member, names[0]), "first change");
  await writeFile(join(member, names[1]), bytes);
  await chmod(join(member, names[1]), 0o444);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const object = join(f.data, "parallel-files", "group", "objects", hash);
  await writeFile(object, bytes, { flag: "wx" });
  await chmod(object, 0o444);
  const preview = await f.compare();
  const params = { groupId: "group", expectedDigest: preview.digest, selections: names.map(path => ({ path, source: "alpha" })) };

  // Reproduce the Windows handle access requirement even on POSIX CI.
  const openFile = fsPromises.open.bind(fsPromises);
  let syncCount = 0;
  const patch = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof openFile>) => {
    const handle = await openFile(...args);
    if (typeof args[0] !== "string" || !/[\\/]\.glint-merge-[\da-f]+-new$/.test(args[0])) return handle;
    const flags = args[1];
    const writeAccess = typeof flags === "number" ? !!(flags & (constants.O_WRONLY | constants.O_RDWR)) : /[wa+]/.test(String(flags));
    const sync = handle.sync.bind(handle);
    t.mock.method(handle, "sync", async () => {
      assert.ok(writeAccess, "FlushFileBuffers requires write access on the staged file");
      if (++syncCount === 2) throw Object.assign(Error("denied"), { code: "EACCES", syscall: "fsync" });
      await sync();
    });
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.files.apply({ ...params, requestId: "sync-denied" }), { code: "ERR_PARALLEL_SYNC" });
  for (const name of names) assert.equal(await f.read(name), "original " + name);
  assert.equal((await f.files.recover("group")).merges[0].status, "rolled_back");

  const applied = await f.files.apply({ ...params, requestId: "sync-retry" });
  assert.deepEqual(await readFile(join(f.root, names[1])), bytes);
  assert.equal((await stat(join(f.root, names[1]))).mode & 0o200, 0);
  assert.equal((await stat(object)).mode & 0o200, 0);
  assert.equal((await f.files.undo({ groupId: "group", mergeId: applied.mergeId, requestId: "undo-sync" })).status, "undone");
  for (const name of names) assert.equal(await f.read(name), "original " + name);
});

test("a process exiting inside a multi-file installation rolls back after restart, never reuses the failed dispatch token", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "one"), "old1");
  await writeFile(join(f.root, "two"), "old2");
  const g = await f.prepare();
  const a = g.branches[0].cwd;
  await writeFile(join(a, "one"), "new1");
  await writeFile(join(a, "two"), "new2");
  const p = await f.compare(),
    params = {
      groupId: "group",
      expectedDigest: p.digest,
      requestId: "kill-before-log",
      selections: [
        { path: "one", source: "alpha" },
        { path: "two", source: "alpha" },
      ],
    };
  // This child terminates immediately after the real atomic installation of the first pathname,
  // before the journal can record completion. The recovery process sees only on-disk state.
  const worker = `
 import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
 const link=fs.promises.link;fs.promises.link=async function(src,dest){await link.call(this,src,dest);if(dest===process.env.TEST_TARGET)process.exit(74);};syncBuiltinESMExports();
 const {createParallelFiles}=await import('./packages/daemon/src/tasks/parallel-files.ts');await createParallelFiles(process.env.TEST_DATA).apply(JSON.parse(process.env.TEST_PARAMS));`;
  await assert.rejects(
    exec(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", worker],
      {
        env: {
          ...process.env,
          TEST_TARGET: join(g.projectRoot, "one"),
          TEST_DATA: f.data,
          TEST_PARAMS: JSON.stringify(params),
        },
      },
    ),
    (e) => (e as { code: number }).code === 74,
  );
  assert.equal(await f.read("one"), "new1");
  assert.equal(await f.read("two"), "old2");
  const recovered = await createParallelFiles(f.data).recover("group");
  assert.equal(recovered.merges[0].status, "rolled_back");
  assert.equal(await f.read("one"), "old1");
  assert.equal(await f.read("two"), "old2");
  assert.equal((await f.files.apply(params)).status, "rolled_back");
  const r = await f.files.apply({ ...params, requestId: "new-explicit-op" });
  assert.equal(r.status, "applied");
  assert.equal(await f.read("two"), "new2");
});
test(
  "Mac detects an open writer before applying any path in a batch",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await fixture(t);
    await writeFile(join(f.root, "live"), "before");
    const g = await f.prepare();
    await writeFile(join(g.branches[0].cwd, "live"), "after");
    const p = await f.compare();
    const native = await import("node:fs/promises");
    const fd = await native.open(join(f.root, "live"), "r+");
    try {
      await assert.rejects(
        f.files.apply({
          groupId: "group",
          expectedDigest: p.digest,
          requestId: "busy",
          selections: [{ path: "live", source: "alpha" }],
        }),
        { code: "ERR_PARALLEL_FILE_BUSY" },
      );
      assert.equal(await f.read("live"), "before");
    } finally {
      await fd.close();
    }
  },
);

test("opaque formats and invalid UTF-8 stay whole; CSV alternatives preserve final record boundaries and cleanup is explicit", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "print.pdf"), "%PDF-1.7 old");
  await writeFile(join(f.root, "unknown"), Buffer.from([0xff, 10]));
  await writeFile(join(f.root, "rows.csv"), "id,value\r\n1,first");
  const g = await f.prepare();
  await writeFile(join(g.branches[0].cwd, "print.pdf"), "%PDF-1.7 new");
  await writeFile(join(g.branches[0].cwd, "unknown"), Buffer.from([0xfe, 10]));
  await writeFile(join(g.branches[0].cwd, "rows.csv"), "id,value\r\n1,Alpha");
  await writeFile(
    join(g.branches[1].cwd, "rows.csv"),
    "id,value\r\n1,first\r\n2,second",
  );
  const p = await f.compare();
  assert.equal(p.files.find((x) => x.path === "print.pdf")?.kind, "binary");
  assert.equal(p.files.find((x) => x.path === "unknown")?.kind, "binary");
  const csv = p.files.find((x) => x.path === "rows.csv")!;
  await f.files.apply({
    groupId: "group",
    expectedDigest: p.digest,
    requestId: "eof",
    selections: [
      {
        path: "rows.csv",
        hunks: csv.hunks.map((h) => ({
          id: h.id,
          source: h.start === h.end ? "beta" : "alpha",
        })),
      },
    ],
  });
  assert.equal(await f.read("rows.csv"), "id,value\r\n1,Alpha\r\n2,second");
  await f.files.cleanup("group");
  await f.files.cleanup("group");
  assert.equal(await lstat(g.branches[0].cwd).catch(() => null), null);
  assert.equal(await f.read("rows.csv"), "id,value\r\n1,Alpha\r\n2,second");
});

test("the free-space preflight refuses a group before publishing any member and can be retried", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "input"), "unchanged");
  // Node has no portable unprivileged way to allocate a tiny quota-controlled volume.
  // Only the free-block measurement is substituted; snapshot writes and cleanup are real.
  const script = `
    import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
    fs.promises.statfs=async()=>({bavail:0n,bsize:4096n});syncBuiltinESMExports();
    const {createParallelFiles}=await import('./packages/daemon/src/tasks/parallel-files.ts');
    const files=createParallelFiles(process.env.TEST_DATA);
    try { await files.prepare({groupId:'group',projectRoot:process.env.TEST_ROOT,branchIds:['alpha','beta']});process.exitCode=2; }
    catch(e) { console.log(e.code);if(e.code!=='ERR_PARALLEL_SPACE')process.exitCode=3; }`;
  const child = await exec(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { env: { ...process.env, TEST_DATA: f.data, TEST_ROOT: f.root } },
  );
  assert.match(child.stdout, /ERR_PARALLEL_SPACE/);
  assert.equal(
    await lstat(join(f.data, "parallel-files", "group")).catch(() => null),
    null,
  );
  assert.equal(await f.read("input"), "unchanged");
  const m = await f.prepare();
  assert.equal(m.branches.length, 2);
});
