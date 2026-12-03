import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, dirname, resolve, relative, sep } from "node:path";
import type { Dict } from "./common.ts";

// Only this literal argv shape is eligible for an automatic one-time answer.
// Complex native shell requests, escalation and ambiguous paths stay interactive.
export async function allowWorkspaceDeletion(
  p: Dict,
  method: string,
  request: Dict,
) {
  if (
    p.permissionMode !== "workspace_auto" ||
    p.protectInstallDelete !== false ||
    method !== "session/request_permission" ||
    p.protectedPaths?.length
  )
    return false;
  const input = request.toolCall?.rawInput;
  const fields = new Set([
    "command",
    "CommandLine",
    "cwd",
    "Cwd",
    "WorkingDirectory",
    "workdir",
    "WaitMsBeforeAsync",
    "toolSummary",
  ]);
  if (
    !input ||
    Object.keys(input).some((k) => !fields.has(k)) ||
    !request.options?.some((o: Dict) => o.kind === "allow_once")
  )
    return false;
  const cmd = input.command ?? input.CommandLine;
  if (
    typeof cmd !== "string" ||
    !cmd.startsWith("/bin/rm -- ") ||
    !/^\/bin\/rm -- [A-Za-z0-9._/-]+(?: [A-Za-z0-9._/-]+){1,31}$/.test(cmd)
  )
    return false;
  try {
    const cwd = await realpath(p.cwd);
    const vendorCwd =
      input.cwd ?? input.Cwd ?? input.WorkingDirectory ?? input.workdir;
    if (
      vendorCwd &&
      (!isAbsolute(vendorCwd) || (await realpath(vendorCwd)) !== cwd)
    )
      return false;
    const targets = cmd.slice("/bin/rm -- ".length).split(" ");
    if (!vendorCwd && targets.some((name) => !isAbsolute(name))) return false;
    for (const name of targets) {
      const full = isAbsolute(name) ? name : join(cwd, name);
      if (
        !name ||
        name.startsWith("-") ||
        name.split("/").some((x) => x === ".." || x === ".") ||
        dirname(full) !== cwd ||
        (await realpath(full)) !== full
      )
        return false;
      const info = await lstat(full);
      if (!info.isFile() || info.nlink !== 1) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// A remembered approval has exactly the same scope as one unambiguous native
// read request. Read-only sessions can forward this request for confirmation.
export function workspaceReadScope(cwd: string, method: string, detail: Dict) {
  const tool = detail?.toolCall,
    raw = tool?.rawInput;
  const elevated = (v: Dict | undefined) =>
    Object.entries(v ?? {}).some(
      ([key, val]) =>
        /permission|network|sandbox|elevat|escala|grant|policy|scope/i.test(
          key,
        ) &&
        val !== null &&
        val !== undefined &&
        val !== false,
    );
  if (elevated(detail) || elevated(tool)) return null;
  if (
    method !== "session/request_permission" ||
    !detail.options?.some((o: Dict) => o.kind === "allow_once") ||
    tool?.kind !== "read" ||
    !["read", "read_file", "view_file"].includes(tool.name) ||
    !raw ||
    Object.keys(raw).length !== 1
  )
    return null;
  const input = raw.filePath ?? raw.path ?? raw.AbsolutePath;
  if (typeof input !== "string" || !input || input.includes("\0") || input.split(/[\\/]/).includes("..")) return null;
  try {
    const root = realpathSync(cwd);
    const descendant = (path: string) => !!path && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
    let rel = relative(cwd, resolve(cwd, input));
    // A CLI can report an absolute native path even when its cwd was supplied
    // through a system alias (e.g. /var -> /private/var on macOS).
    if (isAbsolute(input) && !descendant(rel)) rel = relative(root, input);
    if (!descendant(rel)) return null;
    const file = join(root, rel);
    if (realpathSync(file) !== file) return null;
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) return null;
    return JSON.stringify([method, tool.name, file]);
  } catch {
    return null;
  }
}
