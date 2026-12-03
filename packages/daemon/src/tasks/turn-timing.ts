export type TurnEvent = { segmentId: string; dispatchId: string; type: string; ts: string };
export type ApprovalSpan = { dispatchId: string; createdAt: string; decidedAt: string | null };

// A working segment may remain open for hours between prompts. Time only
// deliveries with both endpoints, and count overlapping approval waits once.
export function segmentDurations(events: TurnEvent[], approvals: ApprovalSpan[]) {
  const waits = new Map<string, ApprovalSpan[]>();
  for (const span of approvals) {
    const rows = waits.get(span.dispatchId);
    if (rows) rows.push(span);
    else waits.set(span.dispatchId, [span]);
  }
  const starts = new Map<string, number>();
  const totals = new Map<string, { processingMs: number; approvalMs: number; turns: number }>();
  for (const event of events) {
    const time = Date.parse(event.ts);
    if (!event.dispatchId || !Number.isFinite(time)) continue;
    if (event.type === "delivery.dispatching") {
      starts.set(event.dispatchId, time);
      continue;
    }
    const start = starts.get(event.dispatchId);
    if (start === undefined || start > time) continue;
    starts.delete(event.dispatchId);
    let approvalMs = 0, coveredUntil = start;
    // The query orders waits by createdAt. An expired pending approval ends
    // at the close of this delivery even on installations with older records.
    for (const row of waits.get(event.dispatchId) ?? []) {
      const left = Math.max(coveredUntil, Date.parse(row.createdAt));
      const right = Math.min(time, row.decidedAt ? Date.parse(row.decidedAt) : time);
      if (right > left) {
        approvalMs += right - left;
        coveredUntil = right;
      }
    }
    const total = totals.get(event.segmentId) ?? { processingMs: 0, approvalMs: 0, turns: 0 };
    total.processingMs += time - start - approvalMs;
    total.approvalMs += approvalMs;
    total.turns++;
    totals.set(event.segmentId, total);
  }
  return totals;
}
