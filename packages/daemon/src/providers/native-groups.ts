import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Dict } from "./common.ts";

export type GroupMode = "project" | "glint";
export type NativeGroup = { mode: GroupMode; root: string; name: string; title: string };
type Rpc = { call(method: string, params: Dict, timeout?: number): Promise<any> };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function list(rpc: Rpc, method: string) {
  const items: Dict[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.call(method, { limit: 100, ...(cursor && { cursor }) }, 1500);
    if (!Array.isArray(page.data)) throw Error("Invalid list response");
    items.push(...page.data);
    cursor = page.nextCursor || undefined;
    if (cursor && seen.has(cursor)) throw Error("Invalid list cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

const changes = new Map<string, Promise<void>>();
async function sectionFor(rpc: Rpc, dataDir: string, accountScope: string, group: NativeGroup) {
  const dir = join(dataDir, "provider-settings", "codex-sections");
  const key = group.mode === "glint" ? "global" : hash(group.root);
  const file = join(dir, hash(accountScope) + ".json");
  const before = changes.get(file) || Promise.resolve();
  const result = before.then(async () => {
    const sections = await list(rpc, "threadSection/list");
    const registry: Record<string,string> = await readFile(file, "utf8").then(JSON.parse).catch(error => {
      if (error.code === "ENOENT") return {};
      throw error;
    });
    const prior = registry[key];
    if (prior && sections.some(s => s.id === prior)) return prior;
    delete registry[key];
    const desired = group.mode === "glint" ? "Glint" : group.name || basename(group.root);
    const used = new Set(Object.values(registry));
    let matches = sections.filter(s => s.name === desired);
    const collision = group.mode !== "glint" && (desired === "Glint" || matches.some(s => used.has(s.id)) || matches.length > 1);
    const name = collision ? desired + " · " + hash(group.root).slice(0,6) : desired;
    if (collision) matches = sections.filter(s => s.name === name);
    if (matches.length > 1 || matches.some(s=>used.has(s.id))) throw Error("Ambiguous Codex section");
    const section = matches[0] || (await rpc.call("threadSection/create", { name }, 1800)).section;
    if (!section?.id) throw Error("Codex did not confirm the section");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = file + "." + randomUUID();
    await writeFile(temp, JSON.stringify({ ...registry, [key]:section.id }), { mode: 0o600 });
    await rename(temp, file);
    return section.id;
  });
  const end = result.then(() => {}, () => {});
  changes.set(file, end);
  try { return await result; } finally { if (changes.get(file) === end) changes.delete(file); }
}

export async function finishCodexGrouping(rpc: Rpc, group: NativeGroup, thread: Dict, dataDir: string, accountScope: string, current?: () => Promise<Dict>) {
  if (thread.section) return;
  if (!thread.name && group.title) await rpc.call("thread/name/set", { threadId: thread.id, name: group.title.slice(0, 160) }, 1500).catch(() => {});
  const sectionId = await sectionFor(rpc, dataDir, accountScope, group);
  // Listing or creating a section may take time. Honor a concurrent manual move.
  if (current && (await current()).section) return;
  await rpc.call("thread/section/move", { threadId: thread.id, sectionId }, 1500);
}
