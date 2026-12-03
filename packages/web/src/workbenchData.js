import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc, errText, safeRead, safeStore } from "./shared";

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
          const full = channel.full,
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
            if (current()) setErrors((old) => ({ ...old, [host]: errText(e) }));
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
export function useDetail(host, id, tick) {
  const key = JSON.stringify([host, id]);
  const cursor = useRef({ key: null, seq: 0 });
  const currentKey = useRef(key);
  currentKey.current = key;
  const [state, set] = useState({
    key: null,
    value: null,
    error: "",
    loading: false,
  });
  const historyRequest = useRef(null);
  useEffect(() => {
    if (!id) {
      cursor.current = { key: null, seq: 0 };
      return;
    }
    let alive = true;
    const delta = cursor.current.key === key;
    set((old) => ({
      key,
      value: old.key === key ? old.value : null,
      error: "",
      loading: true,
    }));
    async function load() {
      let seq = delta ? cursor.current.seq : 0;
      let page,
        events = [];
      do {
        page = await rpc(host, "task.open", {
          taskId: id,
          limit: 120,
          ...(delta ? { afterSeq: seq } : { tail: true }),
        });
        if (!alive) return;
        events.push(...(page.events || []));
        const next = Number(page.nextSeq ?? events.at(-1)?.seq ?? seq);
        if (next <= seq) break;
        seq = next;
      } while (delta && page.hasMore);
      cursor.current = { key, seq };
      set((old) => {
        const before = delta && old.key === key ? old.value : null;
        return {
          key,
          error: "",
          loading: false,
          value: {
            ...page,
            segments: page.segments || [],
            pendingApprovals: page.pendingApprovals || [],
            events: mergeEvents(before?.events || [], events),
            hasOlder: before?.hasOlder ?? !!page.hasOlder,
          },
        };
      });
      if (
        seq &&
        !page.task?.readOnly &&
        !page.task?.archived &&
        !page.task?.workspaceArchived &&
        (page.task?.lastSeenSeq ?? -1) < seq
      )
        rpc(host, "task.markSeen", { taskId: id, upToSeq: seq }).catch(
          () => {},
        );
    }
    load().catch((e) => {
      if (alive)
        set((old) => ({ ...old, key, error: errText(e), loading: false }));
    });
    return () => {
      alive = false;
    };
  }, [host, id, key, tick]);
  const loadOlder = useCallback(async () => {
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
    try {
      const page = await rpc(host, "events.list", {
        taskId: id,
        beforeSeq: before,
        limit: 120,
      });
      if (currentKey.current !== key) return;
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
      if (currentKey.current === key)
        set((old) => ({ ...old, error: errText(e) }));
    } finally {
      if (historyRequest.current === request) historyRequest.current = null;
    }
  }, [key, host, id, state.key, state.value]);
  return {
    ...(state.key === key ? state : { value: null, error: "", loading: !!id }),
    loadOlder,
  };
}
