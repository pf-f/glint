import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc, errText, safeRead, safeStore } from "./shared";
import { streamRevision } from "./liveText";

// Each Host writes its own snapshot during idle time. An event burst changes
// only one pending value; opening or typing in the workbench never waits for it.
const queuedWrites = new Map();
const hostIndexes = new Map();
function cachedHosts(kind) {
  if (!hostIndexes.has(kind))
    hostIndexes.set(kind, new Set(safeRead(kind + ".hosts", [])));
  return hostIndexes.get(kind);
}
function flushCache(key) {
  const rows = queuedWrites.get(key);
  if (!rows) return;
  clearTimeout(rows.timer);
  if (rows.idle != null) window.cancelIdleCallback?.(rows.idle);
  queuedWrites.delete(key);
  safeStore(key, rows.value);
}
function scheduleCache(kind, host, rows) {
  const key = kind + ".v2." + host;
  const names = cachedHosts(kind);
  if (!names.has(host)) {
    names.add(host);
    queueWrite(kind + ".hosts", [...names]);
  }
  queueWrite(key, rows);
}
function queueWrite(key, value) {
  const pending = queuedWrites.get(key);
  if (pending) {
    pending.value = value;
    return;
  }
  const entry = { value, timer: null, idle: null };
  queuedWrites.set(key, entry);
  entry.timer = setTimeout(() => {
    if (window.requestIdleCallback)
      entry.idle = window.requestIdleCallback(() => flushCache(key), {
        timeout: 800,
      });
    else flushCache(key);
  }, 350);
}
window.addEventListener("pagehide", () => {
  for (const key of queuedWrites.keys()) flushCache(key);
});
function readCache(kind) {
  const names = cachedHosts(kind);
  const migrated = safeRead(kind + ".migrated", false);
  const groups = migrated ? {} : safeRead(kind + ".v1", {});
  for (const host of names) {
    const key = kind + ".v2." + host;
    // A fast Host can publish before this deferred migration. Its fresh
    // snapshot also wins the next disk write, including an empty result.
    groups[host] = queuedWrites.get(key)?.value ?? safeRead(key, groups[host] || []);
  }
  if (!migrated) {
    for (const [host, rows] of Object.entries(groups))
      scheduleCache(kind, host, rows);
    if (Object.keys(groups).length) {
      // Keep the old snapshot as a migration fallback until idle writes settle.
      queueWrite(kind + ".migrated", true);
    } else safeStore(kind + ".migrated", true);
  }
  return groups;
}
export function useInbox(hosts, revisions) {
  const [groups, setGroups] = useState({});
  const [errors, setErrors] = useState({});
  const [projects, setProjects] = useState({});
  // Large offline indexes can be restored after the first editor commit.
  // Keep fresher Host results if they arrived before the cached index.
  useEffect(() => {
    const restore = () => {
      const inbox = readCache("glint.inbox"), folders = readCache("glint.projects");
      setGroups(current => ({ ...inbox, ...current }));
      setProjects(current => ({ ...folders, ...current }));
    };
    if (window.requestIdleCallback) {
      const idle = window.requestIdleCallback(restore, { timeout: 150 });
      return () => window.cancelIdleCallback(idle);
    }
    const timer = setTimeout(restore, 0);
    return () => clearTimeout(timer);
  }, []);
  const channels = useRef(new Map());
  const available = hosts
    .filter((h) => h.id === "local" || h.status === "connected")
    .map((h) => h.id);
  const online = JSON.stringify(available.sort());
  useEffect(() => () => channels.current.clear(), []);
  useEffect(() => {
    const ids = JSON.parse(online);
    for (const id of channels.current.keys())
      if (!ids.includes(id)) channels.current.delete(id);
    for (const host of ids) {
      let channel = channels.current.get(host);
      if (!channel) {
        channel = { version: -1, full: true, dirty: new Set(), busy: false };
        channels.current.set(host, channel);
      }
      const revision = revisions[host] || { version: 0 };
      if (channel.version === revision.version) continue;
      channel.version = revision.version;
      if (revision.ids) revision.ids.forEach((id) => channel.dirty.add(id));
      else channel.full = true;
      if (channel.busy) continue;
      channel.busy = true;
      async function run() {
        while (
          channels.current.get(host) === channel &&
          (channel.full || channel.dirty.size)
        ) {
          const version = channel.version, full = channel.full,
            taskIds = [...channel.dirty];
          channel.full = false;
          channel.dirty.clear();
          const current = () => channels.current.get(host) === channel;
          if (full)
            rpc(host, "workspace.list")
              .then((r) => {
                if (!current()) return;
                setProjects((old) => {
                  const next = {
                    ...old,
                    [host]: (r.workspaces || []).map(
                      ({
                        id,
                        cwd,
                        displayName,
                        pinned,
                        archived,
                        isParallelMember,
                        isScratch,
                        defaultProfileId,
                        defaultProviderId,
                        defaultEnvKey,
                      }) => ({
                        id,
                        cwd,
                        displayName,
                        pinned,
                        archived,
                        isParallelMember,
                        isScratch,
                        defaultProfileId,
                        defaultProviderId,
                        defaultEnvKey,
                      }),
                    ),
                  };
                  scheduleCache("glint.projects", host, next[host]);
                  return next;
                });
              })
              .catch(() => {});
          try {
            const batches = [];
            if (full) batches.push({ archived: false });
            else
              for (let i = 0; i < taskIds.length; i += 1000)
                batches.push({
                  archived: false,
                  taskIds: taskIds.slice(i, i + 1000),
                });
            const parts = await Promise.all(
              batches.map((params) => rpc(host, "task.list", params)),
            );
            const r = { tasks: parts.flatMap((part) => part.tasks) };
            if (!current()) return;
            const rows = r.tasks
              .filter((row) => !row.workspaceArchived)
              .map(
                ({
                  id,
                  title,
                  cwd,
                  workspaceId,
                  projectCwd,
                  parentTaskId,
                  isScratch,
                  parallelGroupId,
                  status,
                  attentionState,
                  attentionReason,
                  providerId,
                  modelId,
                  profileId,
                  updatedAt,
                  lastEventSeq,
                  readOnly,
                  isReplay,
                }) => ({
                  id,
                  title,
                  cwd,
                  workspaceId,
                  projectCwd,
                  parentTaskId,
                  isScratch,
                  parallelGroupId,
                  status,
                  attentionState,
                  attentionReason,
                  providerId,
                  modelId,
                  profileId,
                  updatedAt,
                  lastEventSeq,
                  readOnly,
                  isReplay,
                  hostId: host,
                }),
              );
            setGroups((old) => {
              const byId = new Map(
                (full ? [] : old[host] || []).map((row) => [row.id, row]),
              );
              taskIds.forEach((id) => byId.delete(id));
              rows.forEach((row) => byId.set(row.id, row));
              const next = { ...old, [host]: [...byId.values()] };
              scheduleCache("glint.inbox", host, next[host]);
              return next;
            });
            setErrors((old) => (old[host] ? { ...old, [host]: "" } : old));
          } catch (e) {
            // A failed incremental read may have missed updates. Reconcile
            // once on the next notification, never spin on a disconnected Host.
            channel.full = true;
            if (current()) setErrors((old) => ({ ...old, [host]: errText(e) }));
            if (channel.version === version) break;
          }
        }
        channel.busy = false;
      }
      run();
    }
  }, [online, revisions]);
  const hostIds = JSON.stringify(hosts.map((h) => h.id).sort());
  const tasks = useMemo(() => {
    const known = new Set(JSON.parse(hostIds));
    return Object.entries(groups)
      .filter(([id]) => known.has(id))
      .flatMap(([, v]) => v)
      .sort((a, b) =>
        String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")),
      );
  }, [groups, hostIds]);
  return { projects, tasks, errors };
}

function mergeEvents(a, b) {
  const bySeq = new Map(a.map((e) => [e.seq, e]));
  for (const e of b) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
export function useDetail(host, id, tick, positions) {
  const key = JSON.stringify([host, id]);
  const currentKey = useRef(key);
  currentKey.current = key;
  const [state, set] = useState({ key: null, value: null, error: "", loading: false });
  const historyRequest = useRef(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const refresh = useRef(null);

  // A busy tool can produce events faster than a remote open round-trip.
  // Finish each read, then service all intervening notifications in one read.
  useEffect(() => {
    setLoadingOlder(false);
    if (!id) return;
    let alive = true, busy = false, dirty = false, cursor = null;
    set(old => ({ key, value: old.key === key ? old.value : null, error: "", loading: true }));
    async function load() {
      const delta = cursor !== null;
      const bookmark = !delta && positions.current.get(key);
      let seq = cursor ?? 0;
      let page, requestedAt;
      const events = [];
      do {
        requestedAt = streamRevision();
        page = await rpc(host, "task.open", {
          taskId: id,
          limit: bookmark ? Math.min(1000, Math.max(120, bookmark.count)) : 120,
          ...(delta ? { afterSeq: seq } : { tail: true }),
        });
        if (!alive) return;
        events.push(...(page.events || []));
        const next = Number(page.nextSeq ?? events.at(-1)?.seq ?? seq);
        if (next <= seq) break;
        seq = next;
      } while (delta && page.hasMore);
      // Restore only as far as the bookmarked row, without retaining message
      // bodies or access rights from an earlier visit in a client-side cache.
      let hasOlder = !!page.hasOlder;
      while (bookmark && hasOlder && events[0]?.seq > bookmark.seq) {
        const older = await rpc(host, "events.list", { taskId: id, beforeSeq: events[0].seq, limit: 120 });
        if (!alive) return;
        if (!older.events?.length || older.events[0].seq >= events[0].seq) break;
        events.unshift(...older.events);
        hasOlder = !!older.hasOlder;
      }
      cursor = seq;
      set(old => {
        const before = delta && old.key === key ? old.value : null;
        return {
          key, error: "", loading: false, requestedAt,
          value: {
            ...page,
            segments: page.segments || [],
            pendingApprovals: page.pendingApprovals || [],
            events: before && !events.length ? before.events : mergeEvents(before?.events || [], events),
            hasOlder: before?.hasOlder ?? hasOlder,
          },
        };
      });
      if (seq && !page.task?.readOnly && !page.task?.archived && !page.task?.workspaceArchived &&
          (page.task?.lastSeenSeq ?? -1) < seq)
        rpc(host, "task.markSeen", { taskId: id, upToSeq: seq }).catch(() => {});
    }
    refresh.current = async () => {
      dirty = true;
      if (busy) return;
      busy = true;
      while (alive && dirty) {
        dirty = false;
        try { await load(); }
        catch (e) {
          if (alive) set(old => ({ ...old, key, error: errText(e), loading: false }));
        }
      }
      busy = false;
    };
    return () => {
      alive = false;
      refresh.current = null;
      historyRequest.current = null;
    };
  }, [host, id, key, positions]);
  useEffect(() => { refresh.current?.(); }, [key, tick]);
  const loadOlder = useCallback(async (beforeCommit) => {
    const before = state.value?.events[0]?.seq;
    if (
      !before ||
      state.key !== key ||
      !state.value.hasOlder ||
      historyRequest.current?.key === key
    )
      return;
    const request = { key };
    historyRequest.current = request;
    setLoadingOlder(true);
    try {
      const page = await rpc(host, "events.list", {
        taskId: id,
        beforeSeq: before,
        limit: 120,
      });
      if (currentKey.current !== key || historyRequest.current !== request) return;
      if (page.events?.length && typeof beforeCommit === "function") beforeCommit();
      set((old) =>
        old.key === key && old.value
          ? {
              ...old,
              value: {
                ...old.value,
                events: mergeEvents(page.events || [], old.value.events),
                hasOlder: !!page.hasOlder,
              },
            }
          : old,
      );
    } catch (e) {
      if (currentKey.current === key && historyRequest.current === request)
        set((old) => ({ ...old, error: errText(e) }));
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        setLoadingOlder(false);
      }
    }
  }, [key, host, id, state.key, state.value]);
  return {
    ...(state.key === key ? state : { value: null, error: "", loading: !!id }),
    loadOlder, loadingOlder,
  };
}
