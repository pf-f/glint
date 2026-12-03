import { createStore } from "zustand/vanilla";

// Navigation and file-pane state belong to this window session.
const key = "glint.window.v1";
const resumeKey = "glint.last-location.v1";
let initial = {};
try {
  initial = JSON.parse(sessionStorage.getItem(key)) || JSON.parse(localStorage.getItem(resumeKey)) || {};
} catch {}
const view = createStore(() => initial);
view.subscribe((state) => {
  try {
    sessionStorage.setItem(key, JSON.stringify(state));
  } catch {}
});
export const restored = view.getState();
export const saveView = (value) => view.setState(value);
export function rememberLocation(location) {
  try { localStorage.setItem(resumeKey, JSON.stringify(location)); } catch {}
}
export function fileTabs(host, taskId) {
  const key = JSON.stringify([host, taskId]);
  return {
    read: () => view.getState().tabs?.[key] || [],
    write: (files) =>
      view.setState((s) => ({ tabs: { ...s.tabs, [key]: files } })),
  };
}

// Store drafts separately so switching tasks or hosts never writes the previous
// editor into the next task. The shared window state only holds navigation.
export function draftKey(host, taskId, cwd) {
  return (
    "glint.draft.v2." +
    JSON.stringify([host, taskId ? "task" : "new", taskId || cwd || ""])
  );
}
// Coalesce edits to one draft. Switching conversations still reads its latest
// in-memory value immediately, even before the browser writes it to storage.
const pendingDrafts = new Map();
let draftTimer;
export function flushDrafts() {
  clearTimeout(draftTimer);
  draftTimer = undefined;
  for (const [key, draft] of pendingDrafts) {
    try {
      if (!draft.text && !draft.attachments?.length && !draft.reference && !draft.nextModel)
        localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(draft));
      pendingDrafts.delete(key);
    } catch {
      /* Keep the unsaved draft in memory when storage is unavailable. */
    }
  }
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushDrafts);
  window.addEventListener("blur", flushDrafts);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushDrafts();
  });
}
export function readDraft(key) {
  if (pendingDrafts.has(key)) return { ...pendingDrafts.get(key) };
  try {
    return JSON.parse(localStorage.getItem(key)) || {};
  } catch {
    return {};
  }
}
export function writeDraft(key, draft) {
  pendingDrafts.set(key, { ...draft });
  if (!draftTimer) draftTimer = setTimeout(flushDrafts, 100);
}
export function previewState(host, taskId, path) {
  const id = JSON.stringify([host, taskId, path]);
  return {
    read: () => view.getState().previews?.[id] || {},
    write: (patch) =>
      view.setState((state) => ({
        previews: {
          ...state.previews,
          [id]: { ...state.previews?.[id], ...patch },
        },
      })),
  };
}

export function inspectorView(host, taskId) {
  const key = JSON.stringify([host, taskId]);
  return {
    read: () => view.getState().inspectorViews?.[key],
    write: (value) =>
      view.setState((s) => ({
        inspectorViews: { ...s.inspectorViews, [key]: value },
      })),
  };
}
