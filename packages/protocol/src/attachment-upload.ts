export const attachmentChunkBytes = 256 * 1024;

export const uploadIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function validAttachmentName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 255 &&
    name !== "." && name !== ".." && !/[\\/\u0000-\u001f\u007f\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u.test(name);
}

export function attachmentReference(uploadId: string, name: string) {
  return "upload:" + uploadId + ":" + encodeURIComponent(name);
}

export function parseAttachmentReference(reference: string) {
  const match = /^upload:([^:]+):(.+)$/.exec(reference);
  if (!match || !uploadIdPattern.test(match[1])) return null;
  try {
    const name = decodeURIComponent(match[2]);
    if (validAttachmentName(name)) return { uploadId: match[1], name };
  } catch { /* Invalid percent encoding is not an upload reference. */ }
  return null;
}

export type AttachmentUploadRequest =
  | { action: "retain"; references: string[] }
  | { action: "begin"; name: string; size: number }
  | { action: "chunk"; uploadId: string; offset: number; base64: string }
  | { action: "finish" | "cancel"; uploadId: string };

export type AttachmentUploadResult = {
  missing?: string[];
  uploadId?: string;
  reference?: string;
  offset?: number;
};
