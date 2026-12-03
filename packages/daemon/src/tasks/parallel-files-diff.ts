import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { extname } from "node:path";
import { TaskError } from "../../../protocol/src/tasks.ts";

export const hash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export type Hunk = {
  id: string;
  start: number;
  end: number;
  base: string;
  variants: { source: string; text: string }[];
  conflict: boolean;
};
export type HunkChoice = { id: string; source: string; text?: string };
type Edit = { start: number; end: number; lines: string[]; source: string };
type Segment = { lines: string[]; keys?: string[]; header?: string };
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function linesFor(bytes: Buffer, csv: boolean, delimiter: string): Segment {
  const text = textDecoder.decode(bytes);
  if (text.includes("\0")) throw Error("Binary content");
  if (!csv) {
    const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    if (lines.length > 32768)
      throw Error("Too many distinct records to display");
    return { lines };
  }
  const rows = parse(bytes, {
    delimiter,
    bom: true,
    info: true,
    relax_column_count: false,
  }) as unknown as { record: string[]; info: { bytes: number } }[];
  if (!rows.length || rows.length > 32768 || rows[0].record.length < 2)
    throw Error("No tabular schema");
  let previous = 0;
  const lines = rows.map(({ info }) => {
    const s = bytes.subarray(previous, info.bytes).toString("utf8");
    previous = info.bytes;
    return s;
  });
  if (previous !== bytes.length) throw Error("Ambiguous record boundaries");
  const keys = rows.slice(1).map((r) => r.record[0]);
  if (keys.some((k) => !k.trim()) || new Set(keys).size !== keys.length)
    throw Error("Rows have no unambiguous unique first column");
  return { lines, keys, header: JSON.stringify(rows[0].record) };
}

function tableEdits(base: Segment, next: Segment, source: string): Edit[] {
  if (next.header !== base.header) throw Error("Changed table schema");
  const keys = new Map(base.keys!.map((k, i) => [k, i + 1]));
  const target = new Map(next.keys!.map((k, i) => [k, i + 1]));
  const edits: Edit[] = [];
  if (base.lines[0] !== next.lines[0])
    edits.push({ start: 0, end: 1, lines: [next.lines[0]], source });
  let index = 0;
  let inserted: string[] = [];
  for (const [k, j] of target) {
    const i = keys.get(k);
    if (i === undefined) {
      inserted.push(next.lines[j]);
      continue;
    }
    if (i <= index) throw Error("Row order changed");
    if (inserted.length)
      edits.push({ start: i, end: i, lines: inserted, source });
    inserted = [];
    if (base.lines[i] !== next.lines[j])
      edits.push({ start: i, end: i + 1, lines: [next.lines[j]], source });
    index = i;
  }
  if (inserted.length)
    edits.push({
      start: base.lines.length,
      end: base.lines.length,
      lines: inserted,
      source,
    });
  for (const [k, i] of keys)
    if (!target.has(k)) edits.push({ start: i, end: i + 1, lines: [], source });
  return edits;
}

function textEdits(base: string[], next: string[], source: string): Edit[] {
  let start = 0,
    n = base.length,
    m = next.length;
  while (start < n && start < m && base[start] === next[start]) start++;
  while (n > start && m > start && base[n - 1] === next[m - 1]) {
    n--;
    m--;
  }
  if (start === n && start === m) return [];
  const rows = n - start + 1,
    cols = m - start + 1;
  if (rows * cols > 2_000_000) throw Error("Too many distinct lines to align");
  const lcs = new Uint32Array(rows * cols);
  for (let i = n - 1; i >= start; i--)
    for (let j = m - 1; j >= start; j--) {
      const t = (i - start) * cols + j - start;
      lcs[t] =
        base[i] === next[j]
          ? lcs[t + cols + 1] + 1
          : Math.max(lcs[t + cols], lcs[t + 1]);
    }
  const result: Edit[] = [];
  let i = start,
    j = start,
    active: Edit | undefined;
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === next[j]) {
      active = undefined;
      i++;
      j++;
      continue;
    }
    if (!active) {
      active = { start: i, end: i, lines: [], source };
      result.push(active);
    }
    const t = (i - start) * cols + j - start;
    if (j < m && (i === n || lcs[t + 1] > lcs[t + cols]))
      active.lines.push(next[j++]);
    else active.end = ++i;
  }
  return result;
}

function compose(base: string[], start: number, end: number, edits: Edit[]) {
  let offset = start;
  const out: string[] = [];
  for (const e of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    out.push(...base.slice(offset, e.start), ...e.lines);
    offset = e.end;
  }
  return out.concat(base.slice(offset, end)).join("");
}

export function diffHunks(
  path: string,
  baseBytes: Buffer,
  sources: Map<string, Buffer>,
) {
  const ext = extname(path).toLowerCase(),
    csv = ext === ".csv" || ext === ".tsv",
    delimiter = ext === ".tsv" ? "\t" : ",";
  const base = linesFor(baseBytes, csv, delimiter);
  const all: Edit[] = [];
  for (const [source, bytes] of sources) {
    const other = linesFor(bytes, csv, delimiter);
    all.push(
      ...(csv
        ? tableEdits(base, other, source)
        : textEdits(base.lines, other.lines, source)),
    );
  }
  const groups: { start: number; end: number; edits: Edit[] }[] = [];
  for (const e of all.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = groups.at(-1);
    if (
      last &&
      (e.start < last.end ||
        (e.start === last.start &&
          e.end === e.start &&
          last.end === last.start))
    ) {
      last.end = Math.max(last.end, e.end);
      last.edits.push(e);
    } else groups.push({ start: e.start, end: e.end, edits: [e] });
  }
  const hunks: Hunk[] = groups.map(({ start, end, edits }) => {
    const original = base.lines.slice(start, end).join("");
    const variants = Array.from(sources.keys(), (source) => ({
      source,
      text: compose(
        base.lines,
        start,
        end,
        edits.filter((e) => e.source === source),
      ),
    }));
    return {
      id: hash(JSON.stringify([path, start, end, original, variants])).slice(
        0,
        32,
      ),
      start,
      end,
      base: original,
      variants,
      conflict:
        new Set(variants.map((v) => v.text).filter((v) => v !== original))
          .size > 1,
    };
  });
  return {
    kind: csv ? ("csv" as const) : ("text" as const),
    hunks,
    baseLines: base.lines,
  };
}

export function selectedText(
  path: string,
  baseLines: string[],
  hunks: Hunk[],
  picks: HunkChoice[],
) {
  if (
    !Array.isArray(picks) ||
    picks.length > hunks.length ||
    new Set(picks.map((p) => p.id)).size !== picks.length ||
    picks.some((p) => !hunks.some((h) => h.id === p.id))
  )
    throw new TaskError("ERR_PARALLEL_SELECTION", "选段已变化，请重新比较。");
  const choices = new Map(picks.map((p) => [p.id, p]));
  const edits = hunks.map((h) => {
    const p = choices.get(h.id),
      source = p?.source ?? "current";
    const s =
      source === "base"
        ? h.base
        : source === "manual"
          ? p?.text
          : h.variants.find((v) => v.source === source)?.text;
    if (typeof s !== "string" || Buffer.byteLength(s) > 2 * 1024 * 1024)
      throw new TaskError("ERR_PARALLEL_SELECTION", "所选文本来源或大小无效。");
    return { start: h.start, end: h.end, lines: [s], source };
  });
  let bytes = Buffer.from(compose(baseLines, 0, baseLines.length, edits));
  if (/\.[ct]sv$/i.test(path)) {
    // A selected record originally at EOF may lack its terminator. Preserve record boundaries
    // when a different member supplies a following record, while retaining CRLF/BOM elsewhere.
    const chunks: string[] = [];
    let offset = 0;
    for (const e of edits) {
      chunks.push(...baseLines.slice(offset, e.start), ...e.lines);
      offset = e.end;
    }
    chunks.push(...baseLines.slice(offset));
    const nonempty = chunks.filter(Boolean),
      eol = baseLines[0]?.match(/(?:\r\n|\r|\n)$/)?.[0] ?? "\n";
    bytes = Buffer.from(
      nonempty
        .map((part, i) =>
          i + 1 < nonempty.length && !/[\r\n]$/.test(part) ? part + eol : part,
        )
        .join(""),
    );
  }
  if (/\.[ct]sv$/i.test(path)) {
    try {
      const d = /\.tsv$/i.test(path) ? "\t" : ",";
      const after = linesFor(bytes, true, d),
        before = linesFor(Buffer.from(baseLines.join("")), true, d);
      if (after.header !== before.header) throw Error();
    } catch {
      throw new TaskError(
        "ERR_PARALLEL_SELECTION",
        "合并后的表格结构或记录标识不明确，请选择整份或另存。",
      );
    }
  }
  return bytes;
}
