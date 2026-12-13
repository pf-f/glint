import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { exec, fail, type Dict, type Provider } from "./common.ts";
import { stdioRpc } from "./rpc.ts";
import { executableInvocation } from "./windows.ts";
import { codexEnvironment, codexGroupingScope } from "./state.ts";
import { finishCodexGrouping, type NativeGroup } from "./native-groups.ts";

type NativeRpc = ReturnType<typeof stdioRpc>;
export interface NativeMessage { role: "user" | "assistant"; text: string; turnId?: string; historyIndex?: number }
export interface NativeSnapshot {
  cursor: string | null; gap: boolean; messages: NativeMessage[];
  section?: string; projectId?: string; title?: string;
  verifiedIdle?: boolean;
  requiresIdleConfirmation?: boolean;
}
export const absent = () => fail("日常账号里找不到这条会话，或工作目录已经变化。", "ERR_NATIVE_SESSION_MISSING");
const busy = () => fail("这条会话仍在官方应用中运行。请等待回合结束后再接回。", "ERR_NATIVE_SESSION_BUSY");
const archived = () => fail("这条会话已在官方客户端归档。要在官方客户端继续，请先恢复会话。", "ERR_NATIVE_ARCHIVED");

async function personalCodex<T>(binary: string, fn: (rpc: NativeRpc, scope: string) => Promise<T>) {
  const personal = await codexEnvironment();
  const env = { ...process.env, ...personal };
  const cmd = executableInvocation(binary, ["app-server"], env);
  const rpc = stdioRpc(cmd.binary, cmd.args, homedir(), cmd.env, async () => null, () => {});
  try {
    await rpc.call("initialize", { clientInfo: { name: "glint", version: "1" }, capabilities: { experimentalApi: true } }, 5000);
    rpc.notify("initialized");
    return await fn(rpc, codexGroupingScope(personal));
  } finally { await rpc.close(); }
}
async function readCodexThread(rpc: NativeRpc, id: string, cwd: string, includeTurns: boolean) {
  const thread = (await rpc.call("thread/read", { threadId: id, includeTurns }, 5000)).thread;
  if (thread?.id !== id || typeof thread.cwd !== "string" || await realpath(thread.cwd) !== await realpath(cwd)) throw absent();
  return thread as Dict;
}
async function isArchivedCodexThread(rpc: NativeRpc, id: string) {
  const page = await rpc.call("thread/list", {includedThreadIds:[id], archived:true, limit:1, modelProviders:[]}, 5000);
  return page.data?.some((row: Dict) => row.id === id) === true;
}
export async function groupPersistedCodexThread(binary: string, id: string, cwd: string, group: NativeGroup, dataDir: string, expectedScope?: string) {
  await personalCodex(binary, async (rpc, scope) => {
    if (expectedScope && scope !== expectedScope) throw absent();
    if (await isArchivedCodexThread(rpc, id)) return;
    const current = () => readCodexThread(rpc, id, cwd, false);
    await finishCodexGrouping(rpc, group, await current(), dataDir, scope, current);
  });
}
export async function readCodexSection(binary: string, id: string, cwd: string): Promise<string | null> {
  return personalCodex(binary, async rpc => {
    if (await isArchivedCodexThread(rpc, id)) throw archived();
    const thread = await readCodexThread(rpc, id, cwd, false);
    return typeof thread.section?.name === "string" ? thread.section.name : null;
  });
}
export function externalCodexTurns(thread: Dict, after?: string | null): NativeSnapshot {
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  if (thread.status?.type === "active" || turns.some((t: Dict) => t.status === "inProgress")) throw busy();
  const cursor = turns.at(-1)?.id || null;
  let gap = !Array.isArray(thread.turns);
  const messages: NativeMessage[] = [];
  if (after !== undefined) {
    const start = after === null ? 0 : turns.findIndex((t: Dict) => t.id === after) + 1;
    if (after && !start) gap = true;
    else for (const turn of turns.slice(start)) {
      if (!turn.id || !Array.isArray(turn.items) || ["summary","notLoaded"].includes(turn.itemsView)) { gap = true; continue; }
      for (const item of turn.items) {
        if (item.type !== "userMessage" && item.type !== "agentMessage") continue;
        if (item.type === "userMessage" && item.content?.some((c: Dict) => c.type !== "text")) gap = true;
        const body = item.type === "userMessage" ? item.content?.filter((c: Dict) => c.type === "text").map((c: Dict) => c.text).join("\n") : item.text;
        if (typeof body !== "string" || !body.trim()) continue;
        messages.push({ role: item.type === "userMessage" ? "user" : "assistant", text: body, turnId: turn.id });
      }
    }
  }
  const terminalHistory = turns.length > 0 &&
    turns.every((turn: Dict) => ["completed", "interrupted", "failed"].includes(turn.status));
  return { cursor, gap, messages, section: thread.section?.name, projectId: thread.projectId,
    ...(terminalHistory && thread.status?.type === "idle" ? { verifiedIdle: true } : {}),
    ...(terminalHistory && thread.status?.type === "notLoaded" ? { requiresIdleConfirmation: true } : {}) };
}
export function externalOpenCodeMessages(data: Dict, after?: string | null): NativeSnapshot {
  const rows: Dict[] = Array.isArray(data.messages) ? data.messages : [];
  const time = data.info?.time;
  if (time?.archived && after === undefined) throw archived();
  if (time?.busy && (!time.idle || time.busy > time.idle)) throw busy();
  const cursor = rows.at(-1)?.id || null;
  const messages: NativeMessage[] = [];
  let gap = !Array.isArray(data.messages);
  if (after !== undefined) {
    const start = after === null ? 0 : rows.findIndex(m => m.id === after) + 1;
    if (after && !start) gap = true;
    else for (const row of rows.slice(start)) {
      if (row.type !== "user" && row.type !== "assistant") continue;
      if (row.type === "user" && row.files?.length) gap = true;
      const body = row.type === "user" ? row.text : row.content?.filter((v: Dict) => v.type === "text").map((v: Dict) => v.text).join("\n");
      if (typeof body !== "string" || !body.trim() || !row.id) { gap = true; continue; }
      messages.push({role:row.type, text:body, turnId:row.id});
    }
  }
  const verifiedIdle = Number.isFinite(time?.idle) && time.idle > 0 &&
    (time.busy === undefined || (Number.isFinite(time.busy) && time.idle >= time.busy));
  return {cursor, gap, messages, projectId:data.info?.projectID, title:typeof data.info?.title === "string" ? data.info.title : undefined,
    ...(verifiedIdle ? { verifiedIdle } : {})};
}

type ReplayedMessage = Pick<NativeMessage,"role"|"text">;
export function externalAgyMessages(rows: ReplayedMessage[], after?: string | null) : NativeSnapshot {
  const signature = (count: number) => {
    const digest = createHash("sha256").update(JSON.stringify(rows.slice(0,count))).digest("hex");
    return count + ":" + digest;
  };
  // ACP replay has no item IDs. Only append after an exact verified history prefix.
  const cursor = signature(rows.length);
  if (after === undefined) return {cursor, gap:false, messages:[]};
  const count = Number(after?.split(":")[0]);
  if (!after || !Number.isSafeInteger(count) || count < 0 || count > rows.length || signature(count) !== after)
    return {cursor, gap:true, messages:[]};
  return {cursor, gap:false, messages:rows.slice(count).map((m,i)=>({...m,historyIndex:count+i}))};
}
async function agyHistory(binary: string, id: string, cwd: string, after?: string | null) {
  const rows: ReplayedMessage[] = [];
  let gap = false;
  const cmd = executableInvocation(binary, ["acp"], process.env);
  const rpc = stdioRpc(cmd.binary, cmd.args, cwd, cmd.env, async(method, p, requestId) => {
    if (requestId !== undefined) throw Error("History reader does not execute tools");
    if (method !== "session/update" || p.sessionId !== id) return;
    const update=p.update || {}, role=update.sessionUpdate === "user_message_chunk" ? "user"
      : update.sessionUpdate === "agent_message_chunk" ? "assistant" : null;
    if (!role) return;
    if (update.content?.type !== "text" || typeof update.content.text !== "string") { gap=true; return; }
    const last=rows.at(-1);
    if (last?.role === role) last.text += update.content.text;
    else rows.push({role,text:update.content.text});
  },()=>{});
  try {
    const init=await rpc.call("initialize",{protocolVersion:1, clientCapabilities:{}, clientInfo:{name:"glint",version:"1"}},5000);
    if (init.agentCapabilities?.loadSession !== true || !/antigravity/i.test(init.agentInfo?.name || "")) return {cursor:null,gap:true,messages:[]};
    const loaded=await rpc.call("session/load",{cwd,sessionId:id,mcpServers:[]},9000);
    if (loaded?.sessionId != null && loaded.sessionId !== id) throw absent();
    const result=externalAgyMessages(rows,after);
    return {...result,gap:gap||result.gap||!rows.length};
  } finally { await rpc.close(); }
}

export async function inspectNative(provider: Provider, binary: string, id: string, cwd: string, after?: string | null): Promise<NativeSnapshot> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,127}$/.test(id)) throw absent();
  if (provider === "codex") return personalCodex(binary, async rpc => {
    if (after === undefined && await isArchivedCodexThread(rpc, id)) throw archived();
    return externalCodexTurns(await readCodexThread(rpc, id, cwd, true), after);
  });
  // The desktop's existing background service can omit streamed text from an
  // otherwise valid export. A fresh CLI reader sees the persisted transcript.
  const args = provider === "antigravity" ? ["conversations", "list", "--limit", "0"] : ["session", "export", "--standalone", id];
  const cmd = executableInvocation(binary, args, process.env);
  const { stdout } = await exec(cmd.binary, cmd.args, { env: cmd.env, cwd, timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (provider === "antigravity") {
    const row = stdout.split(/\r?\n/).find(line => line.trimStart().split(/\s+/, 1)[0] === id);
    if (!row) throw absent();
    if (/^\S+\s+.*?\d{2}:\d{2}\s+(?:running|busy|active)\b/i.test(row)) throw busy();
    return agyHistory(binary, id, cwd, after);
  } else {
    const data = JSON.parse(stdout);
    const directory = data.info?.location?.directory ?? data.info?.directory;
    if (data.info?.id !== id || typeof directory !== "string" || await realpath(directory) !== await realpath(cwd)) throw absent();
    return externalOpenCodeMessages(data, after);
  }
}
