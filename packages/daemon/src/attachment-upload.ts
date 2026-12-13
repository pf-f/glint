import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { attachmentLimits } from "../../core/src/attachments.ts";
import { hashAttachmentFile, readAttachments } from "../../core/src/handoff.ts";
import {
  attachmentChunkBytes,
  attachmentReference,
  parseAttachmentReference,
  uploadIdPattern,
  validAttachmentName,
  type AttachmentUploadRequest,
  type AttachmentUploadResult,
} from "../../protocol/src/attachment-upload.ts";
import { TaskError, type FrozenAttachment } from "../../protocol/src/tasks.ts";

const invalid = () => new TaskError("ERR_ATTACHMENT_UPLOAD", "Invalid or incomplete attachment upload.");
const missing = () => new TaskError("ERR_ATTACHMENT_UPLOAD_MISSING", "Attachment upload is missing on this host.");
const changed = () => new TaskError("ERR_ATTACHMENT_CHANGED", "The frozen attachment has changed.");
const pendingLifetimeMs = 15 * 60 * 1000;
const completedRetentionMs = 30 * 24 * 60 * 60 * 1000;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);

function inspect(root: string, id: string, expectedName?: string) {
  const directory = join(root, id);
  const file = join(directory, "content");
  try {
    const dir = lstatSync(directory);
    if (!lstatSync(root).isDirectory() || !dir.isDirectory() ||
        Date.now() - dir.mtimeMs > completedRetentionMs) throw missing();
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > attachmentLimits.fileBytes) throw missing();
    const metadata = (key: string) => {
      const path = join(directory, key);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) throw missing();
      return readFileSync(path, "utf8");
    };
    const name = metadata("name");
    if (!validAttachmentName(name) || expectedName !== undefined && name !== expectedName) throw missing();
    // Earlier versions wrote only name + content. New snapshots also pin the uploaded bytes.
    const sha256 = existsSync(join(directory, "sha256")) ? metadata("sha256") : undefined;
    if (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256)) throw missing();
    const now = new Date();
    utimesSync(directory, now, now);
    return { file, name, sha256 };
  } catch { throw missing(); }
}

function resolveReference(root: string, reference: string) {
  const parsed = parseAttachmentReference(reference);
  if (!parsed) throw invalid();
  return inspect(root, parsed.uploadId, parsed.name);
}

/** Never accept a client-supplied path for an external snapshot. Resolve on this execution host. */
export function verifyHostAttachment(
  dataDir: string,
  attachment: Pick<FrozenAttachment, "name" | "hostReference" | "sha256" | "size">,
  copyChunk?: (bytes: Buffer) => void,
) {
  if (!attachment.hostReference) throw missing();
  const { file, name, sha256 } = resolveReference(resolve(dataDir, "uploads"), attachment.hostReference);
  if (name !== attachment.name || (sha256 && sha256 !== attachment.sha256)) throw changed();
  const fd = openSync(file, readFlags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== attachment.size ||
        stat.size > attachmentLimits.fileBytes || hashAttachmentFile(fd, stat.size, copyChunk) !== attachment.sha256)
      throw changed();
    const current = lstatSync(file);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino ||
        current.nlink !== 1 || current.ctimeMs !== stat.ctimeMs) throw changed();
    return file;
  } finally { closeSync(fd); }
}

export function createAttachmentUploads(dataDir: string) {
  const root = resolve(dataDir, "uploads");
  const pending = new Map<string, {
    name: string;
    size: number;
    fd: number;
    hash: ReturnType<typeof createHash>;
    offset: number;
    touchedAt: number;
  }>();
  const staging = (id: string) => join(root, "." + id);

  function discard(id: string) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    closeSync(entry.fd);
    rmSync(staging(id), { recursive: true, force: true });
  }

  function sweepPending() {
    const now = Date.now();
    for (const [id, entry] of pending)
      if (now - entry.touchedAt > pendingLifetimeMs) discard(id);
  }

  function sweep() {
    try {
      sweepPending();
      if (!existsSync(root) || !lstatSync(root).isDirectory()) return;
      const now = Date.now();
      for (const name of readdirSync(root)) {
        const partial = name.startsWith(".");
        const id = partial ? name.slice(1) : name;
        if (!uploadIdPattern.test(id) || pending.has(id)) continue;
        const path = join(root, name);
        try {
          const stat = lstatSync(path);
          const ttl = partial ? pendingLifetimeMs : completedRetentionMs;
          if (stat.isDirectory() && now - stat.mtimeMs > ttl)
            rmSync(path, { recursive: true, force: true });
        } catch { /* A concurrent release may already have removed it. */ }
      }
    } catch { /* An inaccessible cache must not prevent daemon startup. */ }
  }

  sweep();
  const sweepTimer = setInterval(sweep, 10 * 60 * 1000);
  sweepTimer.unref();

  function stage(id: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory()) throw invalid();
    const dir = staging(id);
    mkdirSync(dir, { mode: 0o700 });
    return openSync(join(dir, "content"), "wx+", 0o600);
  }

  function publish(id: string, name: string, sha256: string, size: number) {
    const dir = staging(id);
    const stat = lstatSync(join(dir, "content"));
    if (!lstatSync(dir).isDirectory() || !stat.isFile() || stat.nlink !== 1 || stat.size !== size) throw invalid();
    writeFileSync(join(dir, "name"), name, { flag: "wx", mode: 0o600 });
    writeFileSync(join(dir, "sha256"), sha256, { flag: "wx", mode: 0o600 });
    renameSync(dir, join(root, id));
    return attachmentReference(id, name);
  }

  function snapshot(fd: number, name: string, size: number, previous?: string) {
    if (previous) {
      const sha256 = hashAttachmentFile(fd, size);
      verifyHostAttachment(dataDir, { name, hostReference: previous, size, sha256 });
      return { hostReference: previous, sha256 };
    }
    const id = randomUUID();
    const out = stage(id);
    try {
      let sha256: string;
      try {
        sha256 = hashAttachmentFile(fd, size, (bytes) => {
          if (writeSync(out, bytes) !== bytes.length) throw invalid();
        });
      } finally { closeSync(out); }
      return { hostReference: publish(id, name, sha256, size), sha256 };
    } finally {
      rmSync(staging(id), { recursive: true, force: true });
    }
  }

  function call(p: AttachmentUploadRequest): AttachmentUploadResult {
    if (p.action === "retain") {
      if (!Array.isArray(p.references) || p.references.length > attachmentLimits.count ||
          p.references.some((r) => typeof r !== "string" || r.length > 4096)) throw invalid();
      return { missing: p.references.filter((reference) => {
        try { resolveReference(root, reference); return false; }
        catch { return true; }
      }) };
    }
    sweepPending();
    if (p.action === "begin") {
      const allocated = [...pending.values()].reduce((sum, entry) => sum + entry.size, 0);
      if (!validAttachmentName(p.name) || !Number.isSafeInteger(p.size) || p.size < 0 ||
          pending.size >= attachmentLimits.count || allocated + p.size > attachmentLimits.totalBytes * 2) throw invalid();
      if (p.size > attachmentLimits.fileBytes)
        throw new TaskError("ERR_ATTACHMENTS", "单个附件不得超过 50 MiB。");
      const uploadId = randomUUID();
      const reference = attachmentReference(uploadId, p.name);
      pending.set(uploadId, {
        name: p.name, size: p.size, fd: stage(uploadId), hash: createHash("sha256"), offset: 0, touchedAt: Date.now(),
      });
      return { uploadId, reference, offset: 0 };
    }
    if (typeof p.uploadId !== "string" || !uploadIdPattern.test(p.uploadId)) throw invalid();
    const id = p.uploadId;
    if (p.action === "cancel") {
      discard(id);
      return {};
    }
    const entry = pending.get(id);
    if (!entry) {
      if (p.action === "finish")
        return { reference: attachmentReference(id, inspect(root, id).name) };
      throw missing();
    }
    if (p.action === "chunk") {
      if (typeof p.base64 !== "string" || p.base64.length > 4 * Math.ceil(attachmentChunkBytes / 3) ||
          !Number.isSafeInteger(p.offset) || p.offset < 0 || p.offset > entry.offset) throw invalid();
      const bytes = Buffer.from(p.base64, "base64");
      const end = p.offset + bytes.length;
      if (!bytes.length || bytes.length > attachmentChunkBytes || end > entry.size ||
          bytes.toString("base64") !== p.base64) throw invalid();
      if (p.offset === entry.offset) {
        if (writeSync(entry.fd, bytes, 0, bytes.length, p.offset) !== bytes.length) throw invalid();
        entry.hash.update(bytes);
        entry.offset = end;
      } else {
        const existing = Buffer.allocUnsafe(bytes.length);
        if (end > entry.offset || readSync(entry.fd, existing, 0, bytes.length, p.offset) !== bytes.length ||
            !existing.equals(bytes)) throw invalid();
      }
      entry.touchedAt = Date.now();
      return { offset: entry.offset };
    }
    if (p.action !== "finish" || entry.offset !== entry.size) throw invalid();
    pending.delete(id);
    try {
      closeSync(entry.fd);
      return { reference: publish(id, entry.name, entry.hash.digest("hex"), entry.size) };
    } finally {
      rmSync(staging(id), { recursive: true, force: true });
    }
  }

  return {
    call,
    close: () => {
      clearInterval(sweepTimer);
      for (const id of pending.keys()) discard(id);
    },
    read: (cwd: string, input: unknown) =>
      readAttachments(cwd, input, (reference) => resolveReference(root, reference), snapshot),
  };
}
