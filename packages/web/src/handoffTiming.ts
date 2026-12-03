type ClockEvent = {
  type: string;
  ts?: string;
  payload?: { dispatchId?: string; handoffId?: string; stageMs?: Record<string, number> };
};
type HandoffTiming = {
  confirmed: number;
  dispatch?: number;
  nativeRequest?: number;
  receipt?: number;
  reply?: number;
  stageMs?: Record<string, number>;
};

// A segment can receive further prompts. Only events with the dispatch ID
// of the confirmed handoff belong in that handoff’s timing breakdown.
export function handoffTimings(events: ClockEvent[]) {
  const handoffs = new Map<string, HandoffTiming>();
  const dispatches = new Map<string, HandoffTiming>();
  for (const event of events) {
    const { dispatchId, handoffId } = event.payload || {};
    if (event.type === "handoff.committed" && handoffId) {
      const confirmed = Date.parse(event.ts || "");
      if (Number.isFinite(confirmed)) handoffs.set(handoffId, { confirmed });
    } else if (event.type === "delivery.dispatching" && handoffId && dispatchId) {
      const timing = handoffs.get(handoffId);
      const at = Date.parse(event.ts || "");
      if (timing && at >= timing.confirmed) {
        timing.dispatch = at;
        if (event.payload?.stageMs) timing.stageMs = event.payload.stageMs;
        dispatches.set(dispatchId, timing);
      }
    } else if (dispatchId && ["delivery.received", "agent.message", "provider.request_queued"].includes(event.type)) {
      const timing = dispatches.get(dispatchId);
      const at = Date.parse(event.ts || "");
      if (!timing || timing.dispatch === undefined || !(at >= timing.dispatch)) continue;
      if (event.type === "provider.request_queued") timing.nativeRequest ??= at;
      else if (event.type === "delivery.received") timing.receipt ??= at;
      else timing.reply ??= at;
    }
  }
  return handoffs;
}
