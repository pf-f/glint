export const attachmentLimits = {
  count: 32,
  fileBytes: 6 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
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
