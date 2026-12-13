// The text stream changes per token; only the live paragraph subscribes to that text.
import { useSyncExternalStore } from "react";
let current = "";
const listeners = new Set();
export function subscribeLive(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setLive(change) {
  const next = typeof change === "function" ? change(current) : change;
  if (next === current) return;
  current = next;
  listeners.forEach((listener) => listener());
}
export const useLiveText = () =>
  useSyncExternalStore(subscribeLive, () => current);
export const useLivePresence = () =>
  useSyncExternalStore(subscribeLive, () => !!current);

let thinking = "";
const thinkingListeners = new Set();
export function subscribeThinking(listener) {
  thinkingListeners.add(listener);
  return () => thinkingListeners.delete(listener);
}
export function setLiveThinking(change) {
  const next = typeof change === "function" ? change(thinking) : change;
  if (next === thinking) return;
  thinking = next;
  thinkingListeners.forEach((listener) => listener());
}
export const useLiveThinking = () =>
  useSyncExternalStore(subscribeThinking, () => thinking);

// A task.open reply is a snapshot taken on the Host. Deltas may arrive while
// it travels back. Only a matching turn can extend text we already displayed.
let dispatchId = null;
let revision = 0;
// Hold only the contiguous suffix after a missed notification. A later
// snapshot can already contain part of this suffix.
const tails = new Map();
let requestedPrefixAt = 0;
export const streamRevision = () => revision;

export function clearStream() {
  revision++;
  dispatchId = null;
  tails.clear();
  requestedPrefixAt = 0;
  setLive("");
  setLiveThinking("");
}

export function receiveDelta(delta) {
  if (delta.dispatchId && dispatchId && dispatchId !== delta.dispatchId)
    clearStream();
  if (delta.dispatchId) dispatchId = delta.dispatchId;
  revision++;
  const thought = delta.channel === "thinking";
  const text = thought ? thinking : current;
  const offset = Number.isInteger(delta.offset) ? delta.offset : text.length;
  const chunk = delta.delta ?? delta.text ?? "";
  // A returning tab can receive the suffix before its task.open response.
  // Don't display a fragment as a complete reply. Request the missing prefix.
  if (offset > text.length) {
    const tail = tails.get(thought);
    if (tail && tail.offset + tail.text.length === offset) tail.text += chunk;
    else tails.set(thought, { offset, text: chunk });
    if (requestedPrefixAt && Date.now() - requestedPrefixAt < 1500) return false;
    requestedPrefixAt = Date.now();
    return true;
  }
  const overlap = text.length - offset;
  if (overlap < chunk.length)
    (thought ? setLiveThinking : setLive)(text + chunk.slice(overlap));
  return false;
}

export function syncStream(detail, requestedAt) {
  const active = detail.segments.find(s => s.id === detail.task.activeSegmentId);
  const working = !detail.task.readOnly &&
    ["working", "starting", "stopping", "paused_approval", "waiting_approval", "waiting_input"].includes(active?.status);
  const nextId = detail.liveDispatchId;
  const newer = requestedAt !== revision;
  if (newer && (!working || (dispatchId && nextId !== undefined && dispatchId !== nextId))) return;
  if (!working) {
    clearStream();
    return;
  }
  if (dispatchId && nextId !== undefined && dispatchId !== nextId) clearStream();
  if (nextId) dispatchId = nextId;
  for (const thought of [false, true]) {
    const snapshot = (thought ? detail.liveDraftThinking : detail.liveDraftText) || "";
    const shown = thought ? thinking : current;
    let text = newer && snapshot.length < shown.length ? shown : snapshot;
    const tail = tails.get(thought);
    if (tail && text.length >= tail.offset) {
      text += tail.text.slice(text.length - tail.offset);
      tails.delete(thought);
    }
    (thought ? setLiveThinking : setLive)(text);
  }
  if (!tails.size) requestedPrefixAt = 0;
}
