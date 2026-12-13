import type { AttachmentUploadRequest, AttachmentUploadResult } from "./attachment-upload.ts";
import type { ProviderId, PermissionMode, TaskEvent, TurnOptions } from "./tasks.ts";

export type RecordFields = Record<string, unknown>;
export type ResearchCalculation = {
  group: number;
  value: number;
  observed: number;
  operation: "mean" | "median" | "sum" | "min" | "max" | "count";
};
export type ResearchComparison = {
  group: string;
  valid: number;
  missing: number;
  computed: number | null;
  reported: number | null;
  status: "match" | "close" | "different" | "absent" | "extra";
};
export type QuotaWindow = {
  remainingPercent: number;
  durationMinutes?: number;
  resetsAt?: string;
  group?: "gemini" | "claude-gpt" | "individual" | `group-${number}`;
};
export type QuotaSnapshot = {
  remainingQuota: number;
  quotaCheckedAt: string;
  quotaWindows: QuotaWindow[];
};
type Method<P, R> = { params: P; result: R };
type Empty = Record<string, never>;
type TaskRef = { taskId: string; hostId?: string };
type HostRef = { hostId: string };
type ProviderRef = { providerId: ProviderId };
type ProfileRef = { profileId: string };
type WorkspaceRef = { workspaceId?: string; cwd?: string; taskId?: string };
type FileRef = TaskRef & { relOrAbsPath?: string; path?: string };
type Launch = ProviderRef & {
  modelId?: string;
  profileId?: string;
  envKey?: string;
  permissionMode?: PermissionMode;
  reasoningEffort?: string;
};
type Summary = {
  id: string;
  cwd: string;
  title: string;
  lastEventSeq: number;
  archived: boolean;
  workspaceArchived: boolean;
  isScratch: boolean;
  attentionState: string;
  attentionReason?: string;
};
type Segment = Launch & {
  id: string;
  taskId: string;
  branchId?: string | null;
  segmentIndex: number;
  status: string;
  duration?: { processingMs: number; approvalMs: number; turns: number };
};
export type BranchHealth =
  "new" | "healthy" | "unknown" | "unavailable" | "uncertain";
export type NativeBranch = {
  id: string;
  taskId: string;
  providerId: ProviderId;
  modelId: string | null;
  reasoningEffort?: string | null;
  health: BranchHealth;
  lastUsedSeq: number;
  lastSeenSeq: number;
  lastSegmentId: string | null;
  createdAt: string;
};
type PreviewSelection = {
  toProviderId: ProviderId;
  branchMode?: "auto" | "new" | "resume";
  branchId?: string;
  toModelId?: string;
  toReasoningEffort?: string;
  toProfileId?: string;
  userExtraNote?: string;
  permissionMode?: PermissionMode;
  envKey?: string;
  attachments?: unknown[];
  references?: string[];
  requestId?: string;
};
type Handoff = {
  id: string;
  taskId: string;
  compiledPrompt: string;
  digest: string;
  state: string;
  branch?: {
    id: string;
    mode: "new" | "resume";
    revision: number;
    lastSeenSeq: number;
    previousSegmentId?: string;
    health: BranchHealth;
  };
  receipt?: RecordFields | null;
};
type Page = {
  events: TaskEvent[];
  nextSeq: number;
  hasMore: boolean;
  highWater: number;
  untilSeq: number;
  firstSeq?: number;
  hasOlder?: boolean;
  hostId: string;
};
type Generic = Method<RecordFields, RecordFields>;
export interface RpcMethodMap {
  "provider.loginEnvironment": Method<
    { providerId: "codex" | "antigravity" | "opencode" },
    {
      env: { CODEX_HOME?: string; CODEX_SQLITE_HOME?: string };
      binaryPath: string;
      args: string[];
    }
  >;
  "system.hello": Method<
    {
      token?: string;
      clientName?: string;
      clientVersion?: string;
      subscribeAllInbox?: boolean;
      gatewayEnvelope?: boolean;
      protocolVersion?: 1;
    },
    {
      protocolVersion: 1;
      capabilities?: {
        parallelGroups: boolean;
        parallelReview: boolean;
        singleReviewer?: boolean;
        reviewReplacement?: boolean;
        conversationReview?: boolean;
        conversationReviewAttachment?: boolean;
        singleReviewFollowUp?: boolean;
        parallelTurnResults?: boolean;
        parallelWrite: boolean;
        parallelWorktrees?: boolean;
        parallelPolicy?: boolean;
        parallelProbe?: boolean;
        parallelReviewDiff?: boolean;
        maxRunning: number;
      };
      daemonVersion: string;
      hostInfo: {
        platform: string;
        arch: string;
        hostname: string;
        homeDir: string;
      };
      inboxSnapshot: Summary[];
      hostId: string;
      instanceId: string;
    }
  >;
  "system.ping": Method<
    { ts?: number },
    {
      ts?: number;
      serverTs: number;
      activeTasksCount: number;
      instanceId: string;
      hostId: string;
    }
  >;
  "system.shutdown": Method<
    { stopRunningTasks?: boolean },
    { accepted: true; stoppedCount: number }
  >;
  "host.list": Method<
    Empty,
    {
      hosts: ({
        id: string;
        status: string;
        latencyMs?: number;
      } & RecordFields)[];
    }
  >;
  "host.testSsh": Method<
    {
      hostId?: string;
      sshTarget?: string;
      port?: number;
      identityFile?: string;
    },
    {
      reachable: boolean;
      error?: string;
      errorCode?: string;
      hostKey?: { algorithm: string; fingerprint: string };
    } & RecordFields
  >;
  "host.verifySshKey": Method<
    HostRef & { algorithm: string; fingerprint: string },
    { reachable: boolean; errorCode?: string } & RecordFields
  >;
  "host.authenticateSsh": Method<
    HostRef & { credential: string; kind: "password" | "passphrase"; deployKey?: boolean },
    { reachable: boolean; errorCode?: string; keyDeployed?: boolean; temporaryAuth?: boolean } & RecordFields
  >;
  "host.bootstrapAndConnect": Method<
    HostRef & { confirmBootstrap: boolean },
    { hostId: string; status: "connected" }
  >;
  "host.connect": Method<HostRef, { hostId: string; status: "connected" }>;
  "host.disconnect": Method<
    HostRef & { stopRemoteDaemon?: boolean; stopRunningTasks?: boolean },
    { ok: true }
  >;
  "host.remove": Method<HostRef, { ok: true }>;
  "host.save": Method<
    {
      sshTarget: string;
      port?: number;
      label?: string;
      remoteRoot?: string;
      identityFile?: string;
    },
    { host: { id: string } & RecordFields }
  >;
  "provider.list": Method<
    { forceRefresh?: boolean; cachedOnly?: boolean; providerId?: ProviderId },
    { providers: (RecordFields & Partial<QuotaSnapshot>)[] }
  >;
  "provider.setBinaryPath": Method<
    ProviderRef & { customPath: string | null },
    { diagnostic: RecordFields }
  >;
  "provider.listModels": Method<
    ProviderRef & {
      forceRefresh?: boolean;
      cachedOnly?: boolean;
      preferCached?: boolean;
      cwd?: string;
      checkTaskSession?: boolean;
      modelId?: string;
      permissionMode?: string;
    },
    {
      models: ({ id: string } & RecordFields)[];
      sourceNote?: string;
      taskSession?: RecordFields;
      status: "unknown" | "checking" | "ready" | "stale" | "empty" | "error";
      checkedAt?: string | null;
      expiresAt?: string | null;
      errorCode?: string;
    }
  >;
  "profile.list": Method<Empty, { profiles: RecordFields[] }>;
  "profile.getDetail": Method<
    ProfileRef,
    {
      manifest: RecordFields;
      instructionsMarkdown: string;
      skillFiles: RecordFields[];
    }
  >;
  "profile.saveCustom": Method<
    {
      id: string;
      manifest: RecordFields;
      instructionsMarkdown: string;
      skills?: RecordFields[];
    },
    { profile: RecordFields }
  >;
  "profile.previewWorkspaceExport": Generic;
  "profile.applyWorkspaceExport": Generic;
  "profile.revertWorkspaceExport": Generic;
  "env.scan": Method<
    { cwd?: string; forceRefresh?: boolean },
    { environments: RecordFields[] }
  >;
  "env.inspect": Method<
    { envKey: string; requiredPackages?: string[]; cwd?: string },
    {
      valid: boolean;
      pythonExecutable?: string;
      rExecutable?: string;
      missingPackages: string[];
    }
  >;
  "attachment.upload": Method<AttachmentUploadRequest, AttachmentUploadResult>;
  "fs.listDir": Method<
    { dirPath?: string; taskId?: string; showHidden?: boolean },
    { entries: RecordFields[]; currentPath: string; parentPath: string | null }
  >;
  "fs.readFilePreview": Method<
    FileRef & { csvOffset?: number; csvLimit?: number },
    { kind: string; path: string; size: number; rawUrl?: string } & RecordFields
  >;
  "fs.gitDiff": Method<
    TaskRef & { contextLines?: number },
    { isGitRepo: boolean; files: RecordFields[] }
  >;
  "fs.setProtectedPaths": Method<
    WorkspaceRef & { protectedPaths: string[] },
    { workspaceId: string; protectedPaths: string[] }
  >;
  "fs.getProtectedPaths": Method<
    WorkspaceRef,
    { workspaceId: string; protectedPaths: string[] }
  >;
  "fs.readChunk": Generic;
  "fs.search": Generic;
  "fs.changedFiles": Generic;
  "workspace.update": Method<
    WorkspaceRef & {
      displayName?: string;
      pinned?: boolean;
      archived?: boolean;
      defaultProfileId?: string;
      defaultProviderId?: ProviderId | null;
      defaultEnvKey?: string | null;
    },
    { workspace: RecordFields }
  >;
  "workspace.list": Method<Empty, { workspaces: RecordFields[] }>;
  "task.create": Method<
    Launch & {
      turnOptions?: TurnOptions;
      cwd?: string;
      title?: string;
      initialPrompt: string;
      referenceId?: string;
      referenceDigest?: string;
      research?: { sourceSeq?: number };
      attachments?: unknown[];
      relayFiles?: { path: string; sha256: string }[];
      requestId?: string;
    },
    {
      task: Summary;
      segment: Segment;
      initialEvents: TaskEvent[];
      dispatchId: string;
    }
  >;
  "task.researchCheck": Method<
    TaskRef & { seq: number; source?: number; sha256?: string; check?: ResearchCalculation },
    { sources: { name: string; seq: number; sha256: string; inline: boolean }[];
      columns?: string[]; rowCount?: number; comparison?: ResearchComparison[] }
  >;
  "task.open": Method<
    TaskRef & {
      tail?: boolean;
      beforeSeq?: number;
      afterSeq?: number;
      untilSeq?: number;
      limit?: number;
    },
    Page & {
      task: Summary;
      segments: Segment[];
      relayFiles?: { path: string; name: string; sha256: string; selected: boolean; seq: number; position: number; size?: number }[];
      pendingApprovals: RecordFields[];
      groupingStatus: {failed: boolean};
      liveDispatchId?: string | null;
      liveDraftThinking?: string;
      liveDraftText: string;
    }
  >;
  "task.sendPrompt": Method<
    TaskRef & {
      turnOptions?: TurnOptions;
      expectedSegmentId?: string;
      prompt: string;
      research?: { sourceSeq?: number };
      attachments?: unknown[];
      relayFiles?: { path: string; sha256: string }[];
      activeBehavior?: "queue" | "steer" | "interrupt";
      modelId?: string;
      permissionMode?: PermissionMode;
      target?: Pick<Launch, "providerId" | "modelId" | "reasoningEffort" | "permissionMode">;
      requestId?: string;
    },
    {
      accepted: true;
      modeApplied: "direct" | "queued" | "steered" | "interrupted";
      dispatchId: string;
      segmentId?: string;
      handoffId?: string;
      deliveryState?: "pending" | "dispatching" | "delivered";
    }
  >;
  "task.stop": Method<
    TaskRef & { expectedSegmentId?: string },
    { status: "stopping" | "stopped" }
  >;
  "task.markSeen": Method<
    TaskRef & { upToSeq: number },
    { attentionState: string }
  >;
  "task.list": Method<
    { archived?: boolean; workspaceId?: string; taskIds?: string[] },
    { tasks: Summary[]; highWater: number; hostId: string }
  >;
  "task.update": Generic;
  "task.nativeOpen": Method<TaskRef & {expectedSegmentId:string}, {providerId:ProviderId;vendorSessionId:string;binary:string;cwd:string}>;
  "task.nativeReturn": Method<TaskRef & {expectedSegmentId:string;confirmedStopped?:boolean}, {historyGap:boolean;messages:number}>;
  "task.groupingStatus": Method<TaskRef, {failed:boolean}>;
  "task.nativeLocation": Method<TaskRef & {expectedSegmentId:string},
    {kind:"protected"|"antigravity"} | {kind:"opencode"; title?:string} |
    {kind:"codex"; section:string|null; grouping:"pending"|"failed"|null}>;
  "task.retryGrouping": Method<TaskRef, {failed:boolean}>;
  "task.branches": Method<
    TaskRef & { providerId?: ProviderId; modelId?: string },
    { branches: NativeBranch[]; recentBranchId: string | null }
  >;
  "task.prepareReference": Method<
    {
      sourceTaskId: string;
      requestId?: string;
      sourceSeq?: number;
      eventIds?: string[];
      references?: string[];
      attachments?: string[];
    },
    { reference: RecordFields }
  >;
  "handoff.updatePreview": Method<
    {
      handoffId: string;
      expectedDigest: string;
      editedPrompt?: string;
      taskId?: string;
    } & Partial<PreviewSelection>,
    { handoffDraft: Handoff; digest: string }
  >;
  "task.reconcile": Generic;
  "task.promptHistory": Generic;
  "task.recoverDraft": Generic;
  "task.restoreBranch": Generic;
  "task.verifyOutput": Generic;
  "parallel.prepare": Generic;
  "parallel.confirm": Generic;
  "parallel.resume": Generic;
  "parallel.get": Generic;
  "parallel.list": Generic;
  "parallel.startManual": Generic;
  "parallel.sealManual": Generic;
  "parallel.followUpReview": Generic;
  "parallel.stopMember": Generic;
  "parallel.retryMember": Generic;
  "parallel.adopt": Generic;
  "parallel.compare": Generic;
  "parallel.apply": Generic;
  "parallel.undo": Generic;
  "parallel.recover": Generic;
  "parallel.close": Generic;
  "parallel.storage": Generic;
  "parallel.purgeFiles": Generic;
  "parallel.getProjectPolicy": Generic;
  "parallel.setProjectPolicy": Generic;
  "parallel.probe": Generic;
  "parallel.deliverWorktree": Generic;
  "workspace.listWorktrees": Generic;
  "workspace.prepareWorktree": Generic;
  "workspace.confirmWorktree": Generic;
  "overview.list": Generic;
  "events.list": Method<
    {
      taskId?: string;
      tail?: boolean;
      beforeSeq?: number;
      afterSeq?: number;
      untilSeq?: number;
      limit?: number;
    },
    Page
  >;
  "approval.resolve": Method<
    {
      approvalId: string;
      decision:
        "allow_once" | "allow_session" | "allow_task" | "allow_branch_read" | "deny" | "answered";
      answerText?: string;
    },
    { resolved: true; alreadyResolved: boolean; decision: string }
  >;
  "handoff.preparePreview": Method<
    TaskRef & PreviewSelection,
    { handoffDraft: Handoff; digest: string }
  >;
  "handoff.confirm": Method<
    { handoffId: string; digest: string; requestId?: string },
    { handoff: Handoff; newSegment: Segment }
  >;
  "handoff.cancel": Method<{ handoffId: string }, { cancelled: true }>;
  "handoff.get": Method<{ handoffId: string }, { handoff: Handoff }>;
  "terminal.open": Method<
    (TaskRef | { cwd: string; envKey?: string }) & { cols?: number; rows?: number },
    { terminalId: string; buffer: string; envKey?: string }
  >;
  "terminal.write": Method<{ terminalId: string; data: string }, { ok: true }>;
  "terminal.resize": Method<
    { terminalId: string; cols: number; rows: number },
    { ok: true }
  >;
  "terminal.close": Method<{ terminalId: string }, { ok: true }>;
  "settings.get": Method<Empty, { settings: RecordFields }>;
  "settings.update": Method<
    { settings?: RecordFields; values?: RecordFields },
    { settings: RecordFields }
  >;
  "gateway.forward": Generic;
}
export type RpcMethodName = keyof RpcMethodMap;
export type RpcRequest<M extends RpcMethodName = RpcMethodName> = {
  jsonrpc: "2.0";
  id: string;
  method: M;
  params: RpcMethodMap[M]["params"];
};
export type RpcSuccess<M extends RpcMethodName = RpcMethodName> = {
  jsonrpc: "2.0";
  id: string;
  result: RpcMethodMap[M]["result"];
};
export type RpcFailure = {
  jsonrpc: "2.0";
  id: string | null;
  error: {
    code: number;
    message: string;
    data: { errorCode: string; hint?: string };
  };
};
export type RpcNotification = {
  jsonrpc: "2.0";
  method:
    | "events.push"
    | "task.groupingChanged"
    | "stream.delta"
    | "terminal.data"
    | "host.connectionState"
    | "gateway.event";
  params: unknown;
};
