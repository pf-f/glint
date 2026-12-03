import assert from "node:assert/strict";
import { test } from "node:test";
import { handoffTimings } from "../packages/web/src/handoffTiming.ts";
import { segmentDurations } from "../packages/daemon/src/tasks/turn-timing.ts";

test("segment processing excludes overlapping approvals and idle gaps between prompts", () => {
  const at = (n: number) => new Date(n).toISOString();
  const ev = (type: string, t: number, dispatchId: string) => ({type, ts: at(t), segmentId: "seg", dispatchId});
  const spans = [
    { dispatchId: "first", createdAt: at(20), decidedAt: at(60) },
    { dispatchId: "first", createdAt: at(40), decidedAt: at(70) },
    { dispatchId: "first", createdAt: at(80), decidedAt: null },
    { dispatchId: "other", createdAt: at(10), decidedAt: at(450) },
  ];
  const result = segmentDurations([ev("delivery.dispatching", 10, "first"), ev("segment.completed", 90, "first"),
    ev("delivery.dispatching", 500, "next"), ev("segment.interrupted", 510, "next"),
    ev("segment.completed", 600, "unobserved"), ev("delivery.dispatching", 700, "still-running")], spans);
  assert.deepEqual(result.get("seg"), {processingMs: 30, approvalMs: 60, turns: 2});
});

const event = (type: string, ms: number, dispatchId?: string, handoffId?: string) => ({
  type, ts: new Date(ms).toISOString(), payload: { dispatchId, handoffId },
});

test("handoff times use the confirmed delivery even when the segment receives later prompts", () => {
  const result = handoffTimings([
    event("handoff.committed", 100, undefined, "handoff"),
    event("delivery.dispatching", 180, "first", "handoff"),
    event("delivery.received", 203, "first", "handoff"),
    event("agent.message", 325, "first"),
    event("delivery.dispatching", 340, "next"),
    event("delivery.received", 360, "next"),
    event("agent.message", 420, "next"),
  ]);
  assert.deepEqual(result.get("handoff"), { confirmed: 100, dispatch: 180, receipt: 203, reply: 325 });
});

test("partial pages and backward timestamps never manufacture handoff durations", () => {
  assert.equal(handoffTimings([event("delivery.dispatching", 180, "first", "handoff")]).size, 0);
  const result = handoffTimings([
    event("handoff.committed", 100, undefined, "handoff"),
    event("delivery.dispatching", 105, "first", "handoff"),
    event("delivery.received", 97, "first", "handoff"),
    event("delivery.uncertain", 120, "first", "handoff"),
  ]);
  assert.deepEqual(result.get("handoff"), { confirmed: 100, dispatch: 105 });
});
