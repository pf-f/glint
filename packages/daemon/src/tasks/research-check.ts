import { parse } from "csv-parse/sync";
import { attachmentText } from "../../../core/src/attachments.ts";
import { digest } from "../../../core/src/handoff.ts";
import { numericColumns, parseResearch, type ResearchResult } from "../../../core/src/research.ts";
import { TaskError, type FrozenAttachment, type ResearchCalculation, type ResearchComparison } from "../../../protocol/src/tasks.ts";
import { verifyHostAttachment } from "../attachment-upload.ts";
import type { openStore } from "./store.ts";

type Store = ReturnType<typeof openStore>;
type Input = { seq: number; file: FrozenAttachment; inline: boolean };
const invalid = () => new TaskError("ERR_RESEARCH_SOURCE", "请选择本会话中完整的分析结果。");
const badTable = () => new TaskError("ERR_RESEARCH_TABLE", "请使用有唯一表头、各行列数相同的 UTF-8 CSV 或 TSV。");
const tooLarge = () => new TaskError("ERR_RESEARCH_SIZE", "复算支持 1 MiB、2 万行、64 列、200 组以内的表格。");
const badGroup = () => new TaskError("ERR_RESEARCH_GROUP", "分组名不能为空，结果首列的组名必须唯一。");
const badValue = () => new TaskError("ERR_RESEARCH_VALUE", "数值列仅支持有限十进制数字和空白。");

// Follow only explicit result references, never paths or provenance claimed by a model.
// The nearest turn with tabular input owns the source, even if it is unreadable.
function inputs(store: Store, taskId: string, seq: number) {
  let result: ResearchResult | undefined;
  for (let depth = 0; depth < 12; depth++) {
    const row = store.get(`SELECT e.payload,d.envelope FROM events e JOIN deliveries d
      ON d.taskId=e.taskId AND d.id=json_extract(e.payload,'$.dispatchId')
      WHERE e.taskId=? AND e.seq=? AND e.type='agent.message' AND d.state='delivered'`, taskId, seq);
    if (!row) throw invalid();
    const reply = JSON.parse(row.payload), env = JSON.parse(row.envelope);
    const parsed = reply.research?.version === 1 && env.research?.version === 1 &&
      !reply.private && !reply.incomplete && parseResearch(reply.text);
    if (!parsed) throw invalid();
    result ??= parsed.data;
    const list: Input[] = [];
    for (const file of env.attachments ?? []) {
      if (/\.(csv|tsv)$/i.test(file.name)) list.push({ seq, file, inline: false });
    }
    // Pasted tables must be explicitly marked by the user. Do not scan compiled
    // prompts, assistant text or earlier conversational context for measurements.
    const message = String(env.displayText ?? "");
    for (const match of message.matchAll(/^```(csv|tsv)[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gim)) {
      const bytes = Buffer.from(match[2]);
      list.push({ seq, inline: true, file: { name: match[1].toUpperCase(), size: bytes.length,
        sha256: digest(bytes), bytesBase64: bytes.toString("base64") } });
      if (list.length > 64) throw tooLarge();
    }
    const prior = env.research.sourceSeq;
    if (list.length || prior === undefined) return { result: result!, list };
    if (!Number.isSafeInteger(prior) || prior < 1 || prior >= seq || prior !== reply.research.sourceSeq)
      throw invalid();
    seq = prior;
  }
  throw invalid();
}

function readTable(dataDir: string, file: FrozenAttachment) {
  if (file.size > 1024 * 1024) throw tooLarge();
  let bytes: Buffer;
  if (file.storage === "host_file") {
    // Copy during verification on the same open descriptor. Never reopen by path.
    const parts: Buffer[] = [];
    verifyHostAttachment(dataDir, file, chunk => parts.push(Buffer.from(chunk)));
    bytes = Buffer.concat(parts);
  } else {
    bytes = Buffer.from(file.bytesBase64, "base64");
    if (bytes.length !== file.size || digest(bytes) !== file.sha256) throw invalid();
  }
  try {
    let count = 0;
    const table: string[][] = parse(attachmentText(bytes), {
      bom: true, delimiter: /(?:^|\.)tsv$/i.test(file.name) ? "\t" : ",", skip_empty_lines: true,
      on_record(record: string[]) {
        if (++count > 20_001 || record.length > 64) throw tooLarge();
        return record;
      },
    });
    const columns = table.shift()?.map(s => s.trim());
    if (!columns || columns.length < 2 || !table.length || new Set(columns).size !== columns.length ||
      columns.some(s => !s || s.length > 128 || /[\u0000-\u001f\u007f]/.test(s))) throw badTable();
    return { columns, table };
  } catch (err) {
    if (err instanceof TaskError) throw err;
    throw badTable();
  }
}

// Scale decimal input once, before converting anything to binary floating
// point. A common scale covers small measurements and exact cancellation.
// Bounds on the input length and exponent keep BigInt operations bounded.
const scale = 320;
const unit = 10n ** BigInt(scale);
const limit = BigInt(Number.MAX_SAFE_INTEGER) * unit;
function decimal(text: string) {
  if (text.length > 128) throw badValue();
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw badValue();
  const fraction = match[3] ?? match[4] ?? "";
  const places = scale + Number(match[5] || 0) - fraction.length;
  if (places < 0 || places > scale + 16) throw badValue();
  const value = BigInt((match[2] ?? "") + fraction) * 10n ** BigInt(places);
  if (value > limit) throw badValue();
  return match[1] === "-" ? -value : value;
}

function aggregate(values: bigint[], op: ResearchCalculation["operation"]) {
  if (op === "count") return values.length;
  if (!values.length) return null;
  let numerator = 0n, denominator = 1n;
  if (op === "median") {
    values.sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
    const i = Math.floor(values.length/2);
    numerator = values[i];
    if (!(values.length % 2)) { numerator += values[i-1]; denominator = 2n; }
  } else if (op === "min") numerator = values.reduce((a,b) => a < b ? a : b);
  else if (op === "max") numerator = values.reduce((a,b) => a > b ? a : b);
  else {
    numerator = values.reduce((a,b) => a + b, 0n);
    if (op === "mean") denominator = BigInt(values.length);
  }
  // Convert once at the JSON boundary with extra precision for division.
  const quotient = (numerator * 10n ** 24n) / denominator;
  const n = Number(String(quotient) + "e-" + (scale+24));
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER ||
      (Number.isInteger(n) && BigInt(n)*unit*denominator !== numerator)) throw badValue();
  return n;
}

function groupName(raw: unknown) {
  const key = String(raw ?? "");
  if (!key.trim() || key.length > 300 || /[\u0000-\u001f\u007f]/.test(key)) throw badGroup();
  return key;
}

export function compareResearch(result: ResearchResult, table: string[][], check: ResearchCalculation) {
  const { group, value, observed, operation } = check;
  if (![group,value].every(i => Number.isSafeInteger(i) && i >= 0 && i < table[0].length) ||
    group === value || !numericColumns(result).includes(observed) ||
    !["mean","median","min","max","count","sum"].includes(operation)) throw invalid();
  const groups = new Map<string, { values: bigint[]; missing: number }>();
  for (const row of table) {
    const key = groupName(row[group]);
    const entry = groups.get(key) ?? { values: [], missing: 0 };
    groups.set(key, entry);
    if (groups.size > 200) throw tooLarge();
    const text = row[value].trim();
    if (!text) { entry.missing++; continue; }
    entry.values.push(decimal(text));
  }
  const reported = new Map<string, number | null>();
  for (const row of result.rows) {
    const key = groupName(row[0]);
    if (reported.has(key)) throw badGroup();
    reported.set(key, row[observed] as number | null);
  }
  const comparison: ResearchComparison[] = [];
  for (const key of new Set([...reported.keys(), ...groups.keys()])) {
    const entry = groups.get(key);
    const a = entry ? aggregate(entry.values, operation) : null, b = reported.get(key) ?? null;
    const close = a !== null && b !== null && !(Number.isInteger(a) && Number.isInteger(b)) &&
      Math.abs(a-b) <= Math.max(Math.abs(a), Math.abs(b))*1e-10;
    comparison.push({group: key, valid: entry?.values.length ?? 0, missing: entry?.missing ?? 0,
      computed: a, reported: b, status: !entry ? "extra" : !reported.has(key) ? "absent" : a === b ? "match" : close ? "close" : "different" });
  }
  return comparison;
}

export function researchCheck(store: Store, dataDir: string, params: Record<string, any>) {
  const { taskId, seq, source, sha256, check } = params;
  if (typeof taskId !== "string" || !Number.isSafeInteger(seq) || seq < 1) throw invalid();
  const { result, list } = inputs(store, taskId, seq);
  const sources = list.map(({ seq, file, inline }) => ({ seq, name: file.name, sha256: file.sha256, inline }));
  if (source === undefined && check === undefined) return { sources };
  if (!Number.isSafeInteger(source) || !list[source] || sha256 !== list[source].file.sha256) throw invalid();
  const { columns, table } = readTable(dataDir, list[source].file);
  if (check !== undefined && (!check || typeof check !== "object")) throw invalid();
  return { sources, columns, rowCount: table.length, comparison: check && compareResearch(result, table, check) };
}
