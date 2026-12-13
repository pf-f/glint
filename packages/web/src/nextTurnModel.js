// Bind a user's pending choice to the actual execution host and the segment they saw.
export function modelTarget(task, segment, modelId, reasoningEffort, providerId = segment.providerId, permissionMode) {
  return { hostId: task.hostId, taskId: task.id, segmentId: segment.id,
    cwd: task.cwd, sourceProviderId: segment.providerId, providerId, modelId, reasoningEffort, permissionMode };
}

export function isCurrentTarget(choice, task, segment) {
  return !!task && !!segment && choice.taskId === task.id && choice.segmentId === segment.id &&
    choice.hostId === task.hostId && choice.cwd === task.cwd &&
    (choice.sourceProviderId || choice.providerId) === segment.providerId;
}

// Handoffs and quick picks both recall the last successfully used level in this workspace.
export function lastModelSegment(segments, providerId, modelId, cwd, scope) {
  return segments.findLast((s) => s.status === "completed" && s.providerId === providerId &&
    (!modelId || s.modelId === modelId) && s.cwd === cwd && s.profileId === scope.profileId &&
    s.permissionMode === scope.permissionMode && (s.envKey || "") === (scope.envKey || ""));
}

function sameSetting(a, b) {
  if (a === b || (a == null && b == null)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
    return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) =>
    Object.hasOwn(b, key) && sameSetting(a[key], b[key]));
}

// Any change beyond the model and its reasoning level goes through the full frozen preview.
export function canSendModelChange(preview, choice, segment) {
  if (preview.sourceSegmentId !== choice.segmentId || preview.hostId !== choice.hostId ||
      preview.cwd !== choice.cwd || preview.toProviderId !== choice.providerId ||
      preview.toModelId !== choice.modelId || preview.worktree || preview.attachments?.length ||
      (preview.launch?.reasoningEffort || "") !== choice.reasoningEffort) return false;
  if (!preview.launch) return false;
  const scope = new Set([...Object.keys(preview.launch), "nativeStorageRoute", "executionCwd",
    "workspaceIdentity", "protectedPaths", "protectInstallDelete", "envKey", "environmentDigest",
    "executionProfileDigest", "billingRoute", "upstream", "binaryPath", "parallelIsolation",
    "collaborationProtection", "parallelSourceRoot", "mcpServers", "pythonExecutable", "rExecutable"]);
  return [...scope].every((key) => key === "modelId" || key === "reasoningEffort" ||
    sameSetting(preview.launch[key], segment[key]));
}
