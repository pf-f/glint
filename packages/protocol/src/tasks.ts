export type ProviderId = "codex" | "antigravity" | "opencode";
export type PermissionMode = "read_only" | "workspace_auto" | "full_access";
/** A deliberate, single-turn selection. Never part of a reusable launch or branch. */
export type TurnOptions = { modelId: string; serviceTier?: string; plan?: true };
export type SegmentStatus =
  | "starting"
  | "working"
  | "paused_approval"
  | "stopping"
  | "completed"
  | "interrupted"
  | "failed"
  | "status_uncertain";
export interface FrozenAttachment {
  name: string;
  /** Host snapshots contain an opaque upload reference and no inline body. */
  storage?: "host_file";
  hostReference?: string;
  bytesBase64: string;
  mimeType?: string;
  path?: string;
  sha256: string;
  size: number;
}
export interface FrozenLaunch {
  providerId: ProviderId;
  modelId?: string;
  reasoningEffort?: string;
  profileId: string;
  profileVersion?: string;
  profileInstructions?: string;
  permissionMode: PermissionMode;
  environmentInstructions?: string;
  envKey?: string;
  protectedPaths?: string[];
  binaryPath?: string;
  [key: string]: unknown;
}
export interface RunResult {
  vendorSessionId?: string;
  vendorTurnId?: string;
  status: "completed" | "interrupted" | "failed";
  text?: string;
  error?: string;
  errorCode?: string;
}
export interface ProviderHooks {
  onStartupStage?(stage: string): void;
  signal: AbortSignal;
  onEvent(event: Record<string, any>): void;
  onApproval(request: Record<string, any>): Promise<unknown>;
  onQuestion(request: Record<string, any>): Promise<unknown>;
}
export interface AgentHandle {
  vendorSessionId?: string | null;
  loadSession?: boolean;
  verifiedIdle?: boolean;
  send(prompt: string, attachments?: FrozenAttachment[], options?: TurnOptions): Promise<RunResult>;
  canSteer?(): boolean;
  steer?(
    prompt: string,
    attachments?: FrozenAttachment[],
  ): Promise<{ vendorSessionId?: string; vendorTurnId?: string }>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
export interface TaskAdapter {
  codexSection?(threadId: string, cwd: string): Promise<{section: string | null; grouping: "pending" | "failed" | null}>;
  groupingStatus?(taskId: string): {failed: boolean};
  retryGrouping?(taskId: string): {failed: boolean};
  beginHandoffPriceCheck?(launch: FrozenLaunch): void;
  open(params: Record<string, any>, hooks: ProviderHooks): Promise<AgentHandle>;
  resolveLaunch?(
    params: Record<string, any>,
  ): Promise<FrozenLaunch> | FrozenLaunch;
}
export interface TaskEvent {
  v: number;
  id: string;
  seq: number;
  hostId: string;
  taskId: string;
  segmentId: string | null;
  type: string;
  payload: Record<string, any>;
  ts: string;
}
export class TaskError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
export const TASK_METHODS = [
  "task.list",
  "task.branches",
  "task.nativeOpen",
  "task.nativeLocation",
  "task.nativeReturn",
  "task.groupingStatus",
  "task.retryGrouping",
  "task.prepareReference",
  "task.open",
  "task.researchCheck",
  "task.create",
  "task.sendPrompt",
  "task.stop",
  "task.markSeen",
  "approval.resolve",
  "handoff.preparePreview",
  "handoff.updatePreview",
  "handoff.confirm",
  "handoff.cancel",
  "handoff.get",
  "events.list",
  "task.reconcile",
  "task.promptHistory",
  "task.recoverDraft",
  "task.restoreBranch",
  "task.verifyOutput",
  "parallel.prepare",
  "parallel.confirm",
  "parallel.resume",
  "parallel.get",
  "parallel.list",
  "parallel.startManual",
  "parallel.sealManual",
  "parallel.followUpReview",
  "parallel.stopMember",
  "parallel.retryMember",
  "parallel.adopt",
  "parallel.compare",
  "parallel.apply",
  "parallel.undo",
  "parallel.recover",
  "parallel.close",
  "parallel.storage",
  "parallel.purgeFiles",
  "parallel.getProjectPolicy",
  "parallel.setProjectPolicy",
  "parallel.probe",
  "parallel.deliverWorktree",
  "workspace.listWorktrees",
  "workspace.prepareWorktree",
  "workspace.confirmWorktree",
  "overview.list",
  "task.update",
] as const;

export type * from "./rpc-methods.ts";
export { rpcError } from "./errors.ts";
