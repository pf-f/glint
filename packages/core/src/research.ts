// A compact, inert interchange format for one assistant-reported result.
// The recorded assistant text is the immutable source, even when parsing fails.
export interface ResearchResult {
  title: string;
  source: string;
  method: string;
  chart: "bar" | "line" | "table";
  columns: string[];
  rows: (string | number | null)[][];
}
export type ResearchRequest = { sourceSeq?: number };

function label(value: unknown, max: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

export function parseResearch(text: string): {data: ResearchResult; before: string; after: string} | null {
  if (typeof text !== "string" || text.length > 128_000) return null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex(line => /^```glint-result\s*$/i.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, i) => i > start && /^```\s*$/.test(line));
  if (end < 0 || lines.some((line,i) => i > end && /^```glint-result\s*$/i.test(line))) return null;
  const body = lines.slice(start + 1, end).join("\n");
  if (body.length > 64_000) return null;
  try {
    const { title, source, method, chart, columns, rows } = JSON.parse(body,
      (_key, value, context?: {source?: string}) => {
        // JSON numbers smaller than the host can represent must not become recorded zeros.
        if (value === 0 && context?.source && /[1-9]/.test(context.source.split(/[eE]/)[0]))
          throw new RangeError("Measurement underflow");
        return value;
      });
    if (!label(title,140) || !label(source,500) || !label(method,1000) ||
        !["table","line","bar"].includes(chart) ||
        !Array.isArray(columns) || columns.length < 2 || columns.length > 12 ||
        !columns.every(c => label(c, 96)) || new Set(columns.map(c => c.trim())).size !== columns.length ||
        !Array.isArray(rows) || !rows.length || rows.length > 200 ||
        !rows.every(row => Array.isArray(row) && row.length === columns.length &&
          row.every((v:unknown) => v === null || (Number.isFinite(v) && Math.abs(v as number) <= Number.MAX_SAFE_INTEGER) ||
            label(v, 300)))) return null;
    const data = {title, source, method, chart, columns, rows};
    return { data, before: lines.slice(0, start).join("\n").trim(), after: lines.slice(end + 1).join("\n").trim() };
  } catch { return null; }
}

export function numericColumns(result: ResearchResult) {
  return result.columns.flatMap((_, i) => i > 0 &&
    result.rows.some(row => typeof row[i] === "number") &&
    result.rows.every(row => row[i] === null || typeof row[i] === "number") ? [i] : []);
}

export function resultTsv({columns, rows}: ResearchResult) {
  // Prevent untrusted strings from becoming spreadsheet formulas on paste.
  return [columns, ...rows].map(row => row.map(v => {
    if (typeof v === "string" && /^\s*[+=@-]/u.test(v)) return "'" + v;
    return v ?? "";
  }).join("\t")).join("\n");
}

// A saved reply can be viewed as a different chart or as a table. Keep its
// original title on the record and remove only a clear presentation suffix.
export function researchTitle(title: string) {
  const subject = title.trim()
    .replace(/^(?:bar|line) (?:chart|graph) of\s+/i, "")
    .replace(/(?:\s*[-–—:：·]?\s*(?:柱状图|折线图|条形图)|(?:\s+|\s*[-–—:：·]\s*)(?:bar|line) (?:chart|graph))(?=\s*(?:[（(][^()（）]+[）)])?$)/i, "")
    .trim();
  return subject && !/^[（(]/.test(subject) ? subject : title;
}
