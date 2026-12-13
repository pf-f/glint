import { attachmentLimits } from "../../core/src/attachments.ts";
import {
  attachmentChunkBytes,
  parseAttachmentReference,
} from "../../protocol/src/attachment-upload.ts";
import { rpc } from "./shared";

export function attachmentLabel(reference) {
  return parseAttachmentReference(reference)?.name || reference;
}

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function uploadAttachments(host, selection, { signal, progress } = {}) {
  const files = Array.from(selection);
  if (files.length > attachmentLimits.count || files.some(file => file.size > attachmentLimits.fileBytes) ||
      files.reduce((sum, file) => sum + file.size, 0) > attachmentLimits.totalBytes)
    throw Error("ERR_ATTACHMENTS");
  const references = [];
  const total = files.reduce((n, file) => n + file.size, 0);
  let sent = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const { uploadId } = await rpc(host, "attachment.upload", {
      action: "begin", name: file.name, size: file.size,
    });
    try {
      for (let offset = 0; offset < file.size; offset += attachmentChunkBytes) {
        signal?.throwIfAborted();
        const bytes = new Uint8Array(await file.slice(offset, offset + attachmentChunkBytes).arrayBuffer());
        await rpc(host, "attachment.upload", {
          action: "chunk", uploadId, offset, base64: base64(bytes),
        });
        sent += bytes.length;
        progress?.({ name: file.name, sent, total });
      }
      signal?.throwIfAborted();
      const { reference } = await rpc(host, "attachment.upload", { action: "finish", uploadId });
      signal?.throwIfAborted();
      references.push(reference);
    } catch (error) {
      await rpc(host, "attachment.upload", { action: "cancel", uploadId }).catch(() => {});
      throw error;
    }
  }
  return references;
}

export function selectLocalFiles() {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.style.display = "none";
  document.body.appendChild(input);
  return new Promise((resolve) => {
    let settled = false;
    let focusTimer;
    const finish = (files) => {
      if (settled) return;
      settled = true;
      clearTimeout(focusTimer);
      window.removeEventListener("focus", onFocus, true);
      input.remove();
      resolve(files);
    };
    const onFocus = () => {
      clearTimeout(focusTimer);
      focusTimer = setTimeout(() => finish(Array.from(input.files || [])), 350);
    };
    input.addEventListener("change", () => finish(Array.from(input.files || [])), { once: true });
    input.addEventListener("cancel", () => finish([]), { once: true });
    window.addEventListener("focus", onFocus, true);
    input.click();
  });
}

export async function chooseLocalAttachments(host) {
  const files = await selectLocalFiles();
  return files.length ? uploadAttachments(host, files) : [];
}
