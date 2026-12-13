import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttachmentUploads } from "../packages/daemon/src/attachment-upload.ts";

test("uploads remain unavailable until complete and can be attached outside the workspace", () => {
  const home = mkdtempSync(join(tmpdir(), "glint-upload-test-"));
  try {
    const cwd = join(home, "workspace");
    mkdirSync(cwd);
    const uploads = createAttachmentUploads(home);
    const png = Buffer.from("89504e470d0a1a0a0000000049454e44ae426082", "hex");
    const { uploadId, reference } = uploads.call({ action: "begin", name: "截图.png", size: png.length });
    assert.ok(uploadId && reference);
    assert.throws(() => uploads.read(cwd, [reference]), { code: "ERR_ATTACHMENT_UPLOAD_MISSING" });
    const head = png.subarray(0, 8).toString("base64");
    uploads.call({ action: "chunk", uploadId, offset: 0, base64: head });
    uploads.call({ action: "chunk", uploadId, offset: 0, base64: head });
    assert.throws(() => uploads.call({ action: "finish", uploadId }), { code: "ERR_ATTACHMENT_UPLOAD" });
    uploads.call({ action: "chunk", uploadId, offset: 8, base64: png.subarray(8).toString("base64") });
    assert.equal(uploads.call({ action: "finish", uploadId }).reference, reference);
    assert.equal(uploads.call({ action: "finish", uploadId }).reference, reference);
    const [attachment] = createAttachmentUploads(home).read(cwd, [reference]);
    assert.equal(attachment.name, "截图.png");
    assert.equal(attachment.mimeType, "image/png");
    assert.equal(attachment.bytesBase64, png.toString("base64"));
    assert.equal(attachment.path, reference);
    const outside = join(home, "outside.txt");
    writeFileSync(outside, "secret");
    assert.throws(() => uploads.read(cwd, [outside]), { code: "ERR_OUTSIDE_WORKSPACE" });
    assert.throws(() => uploads.call({ action: "begin", name: "../outside.txt", size: 6 }), { code: "ERR_ATTACHMENT_UPLOAD" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
