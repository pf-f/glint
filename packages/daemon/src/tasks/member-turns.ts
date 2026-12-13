import type { openStore, Row } from "./store.ts";

export function memberTurns(store: ReturnType<typeof openStore>, m: Row, compact: boolean) {
  const turns = new Map<string, Row>();
  if (!m.taskId) return { turns: [] as Row[], legacyArtifacts: [] as Row[] };
  const deliveries = store.all(
    `SELECT d.id,d.segmentId,d.state,d.vendorSessionId,d.vendorTurnId,COALESCE(json_extract(d.envelope,'$.launch.providerId'),s.providerId) providerId,
       COALESCE(json_extract(d.envelope,'$.launch.modelId'),json_extract(s.config,'$.modelId')) modelId
       FROM deliveries d JOIN segments s ON s.id=d.segmentId WHERE d.taskId=? ORDER BY d.rowid`,
    m.taskId,
  );
  for (const d of deliveries) {
    turns.set(d.id, {
      dispatchId: d.id, segmentId: d.segmentId, providerId: d.providerId, modelId: d.modelId,
      turnIndex: turns.size + 1, deliveryState: d.state, outcomeKind: null,
      vendorSessionId: d.vendorSessionId, vendorTurnId: d.vendorTurnId,
      outputEventId: null, outputText: null, manualEventId: null, manualText: null,
      verifiedArtifacts: [],
    });
  }
  const legacyArtifacts: Row[] = [];
  const events = store.all(
    `SELECT type,id,segmentId,json_extract(payload,'$.dispatchId') dispatchId,
       json_extract(payload,'$.outcome.kind') kind,json_extract(payload,'$.incomplete') incomplete,
       CASE WHEN type='segment.failed' THEN json_extract(payload,'$.errorCode') END errorCode,
       json_extract(payload,'$.outcome.denied') denied,json_extract(payload,'$.outcome.toolFailure') toolFailure,
       CASE WHEN ?=0 AND type IN ('agent.message','parallel.manual_sealed') THEN json_extract(payload,'$.text') END text,
       CASE WHEN type='task.output_verified' THEN payload END artifact
       FROM events WHERE taskId=? AND type IN ('agent.message','segment.completed','segment.failed',
       'segment.interrupted','segment.status_uncertain','task.output_verified','parallel.manual_sealed')
       ORDER BY seq`,
    Number(compact), m.taskId,
  );
  for (const e of events) {
    // Hosts that did not support follow-ups could only seal the initial assignment.
    const id = e.dispatchId || (e.type === "parallel.manual_sealed" && e.segmentId === m.segmentId ? m.dispatchId : null);
    const turn = turns.get(id);
    if (e.type === "task.output_verified") {
      if (!compact) {
        const artifact = { ...JSON.parse(e.artifact), eventId: e.id, segmentId: e.segmentId };
        if (turn && turn.segmentId === e.segmentId) turn.verifiedArtifacts.push(artifact);
        else if (!e.dispatchId) legacyArtifacts.push(artifact);
      }
      continue;
    }
    if (!turn || turn.segmentId !== e.segmentId) continue;
    if (e.type === "agent.message") {
      turn.outputText = e.text;
      turn.outputEventId = e.id;
      turn.incomplete = !!e.incomplete;
    } else if (e.type === "parallel.manual_sealed") {
      turn.manualEventId = e.id;
      turn.manualText = e.text;
    } else {
      turn.outcomeKind = e.kind || (e.type === "segment.completed"
        ? turn.incomplete ? "partial" : turn.outputEventId ? "reply" : "unknown"
        : e.type === "segment.status_uncertain" ? "unknown" : e.type.slice("segment.".length));
      turn.terminal = true;
      if (typeof e.errorCode === "string" && /^ERR_[A-Z0-9_]+$/.test(e.errorCode))
        turn.errorCode = e.errorCode;
      turn.denied = !!e.denied;
      turn.toolFailure = !!e.toolFailure;
    }
  }
  return { turns: Array.from(turns.values()), legacyArtifacts };
}
