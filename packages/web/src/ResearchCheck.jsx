import React, { useState } from "react";
import { createPortal } from "react-dom";
import { Calculator, CheckCircle2, FileSpreadsheet, MessageSquarePlus, TriangleAlert } from "lucide-react";
import { numericColumns, researchTitle } from "../../core/src/research";
import { ErrorLine, Modal, useResource, useT } from "./shared";

const method = "task.researchCheck";
function Comparison({ rows, ask }) {
  const t = useT();
  const missing = rows.filter(r => r.status === "match" && r.reported === null).length;
  const near = rows.filter(r => r.status === "close").length;
  const issues = rows.filter(r => r.status !== "match").length - near;
  const labels = {
    match: t("一致", "Match"), close: t("容差内","Within tolerance"), different: t("数值不同", "Different"),
    absent: t("结果缺组", "Missing in result"), extra: t("原表无此组", "Not in source"),
  };
  return <>
    <div className="check-outcome" data-warn={!!issues}>
      {issues ? <TriangleAlert size={16}/> : <CheckCircle2 size={16}/>}
      <strong role="status">{issues ? t(issues + " 组需核对", issues + " to review")
         : missing ? t("无差异，" + missing + " 组均缺失", "No differences, " + missing + " groups missing in both")
        : near ? t("各组均在容差内","All groups within tolerance") : t(rows.length + " 组数值一致", "All " + rows.length + " groups match")}</strong>
      {!!issues && <button type="button" className="check-ask" onClick={ask}>
        <MessageSquarePlus size={14}/>{t("将差异加入草稿", "Add differences to draft")}
      </button>}
    </div>
    <div className="research-table" tabIndex={0} role="region" aria-label={t("逐组比较", "Group comparison")}>
      <table>
        <thead><tr>{[t("组名","Group"),t("有效 / 空白","Valid / blank"),t("助理结果","Reported"),
          t("原表复算","Calculated"),t("对照","Check")].map(s => <th key={s} scope="col">{s}</th>)}</tr></thead>
        <tbody>{rows.map(r => <tr key={r.group} data-status={r.status}>
          <td>{r.group}</td><td>{r.status === "extra" ? "—" : r.valid + " / " + r.missing}</td>
          <td>{r.reported ?? "—"}</td><td>{r.computed ?? "—"}</td><td>{r.status === "match" && r.reported === null ? t("均缺失","Both missing") : labels[r.status]}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <small>{t("按原组名逐字匹配。整数精确比较，小数相对容差 10⁻¹⁰。仅核对所选计算，未验证单位或研究方法。",
      "Exact group names, exact integers, relative tolerance 10⁻¹⁰ for decimals. This checks only the selected calculation. Units and methodology are unverified.")}</small>
  </>;
}

function Calculation({ host, params, data, observed, revise, close }) {
  const t = useT();
  const [options, setOptions] = useState({ group: 0, value: 1, operation: "mean", observed });
  const [request, setRequest] = useState(0);
  const meta = useResource(host, method, params);
  const result = useResource(host, method, { ...params, check: options }, request, !!request);
  const table = meta.value;
  if (meta.error) return <ErrorLine>{meta.error}</ErrorLine>;
  if (!table) return <div role="status">{t("正在核对数据摘要…", "Checking source digest…")}</div>;
  const operations = {
    mean: t("均值","Mean"), median: t("中位数","Median"), sum: t("总和","Sum"),
    min: t("最小值","Minimum"), max: t("最大值","Maximum"), count: t("有效值个数","Count valid"),
  };
  function select(key, label, choices) {
    return <label>{label}
      <select name={key} value={options[key]} onChange={e => {
        const value = key === "operation" ? e.target.value : Number(e.target.value);
        const next = { ...options, [key]: value };
        if (next.group === next.value) next[key === "group" ? "value" : "group"] = options[key];
        setOptions(next);
        setRequest(0);
      }}>
        {choices.map(([id,name]) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>;
  }
  const rows = !!request && !result.loading && !result.error && result.value?.comparison;
  function ask() {
    // Only quote row numbers and numeric values. Never turn untrusted cells into draft instructions.
    const differences = rows.flatMap((r,i) => {
      if (r.status === "match" || r.status === "close") return [];
      const values = (r.reported ?? "—") + " → " + (r.computed ?? "—");
      if (r.status === "absent") return [t("结果缺组", "Missing group") + " (" + values + ")"];
      return ["#" + (i+1) + " (" + values + ")" + (r.status === "extra" ? t(" 原表无此组", " absent in source") : "")];
    });
    const op = operations[options.operation], col = options.observed+1;
    const a = options.group+1, b = options.value+1;
    const ref = "#" + table.sources[params.source].seq + " · " + (params.source+1) + " · SHA-256 " + params.sha256.slice(0,12);
    const note = t("原表 ", "Source ") + ref + "\n" + t("我用原表第 " + a + " 列分组，对第 " + b + " 列求" + op + "（跳过空白），和结果第 " + col +
      " 列有 " + differences.length + " 处差异。请先确认计算方法、单位和缺失值处理是否相同，说明差异原因，再判断是否需要修订。\n结果行号（助理值 → 复算值）",
      "I grouped source column " + a + " and calculated " + op + " on column " + b + " excluding blanks. " +
      differences.length + " differences from result column " + col + ". Compare methods, units and missing values, explain the differences and revise only if needed.\nResult rows (reported → recalculated) ") +
      differences.slice(0,8).join(", ") + (differences.length > 8 ? "…" : "");
    close();
    revise({sourceSeq:params.seq, title:researchTitle(data.title)}, note);
  }
  const columns = Object.entries(table.columns);
  return <>
    <div className="check-meta">
      <span>{t(table.rowCount+" 行数据 · 跳过空白，保留 0", table.rowCount+" rows · Skip blanks, keep zeros")}</span>
      <code title={params.sha256}>SHA-256 {params.sha256.slice(0,12)}</code>
    </div>
    <div className="check-fields">
      {select("group",t("原表分组列","Group by"),columns)}
      {select("value",t("原表数值列","Source values"),columns)}
      {select("operation",t("计算方法","Calculation"),Object.entries(operations))}
      {select("observed",t("对照结果列","Compare with"),numericColumns(data).map(i => [i,data.columns[i]]))}
    </div>
    <div className="check-actions">
      <small>{t("由当前主机计算，不调用助理。","Computed on this host without an agent request.")}</small>
      <button type="button" className="primary check-run" disabled={!!request && result.loading}
        onClick={() => setRequest(v => v+1)}><Calculator size={15}/>
        {request && result.loading ? t("复算中…","Calculating…") : t("复算","Calculate")}
      </button>
    </div>
    {!!request && <ErrorLine>{result.error}</ErrorLine>}
    {rows && <Comparison rows={rows} ask={ask}/>}
  </>;
}

function Source({ host, seq, taskId, ...props }) {
  const t = useT();
  const [selection, setSelection] = useState(-1);
  const {value, error} = useResource(host, method, {taskId, seq});
  if (error) return <ErrorLine>{error}</ErrorLine>;
  if (!value) return <div role="status">{t("正在定位原表…","Locating source…")}</div>;
  const {sources} = value;
  if (!sources.length) return <div className="check-empty">{t(
    "这份结果没有可复算的原表。请在科研分析时添加 CSV 或 TSV，或将数据粘贴到标明 csv 或 tsv 的代码块中。",
    "No source table is linked. Attach a CSV or TSV in Research mode or paste a fenced csv or tsv block.")}</div>;
  const source = sources.length === 1 ? 0 : selection;
  const label = (s,i) => (s.inline ? t("消息内表格","Pasted table") + " · " : "") + s.name +
    t(" · 来源结果 #"," · Source result #") + s.seq + (sources.length > 1 ? " · " + (i+1) : "");
  return <>
    <div className="check-source"><FileSpreadsheet size={17}/>
      {sources.length === 1 ? <strong>{label(sources[0],0)}</strong> :
        <select aria-label={t("原始数据","Source data")} value={source} onChange={e => setSelection(Number(e.target.value))}>
          <option value={-1} disabled>{t("选择要核对的原表","Choose the source to compare")}</option>
          {sources.map((s,i) => <option key={i} value={i}>{label(s,i)}</option>)}
        </select>}
    </div>
    {source >= 0 && <Calculation key={source} host={host} {...props} params={{taskId,seq,source,sha256:sources[source].sha256}}/>}
  </>;
}

export default function ResearchCheck(props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const label = t("用原表复算", "Recalculate");
  return <>
    <button type="button" className="research-check" title={label} aria-label={label} onClick={() => setOpen(true)}>
      <Calculator size={14}/><span>{label}</span>
    </button>
    {open && createPortal(<Modal title={label + " · #" + props.seq} close={close}>
      <div className="modal-body research-check-body">
        <Source {...props} close={close}/>
      </div>
    </Modal>, document.body)}
  </>;
}
