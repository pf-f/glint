import { isAbsolute } from "node:path";
import { stat } from "node:fs/promises";
import { workspacePathChecks } from "../tasks/workspace-paths.ts";
import { fail, type Dict } from "./common.ts";

// Only Host-created, independent member copies may use the trusted route.
// The ordinary task RPC never accepts this private launch field.
export async function validateCollaborationLaunch(p: Dict) {
  const mode = p.collaborationProtection;
  if (mode === undefined) return;
  if (mode !== "strict" && mode !== "trusted") throw fail("未知协作保护方式。", "ERR_PERMISSION_UNSUPPORTED");
  if (
    typeof p.parallelSourceRoot !== "string" || !isAbsolute(p.parallelSourceRoot) ||
    typeof p.cwd !== "string" || !isAbsolute(p.cwd) ||
    !(await stat(p.parallelSourceRoot)).isDirectory() || !(await stat(p.cwd)).isDirectory() ||
    workspacePathChecks().overlaps(p.cwd, p.parallelSourceRoot) ||
    !["read_only", "workspace_auto"].includes(p.permissionMode)
  ) throw fail("协作成员需要独立工作副本及明确的文件权限。", "ERR_PARALLEL_ISOLATION_UNSUPPORTED");
  if (mode === "strict" && p.parallelIsolation !== true)
    throw fail("严格协作需要系统目录保护。", "ERR_PARALLEL_ISOLATION_UNSUPPORTED");
  if (mode === "trusted" && (p.parallelIsolation || p.protectedPaths?.length))
    throw fail("设置了目录保护的项目只能使用严格协作。", "ERR_PROTECTION_CHANGED");
  if (trustedReview(p) && p.providerId === "antigravity")
    throw fail("Antigravity ACP 的普通评审工具限制尚未验证，请选择严格评审。", "ERR_PERMISSION_UNSUPPORTED");
}

export function trustedReview(p: Dict) {
  return p.collaborationProtection === "trusted" && p.permissionMode === "read_only";
}
