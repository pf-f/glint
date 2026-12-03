type TaskLocation = { hostId: string; id: string; cwd: string };
type ActiveSegment = { id: string; providerId: string; [key: string]: unknown };
type NextTurnModel = { hostId: string; taskId: string; segmentId: string; cwd: string; providerId: string; modelId: string; reasoningEffort: string };
type FrozenModelPreview = { sourceSegmentId: string; hostId: string; cwd: string; toProviderId: string; toModelId: string; launch?: Record<string, unknown>; worktree?: unknown; attachments?: unknown[] };

export function modelTarget(task: TaskLocation, segment: ActiveSegment, modelId: string, reasoningEffort: string): NextTurnModel;
export function isCurrentTarget(choice: NextTurnModel, task: TaskLocation | null | undefined, segment: ActiveSegment | null | undefined): boolean;
export function lastModelSegment<T extends ActiveSegment>(segments: T[], providerId: string, modelId: string | undefined, cwd: string, scope: {profileId?: string; permissionMode?: string; envKey?: string}): T | undefined;
export function canSendModelChange(preview: FrozenModelPreview, choice: NextTurnModel, segment: ActiveSegment): boolean;
