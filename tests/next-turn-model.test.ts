import assert from "node:assert/strict";
import test from "node:test";
import { canSendModelChange, isCurrentTarget, modelTarget, lastModelSegment } from "../packages/web/src/nextTurnModel.js";

test("model effort is recalled from this model's completed segment after other models use the same session", () => {
  const scope = {profileId:"general", permissionMode:"read_only", envKey:"local"};
  const a = {id:"1", status:"completed", providerId:"codex", modelId:"a", reasoningEffort:"low", cwd:"/work", ...scope};
  const segments = [a, {...a, id:"2", modelId:"b", reasoningEffort:"high"}, {...a, id:"3", status:"failed"},
    {...a, id:"4", envKey:"other"}, {...a, id:"5", cwd:"/copy"}];
  assert.equal(lastModelSegment(segments, "codex", "a", "/work", scope)?.id, "1");
  assert.equal(lastModelSegment(segments, "codex", undefined, "/work", scope)?.id, "2");
});

test("a cross-provider draft retains the selected agent and is bound to its original segment", () => {
  const task = { id: "task", hostId: "host", cwd: "/work" };
  const segment = { id: "first", providerId: "codex", permissionMode: "workspace_auto" };
  const choice = modelTarget(task, segment, "gemini", "high", "antigravity", "read_only");
  assert.equal(choice.providerId, "antigravity");
  assert.equal(choice.permissionMode, "read_only");
  assert.ok(isCurrentTarget(choice, task, segment));
  assert.equal(isCurrentTarget(choice, task, { ...segment, providerId: "opencode" }), false);
});

test("quick model switches require the same task, host, workspace, segment and execution scope", () => {
  const task = { id: "task", hostId: "host", cwd: "/work" };
  const previous = { id:"segment", providerId:"codex", modelId:"a", permissionMode:"read_only",
    workspaceIdentity:"inode1", protectedPaths:["/secret"], nativeStorageRoute:"legacy_codex",
    capabilities:{ b:2, a:1 } };
  const choice = modelTarget(task, previous, "b", "low");
  const frozen = { sourceSegmentId:"segment", hostId:"host", cwd:"/work", toProviderId:"codex", toModelId:"b",
    launch:{providerId:"codex", modelId:"b", reasoningEffort:"low", permissionMode:"read_only",
      workspaceIdentity:"inode1", protectedPaths:["/secret"], nativeStorageRoute:"legacy_codex", capabilities:{a:1,b:2}} };
  assert.ok(isCurrentTarget(choice, task, previous));
  assert.ok(canSendModelChange(frozen, choice, previous));
  for (const change of [{hostId:"elsewhere"}, {cwd:"/copy"}, {id:"other task"}])
    assert.equal(isCurrentTarget(choice, {...task,...change}, previous), false);
  assert.equal(isCurrentTarget(choice, task, {...previous,id:"other segment"}), false);
  for (const change of [{ nativeStorageRoute:undefined }, { workspaceIdentity:"inode2" },
    {protectedPaths:[]}, {permissionMode:"workspace_auto"}, {reasoningEffort:"high"}])
    assert.equal(canSendModelChange({...frozen,launch:{...frozen.launch,...change}},choice,previous),false);
  assert.equal(canSendModelChange({...frozen,attachments:[{name:"extra"}]},choice,previous),false);
});
