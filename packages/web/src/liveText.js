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
