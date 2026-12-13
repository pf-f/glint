import React, { memo, useLayoutEffect, useRef, useState } from "react";
import { ChartColumn, ChartLine, Check, ChevronRight, Copy, CornerUpLeft, MessageSquarePlus, Table2 } from "lucide-react";
import { numericColumns, parseResearch, researchTitle, resultTsv } from "../../core/src/research";
import { rpc, useT } from "./shared";
import ResearchCheck from "./ResearchCheck";
import Markdown from "./Markdown";

function DataTable({ data }) {
  const t = useT();
  return <div className="research-table" tabIndex={0} role="region" aria-label={researchTitle(data.title)}>
    <table>
      <thead><tr>{data.columns.map(c => <th scope="col" key={c}>{c}</th>)}</tr></thead>
      <tbody>{data.rows.map((row,i) => <tr key={i}>
        {row.map((v,j) => <td key={j} data-number={typeof v === "number"}>
          {v ?? <span title={t("缺失", "Missing")}>—</span>}
        </td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

// Categorical x positions keep the connection to the original table explicit.
// Nulls have no mark or interpolated segment. Bars always include zero.
function Figure({ data, view, column, numeric, setColumn }) {
  const t = useT();
  const frame = useRef(null);
  const [width, setWidth] = useState(580);
  const [compact, setCompact] = useState(() => window.innerHeight <= 710);
  const [point, setPoint] = useState(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(entries => {
      const entry = entries.find(item => item.target === frame.current);
      if (entry) setWidth(Math.max(208, Math.round(entry.contentRect.width)));
      setCompact(window.innerHeight <= 710);
    });
    observer.observe(frame.current);
    observer.observe(document.documentElement);
    return () => observer.disconnect();
  }, []);
  const values = data.rows.map(row => row[column]);
  const measured = values.filter(v => v !== null);
  const min = Math.min(0, ...measured), max = Math.max(0, ...measured);
  const span = max - min || 1;
  const unit = Math.max(Number.MIN_VALUE, 10 ** Math.floor(Math.log10(span / 4)));
  const step = [1,2,2.5,5,10].map(v => v * unit).find(v => v >= span / 4);
  const first = Math.floor(min / step), last = min === 0 && max === 0 ? 1 : Math.ceil(max / step);
  const bottom = compact ? 118 : 182, top = 19, left = 62, right = width - 12;
  const delta = (right - left) / data.rows.length;
  const x = i => left + delta * (i + 0.5);
  const y = value => bottom - ((value / step - first) / (last - first)) * (bottom - top);
  const barWidth = Math.min(56, delta * 0.56);
  const text = value => {
    if (value === 0) return "0";
    if (Math.abs(value) >= 1e5 || Math.abs(value) < 1e-3) return value.toExponential(1);
    return String(+value.toPrecision(5));
  };
  const stride = Math.max(1, Math.ceil(54 / delta));
  // Do not use the rounded axis formatter for measurements. Suppress labels
  // that would collide. The original number is always available on hover.
  const showValues = stride === 1 && data.rows.length <= 10 &&
    measured.every(v => String(v).length * 8 + 6 <= delta);
  const label = i => data.rows[i][0] ?? "—";
  const description = i => String(label(i)) + " · " + data.columns[column] + "  " +
    (values[i] ?? t("缺失", "Missing"));
  const series = values.map((v,i) => v === null ? "" :
    ((i && values[i-1] !== null) ? "L" : "M") + x(i) + " " + y(v)).join(" ");
  const kind = view === "line" ? t("折线图","Line chart") : t("柱状图","Bar chart");
  const measure = point !== null ? description(point) : numeric.length > 1
    ? t(measured.length + " 个有效值 · " + (values.length - measured.length) + " 个缺失",
      measured.length + " values · " + (values.length - measured.length) + " missing")
    : data.columns[column];
  return <div className="research-figure" ref={frame}>
    <div className="research-measure">
      {numeric.length > 1 && <select aria-label={t("图表指标", "Measure")} value={column}
        onChange={e => {setPoint(null); setColumn(Number(e.target.value));}}>
        {numeric.map(i => <option value={i} key={i}>{data.columns[i]}</option>)}
      </select>}
      <span title={measure} aria-live="polite">{measure}</span>
    </div>
    <svg role="img" aria-label={[researchTitle(data.title),kind,data.columns[column]].join(" · ")} viewBox={"0 0 " + width + " " + (bottom+36)}
      onPointerLeave={() => setPoint(null)}>
      {Array.from({length:last-first+1}, (_,i) => (i + first) * step).map((tick,i) =>
        <g key={i}>
          <line x1={left} x2={right} y1={y(tick)} y2={y(tick)} className={tick ? "grid-line" : "zero-line"} />
          <text x={left-9} y={y(tick)+4} textAnchor="end">{text(tick)}</text>
        </g>)}
      {view === "line" && <path d={series} className="research-path" />}
      {values.map((v,i) => {
        const active = point === i;
        const full = String(label(i));
        const chars = Array.from(full);
        const maxChars = Math.max(2, Math.floor(Math.min(stride*delta, 150) / 13));
        const short = chars.length > maxChars ? chars.slice(0,maxChars-1).join("") + "…" : full;
        return <g key={i} data-active={active}>
          {v !== null && (view === "bar" && v !== 0
            ? <rect className="research-mark" rx={Math.min(4,barWidth / 4)} x={x(i)-barWidth/2}
                y={Math.min(y(v), y(0))} width={barWidth} height={Math.abs(y(0)-y(v))} />
            : <circle className="research-mark" cx={x(i)} cy={y(v)} r={active ? 5 : Math.min(4,delta * 0.36)}/>)}
          {showValues && v !== null && <text className="mark-label" x={x(i)} y={y(v)+(v < 0 ? 14 : -8)}
            textAnchor="middle">{String(v)}</text>}
          {i % stride === 0 && <text x={Math.min(right-13, x(i))} y={bottom+29} textAnchor="middle">{short}</text>}
          <rect x={x(i)-delta/2} y={0} width={delta} height={bottom+34} fill="transparent"
            onPointerEnter={() => setPoint(i)}><title>{description(i)}</title></rect>
        </g>;
      })}
    </svg>
    <small>{data.columns[0]}{view === "line" && t(" · 按行顺序等距显示", " · Equally spaced in row order")}</small>
  </div>;
}

function Origin({ host, taskId, seq }) {
  const t = useT();
  const [state,setState] = useState(null);
  async function reveal() {
    const original = document.querySelector('.timeline .research-result[data-seq="' + seq + '"]');
    if (original) {
      original.focus({preventScroll:true});
      original.scrollIntoView({block:"center"});
      return;
    }
    if (state && state !== "error") return setState(null);
    setState("loading");
    try {
      const page = await rpc(host, "task.open", {taskId, beforeSeq:seq+1, limit:1});
      const event = page.events.find(e => e.seq === seq && e.type === "agent.message");
      const result = event?.payload.research && !event.payload.incomplete && parseResearch(event.payload.text);
      setState(result?.data || "error");
    } catch { setState("error"); }
  }
  return <div className="research-source-row">
    <button type="button" className="research-origin" onClick={reveal} disabled={state === "loading"}>
      <CornerUpLeft size={13}/>{t("基于结果", "Based on result")} #{seq}
    </button>
    {state === "error" && <small role="alert">{t("暂时无法打开原结果", "Original result unavailable")}</small>}
    {state?.rows && <><strong>{researchTitle(state.title)}</strong><DataTable data={state}/></>}
  </div>;
}

function ResultCard({ data, seq, origin, host, taskId, revise }) {
  const t = useT();
  const numeric = numericColumns(data);
  const [view, setView] = useState(numeric.length && data.rows.length <= 60 ? data.chart : "table");
  const [column, setColumn] = useState(numeric[0]);
  const [copy, setCopy] = useState("");
  const [details, setDetails] = useState(false);
  const views = [
    ["bar", ChartColumn, t("柱状图","Bar chart")],
    ["line", ChartLine, t("折线图","Line chart")],
    ["table", Table2, t("数据表","Table")],
  ];
  async function copyTable() {
    try {
      await navigator.clipboard.writeText(resultTsv(data));
      setCopy("ok");
    } catch { setCopy("error"); }
  }
  return <section tabIndex={-1} className="research-result" data-seq={seq} aria-label={researchTitle(data.title)}>
    {origin && <Origin host={host} taskId={taskId} seq={origin}/>}
    <header>
      <div className="research-heading">
        <small>{t("助理分析","Assistant analysis")} · #{seq}</small>
        <h3 title={data.title}>{researchTitle(data.title)}</h3>
      </div>
      {!!numeric.length && <div role="group" className="research-views" aria-label={t("结果视图","Result view")}>
        {views.map(([id, Icon, label]) => <button type="button" key={id} title={label} aria-label={label}
          aria-pressed={view === id} data-view={id} onClick={() => setView(id)}><Icon size={16}/></button>)}
      </div>}
    </header>
    {view === "table" ? <DataTable data={data} /> :
      <Figure key={view} data={data} view={view} column={column} numeric={numeric} setColumn={setColumn}/>}
    {details && <dl>
      <dt>{t("数据来源","Source")}</dt><dd>{data.source}</dd>
      <dt>{t("分析方法","Method")}</dt><dd>{data.method}</dd>
      <dt>{t("表格规模","Shape")}</dt><dd>{t(data.rows.length+" 行，"+data.columns.length+" 列", data.rows.length+" rows, "+data.columns.length+" columns")}</dd>
    </dl>}
    <footer>
      <button type="button" className="research-info" onClick={() => setDetails(d => !d)} aria-expanded={details}>
        <ChevronRight size={14}/>{t("来源与方法","Source & method")}
      </button>
      {!!numeric.length && revise && <ResearchCheck host={host} taskId={taskId} seq={seq}
        data={data} observed={column} revise={revise}/>}
      <button type="button" className="research-copy" onClick={copyTable} title={t("复制数据表","Copy table")}
        aria-label={t("复制数据表","Copy table")} onBlur={() => setCopy("")}>
        {copy === "ok" ? <Check size={14}/> : <Copy size={14}/>}
        <span>{copy === "ok" ? t("已复制","Copied") : t("复制表格","Copy table")}</span>
      </button>
      {revise && <button type="button" className="research-revise" onClick={() => revise({ sourceSeq:seq, title:researchTitle(data.title) })}>
        <MessageSquarePlus size={14}/>{t("继续调整","Refine")}
      </button>}
    </footer>
    {copy === "error" && <small role="alert">{t("复制失败，请在表格中选择数据。","Copy failed. Select cells in the table.")}</small>}
  </section>;
}

export default memo(function ResearchReply({ text, seq, origin, host, taskId, revise, ...markdown }) {
  const t = useT();
  const result = React.useMemo(() => parseResearch(text), [text]);
  if (!result) return <>
    {text.includes("```glint-result") && <small className="research-note">
      {t("数据格式不完整，已保留原回复。", "Couldn't read the result. The original reply is shown below.")}
    </small>}
    <Markdown {...markdown} text={text}/>
  </>;
  return <>
    {result.before && <Markdown {...markdown} text={result.before}/>}
    <ResultCard data={result.data} seq={seq} origin={origin} host={host} taskId={taskId} revise={revise}/>
    {result.after && <Markdown {...markdown} text={result.after}/>}
  </>;
});
