export const attachmentLimits = {
  count: 32,
  fileBytes: 50 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  inlineFileBytes: 6 * 1024 * 1024,
  inlineTotalBytes: 16 * 1024 * 1024,
  inlineTextBytes: 128 * 1024,
} as const;
export const supportedImage = (mime?: string) =>
  ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime || "");
export function attachmentText(bytes: Uint8Array): string {
  const body = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  if (body.includes("\0")) throw new Error("binary attachment");
  return body;
}

export function attachmentMime(bytes: Uint8Array, name: string): string {
  const signature = Buffer.from(bytes.subarray(0, 12));
  if (signature.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (signature.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(signature.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (signature.toString("ascii", 0, 4) === "RIFF" && signature.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  if (signature.toString("latin1", 0, 5) === "%PDF-" || /\.pdf$/i.test(name)) return "application/pdf";
  if (/\.docx$/i.test(name)) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (/\.xlsx$/i.test(name)) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (/\.pptx$/i.test(name)) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (/\.zip$/i.test(name)) return "application/zip";
  if (/\.parquet$/i.test(name)) return "application/vnd.apache.parquet";
  if (/\.csv$/i.test(name)) return "text/csv";
  if (/\.tsv$/i.test(name)) return "text/tab-separated-values";
  if (/\.json$/i.test(name)) return "application/json";
  if (/\.md$/i.test(name)) return "text/markdown";
  return "text/plain";
}
