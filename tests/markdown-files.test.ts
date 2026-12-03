import test from "node:test";
import assert from "node:assert/strict";
import { markdownFile, localDriveUrl } from "../packages/web/src/markdownFiles.ts";

test("Windows reply links open only files beneath the current project", () => {
  const root = "E:\\测试 QA";
  for (const link of ["E:/测试 QA/a.csv", "file:///e:/测试%20QA/a.csv", "a.csv",
    "E:\\测试 QA\\a.csv", "file:///E:/prior/a.csv"]) {
    assert.equal(markdownFile(localDriveUrl(link), root, "E:\\prior"), root + "\\a.csv");
  }
  for (const link of ["../a", "file://server/share/a", "C:/测试 QA/a", "E:/测试 QA-extra/a",
    "javascript:alert(1)", "a%5c..%5c..%5cx", "%2f../x", "a:stream", "a%00", "%zz", "#note", "."]) {
    assert.equal(markdownFile(localDriveUrl(link), root), null, link);
  }
});

test("POSIX relative links and relocated project paths retain their scope", () => {
  assert.equal(markdownFile("x%20y", "/tmp/a#1"), "/tmp/a#1/x y");
  assert.equal(markdownFile("file:///old/file", "/new", "/old"), "/new/file");
  assert.equal(markdownFile("/old-other/file", "/new", "/old"), null);
  assert.equal(markdownFile("../private", "/tmp/project"), null);
});
