import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createFiles } from "../packages/daemon/src/files.ts";
test("CSV pages, quoted records, whole-table sorting, file isolation and plain folder changes", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "glint-files-")),
    cwd = path.join(tmp, "work"),
    privateDir = path.join(tmp, "private");
  try {
    await mkdir(cwd);
    await mkdir(privateDir);
    const fs = createFiles(privateDir, async () => cwd);
    await fs.begin("a", cwd);
    const rows = ["id,note", '10,"two\nlines"', '2,"a,b"', "1,ok"];
    await writeFile(path.join(cwd, "t.csv"), rows.join("\n"));
    const view: any = await fs.call("fs.readFilePreview", {
      taskId: "a",
      path: "t.csv",
      requireTotal: true,
      csvLimit: 2,
    });
    assert.equal(view.totalRows, 3);
    assert.equal(view.rows[0][1], "two\nlines");
    assert.equal(view.hasMore, true);
    const sorted: any = await fs.call("fs.readFilePreview", {
      taskId: "a",
      path: "t.csv",
      sortColumn: 0,
    });
    assert.deepEqual(
      sorted.rows.map((r: string[]) => r[0]),
      ["1", "2", "10"],
    );
    const changes: any = await fs.call("fs.gitDiff", { taskId: "a" });
    assert.equal(changes.isGitRepo, false);
    assert.deepEqual(
      changes.files.map((v: any) => v.path),
      ["t.csv"],
    );
    await symlink(privateDir, path.join(cwd, "external"), "junction");
    await assert.rejects(
      fs.call("fs.listDir", { taskId: "a", dirPath: "external" }),
      /OUTSIDE/,
    );
    const results: any = await fs.call("fs.search", {
      taskId: "a",
      query: "t.csv",
    });
    assert.equal(results.entries.length, 1);
    await writeFile(path.join(cwd, "big.bam"), "synthetic");
    assert.equal(
      (
        (await fs.call("fs.readFilePreview", {
          taskId: "a",
          path: "big.bam",
        })) as any
      ).kind,
      "metadata",
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
