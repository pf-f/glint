import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Dict } from "./common.ts";
import { prepareAgyStorage } from "./mac-acp-storage.ts";

export function antigravityArgs(p: Dict) {
  return [
    "acp",
    ...(p.permissionMode === "full_access" ? ["--dangerously-skip-permissions"] : ["--sandbox"]),
    "--include-default-customizations=false",
    "--disable-telemetry",
    ...(p.agyStorage ? [
      "--process-per-session", "--gemini-dir", p.agyStorage.gemini,
      "--log-file", join(p.agyStorage.scratch, "acp.log"),
    ] : []),
  ];
}

export async function openAntigravity<T extends { close(): Promise<void> }>(
  p: Dict,
  needsPrivateStorage: boolean,
  open: (params: Dict) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!needsPrivateStorage) return open(p);
  const scope = await prepareAgyStorage(p.binaryPath, p.cwd, p.vendorSessionId, undefined, signal);
  const cleanup = () => rm(scope.scratch, {recursive: true, force: true});
  try {
    const handle = await open({...p, agyStorage: scope, vendorSessionId: scope.id});
    return {...handle, close: async () => {
      try { await handle.close(); }
      finally { await cleanup(); }
    }};
  } catch (error) {
    await cleanup();
    throw error;
  }
}
