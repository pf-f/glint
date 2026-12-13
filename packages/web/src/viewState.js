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
export function draftKey(host, taskId, cwd, draftId) {
  return (
    "glint.draft.v2." +
    JSON.stringify([host, taskId ? "task" : draftId ? "draft" : "new", taskId || draftId || cwd || ""])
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
      if (!draft.text && !draft.attachments?.length && !draft.reference && !draft.nextModel && !draft.launch && !draft.research && !draft.workspaceSourceTaskId)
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
  const next = { ...draft };
  // The editable text is the entire outgoing message. Drop local lookup data
  // with the corresponding citation, including when the editor is cleared.
  if (next.reviewSources) {
    next.reviewSources = next.reviewSources.filter(item =>
      next.text?.includes(item.short) || next.text?.includes(item.full));
    if (!next.reviewSources.length) delete next.reviewSources;
  }
  pendingDrafts.set(key, next);
  if (!draftTimer) draftTimer = setTimeout(flushDrafts, 100);
}
// Carry only plain text when a new-task composer is pointed at an empty folder.
export function moveUnboundDraft(from, to) {
  if (from === to) return false;
  const current = readDraft(from);
  if (!current.text || current.attachments?.length || current.reference || current.nextModel)
    return false;
  const target = readDraft(to);
  if (target.text || target.attachments?.length || target.reference || target.nextModel)
    return false;
  try {
    // Persist the destination before clearing the only copy at the source.
    localStorage.setItem(to, JSON.stringify({ text: current.text }));
  } catch {
    return false;
  }
  pendingDrafts.delete(to);
  writeDraft(from, {});
  return true;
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
