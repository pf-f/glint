import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync, realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttachmentUploads, verifyHostAttachment } from "../packages/daemon/src/attachment-upload.ts";
import { attachmentChunkBytes } from "../packages/protocol/src/attachment-upload.ts";
import { blocks } from "../packages/daemon/src/providers/session.ts";

const MiB = 1024 ** 2;
function host(t: TestContext) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "glint-host-upload-")));
  const cwd = join(dataDir, "workspace");
  mkdirSync(cwd);
  const uploads = createAttachmentUploads(dataDir);
  t.after(() => {
    uploads.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  function upload(name: string, bytes: Buffer, repeats = 1) {
    const { uploadId, reference } = uploads.call({ action: "begin", name, size: bytes.length * repeats });
    assert.ok(uploadId && reference);
    const base64 = bytes.toString("base64");
    for (let i = 0; i < repeats; i++)
      uploads.call({ action: "chunk", uploadId, offset: bytes.length * i, base64 });
    uploads.call({ action: "finish", uploadId });
    return { reference, dir: join(dataDir, "uploads", uploadId) };
  }
  return { dataDir, cwd, uploads, upload };
}

test("50 MiB attachments use a verified host path without embedding data in the task or prompt", (t) => {
  const { dataDir, cwd, uploads, upload } = host(t);
  const bytes = Buffer.alloc(attachmentChunkBytes, 97);
  const { reference, dir } = upload("实验数据.csv", bytes, 50 * MiB / bytes.length);
  const files = uploads.read(cwd, [reference, reference]);
  assert.equal(files[0].storage, "host_file");
  assert.equal(files[0].hostReference, reference);
  assert.equal(files[0].size, 50 * MiB);
  assert.ok(JSON.stringify(files).length < 1200);
  assert.throws(() => uploads.read(cwd, [reference, reference, reference]), { code: "ERR_ATTACHMENTS" });
  assert.throws(() => uploads.call({ action: "begin", name: "oversize", size: 50 * MiB + 1 }), { code: "ERR_ATTACHMENTS" });
  assert.equal(verifyHostAttachment(dataDir, files[0]), join(dir, "content"));
  assert.equal(statSync(join(dir, "content")).size, 50 * MiB);
  assert.deepEqual(readdirSync(cwd), []);
  const payload = blocks("Read the table", [files[0]], "codex", { dataDir });
  assert.ok(payload[1].text.includes(JSON.stringify(join(dir, "content"))));
  assert.ok(payload[1].text.includes("实验数据.csv"));
  assert.ok(JSON.stringify(payload).length < 1200);
});

test("binary documents are frozen outside the workspace and validated immediately before dispatch", (t) => {
  const { dataDir, cwd, uploads } = host(t);
  const name = "报告.pdf";
  const pdf = Buffer.from("%PDF-1.4\n\0hello");
  writeFileSync(join(cwd, name), pdf);
  const [attachment] = uploads.read(cwd, [name]);
  assert.equal(attachment.path, name);
  assert.equal(attachment.mimeType, "application/pdf");
  assert.equal(attachment.bytesBase64, "");
  assert.equal(attachment.sha256, createHash("sha256").update(pdf).digest("hex"));
  assert.deepEqual(uploads.read(cwd, [attachment]), [attachment]);
  const file = verifyHostAttachment(dataDir, attachment);
  assert.deepEqual(readdirSync(cwd), [name]);
  writeFileSync(join(cwd, name), "updated");
  assert.deepEqual(readFileSync(file), pdf);
  for (const provider of ["antigravity", "opencode", "codex"] as const) {
    const message = blocks("Review", [attachment], provider, { dataDir })[1];
    assert.ok(message.text.includes(JSON.stringify(file)));
    assert.equal(message.text.includes("hello"), false);
    assert.throws(() => blocks("Review", [attachment], provider, { dataDir, isolated: true }),
      { code: "ERR_ATTACHMENT_ISOLATED", delivery: "not_sent" });
  }
  assert.throws(() => verifyHostAttachment(dataDir, { ...attachment, hostReference: "upload:../:bad" }));
  writeFileSync(file, Buffer.alloc(pdf.length));
  assert.throws(() => blocks("Review", [attachment], "codex", { dataDir }),
    { code: "ERR_ATTACHMENT_CHANGED", delivery: "not_sent" });
});

test("a draft can refresh completed uploads after a restart, while inactive uploads expire", (t) => {
  const { dataDir, cwd, uploads, upload } = host(t);
  const { dir, reference } = upload("sample.txt", Buffer.from("hello"));
  const missing = reference.replace("sample", "absent");
  uploads.close();
  const age = (days: number) => {
    const date = new Date(Date.now() - days * 86400_000);
    for (const p of [join(dir, "content"), dir]) utimesSync(p, date, date);
  };
  age(2);
  const reopened = createAttachmentUploads(dataDir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.call({action: "retain", references: [reference, missing]}).missing, [missing]);
  assert.ok(Date.now() - statSync(dir).mtimeMs < 60_000);
  assert.equal(uploads.read(cwd, [reference])[0].bytesBase64, "aGVsbG8=");
  age(31);
  assert.deepEqual(reopened.call({action: "retain", references: [reference]}).missing, [reference]);
  assert.throws(() => reopened.read(cwd, [reference]), { code: "ERR_ATTACHMENT_UPLOAD_MISSING" });
  createAttachmentUploads(dataDir).close();
  assert.deepEqual(readdirSync(join(dataDir, "uploads")), []);
});

test("upload references reject modified source files and replaced links", (t) => {
  const { cwd, uploads, upload } = host(t);
  const { dir, reference } = upload("note.txt", Buffer.from("original"));
  const file = join(dir, "content");
  writeFileSync(file, "replaced");
  assert.throws(() => uploads.read(cwd, [reference]), { code: "ERR_ATTACHMENT_CHANGED" });
  const elsewhere = join(cwd, "sensitive");
  writeFileSync(elsewhere, "original");
  rmSync(file);
  linkSync(elsewhere, file);
  assert.throws(() => uploads.read(cwd, [reference]));
  if (process.platform !== "win32") {
    rmSync(file);
    symlinkSync(elsewhere, file);
    assert.throws(() => uploads.read(cwd, [reference]));
  }
});

test("chunk retries must match the staged bytes, and cancelled uploads leave no files", (t) => {
  const { dataDir, uploads } = host(t);
  const { uploadId } = uploads.call({ action: "begin", name: "file.xlsx", size: 50 * MiB });
  assert.ok(uploadId);
  const dir = join(dataDir, "uploads");
  const partial = join(dir, "." + uploadId, "content");
  assert.equal(statSync(partial).size, 0);
  const chunk = { action: "chunk" as const, uploadId, offset: 0, base64: "QQ==" };
  assert.deepEqual(uploads.call(chunk), { offset: 1 });
  assert.deepEqual(uploads.call(chunk), { offset: 1 });
  assert.throws(() => uploads.call({ ...chunk, base64: "Qg==" }), { code: "ERR_ATTACHMENT_UPLOAD" });
  assert.equal(statSync(partial).size, 1);
  uploads.call({ action: "cancel", uploadId });
  assert.deepEqual(readdirSync(dir), []);
  assert.throws(() => uploads.call({ action: "finish", uploadId }), { code: "ERR_ATTACHMENT_UPLOAD_MISSING" });
  uploads.call({ action: "begin", name: "orphan", size: 7 });
  uploads.close();
  assert.deepEqual(readdirSync(dir), []);
});

test("expired cache cleanup leaves unrelated directories and old-format active drafts alone", (t) => {
  const { dataDir, cwd, upload } = host(t);
  const { reference, dir } = upload("旧草稿.txt", Buffer.from("旧草稿"));
  rmSync(join(dir, "sha256"));
  const root = join(dataDir, "uploads");
  const other = join(root, ".unrelated");
  const abandoned = join(root, ".00000000-0000-0000-0000-000000000000");
  mkdirSync(other);
  mkdirSync(abandoned);
  const past = new Date(Date.now() - 2 * 86400_000);
  for (const path of [other, abandoned, dir]) utimesSync(path, past, past);
  const restored = createAttachmentUploads(dataDir);
  t.after(() => restored.close());
  assert.equal(Buffer.from(restored.read(cwd, [reference])[0].bytesBase64, "base64").toString(), "旧草稿");
  assert.ok(readdirSync(root).includes(".unrelated"));
  assert.ok(!readdirSync(root).includes(".00000000-0000-0000-0000-000000000000"));
});
