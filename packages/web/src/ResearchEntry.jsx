import React, { useState } from "react";
import { createPortal } from "react-dom";
import { ChartNoAxesCombined, ClipboardPaste, FlaskConical, Paperclip, Table2, X } from "lucide-react";
import { IconButton, Modal, useT } from "./shared";
import "./styles/research.css";

const sample = "\n```csv\ngroup,strength_MPa\nA,10\nA,12\nA,14\nB,18\nB,21\nB,24\nC,12\nC,14\nC,16\nD,24\nD,26\nD,28\n```";

export function ResearchStart({ active, select, attach, canExample, example }) {
  const t = useT();
  if (!active) return <button type="button" className="research-start" onClick={() => select({})}>
    <FlaskConical size={15}/>{t("科研分析", "Research")}
  </button>;
  return <div className="research-intro">
    <span>{t("添加 CSV 或 TSV，或用「粘贴表格」插入数据。告诉助理想比较什么，收到图表后可以复算和追问。",
      "Attach a CSV or TSV, or use Paste table. Ask a question, then check and refine the results here.")}</span>
    <div>
      <button type="button" onClick={attach}><Paperclip size={14}/>{t("添加数据", "Attach data")}</button>
      {canExample && <button type="button" className="research-example" onClick={() => example(t(
        "比较四种材料的平均拉伸强度，按 A、B、C、D 的顺序画柱状图。结果仅保留组名（只写字母）和均值（MPa）两列。\n模拟数据（MPa），每组 3 次测量",
        "Compare mean tensile strengths across four materials. Show a bar chart in A, B, C, D order with just two columns, group letter and mean (MPa).\nSimulated data in MPa, three measurements per group") + sample)}>
        <Table2 size={14}/>{t("试用模拟数据", "Try simulated data")}
      </button>}
    </div>
  </div>;
}

function PasteTable({ close, insert }) {
  const t = useT();
  const [raw, setRaw] = useState("");
  const [kind, setKind] = useState("");
  const format = kind || (raw.split("\n",1)[0].includes("\t") ? "tsv" : "csv");
  const lines = raw.replace(/\n+$/g,"").split("\n");
  const separator = format === "tsv" ? "\t" : ",";
  const tooBig = raw.length > 64000;
  const valid = !tooBig && lines.length > 1 && lines[0].includes(separator) &&
    !raw.includes("```") && !raw.includes("\0");
  return createPortal(<Modal title={t("粘贴表格","Paste table")} close={close}>
    <div className="modal-body research-paste-body">
      <label>{t("从电子表格复制数据，第一行请保留列名。","Copy cells from your spreadsheet with column names in the first row.")}
        <textarea autoFocus rows={8} spellCheck={false} value={raw} onChange={e => setRaw(e.target.value)}
          placeholder={t("在这里粘贴含表头的数据…","Paste your table with headers here…")}/>
      </label>
      <div>
        <select value={kind} aria-label={t("分隔符","Delimiter")} onChange={e => setKind(e.target.value)}>
          <option value="">{t("自动识别","Auto") + " · " + format.toUpperCase()}</option>
          <option value="tsv">{t("制表符","Tab")} · TSV</option>
          <option value="csv">{t("逗号","Comma")} · CSV</option>
        </select>
        <small role="status">{tooBig ? t("这份表格较大，请改用附件。","Please attach this larger table as a file.")
          : raw && !valid ? t("请检查表头、分隔符和数据行。","Check the headers, delimiter and data rows.")
          : t("只加入草稿，发送前可编辑。","Editable in the draft before sending.")}</small>
        <button type="button" disabled={!valid} className="primary" onClick={() => {
          close();
          insert("```" + format + "\n" + lines.join("\n") + "\n```");
        }}>{t("加入草稿","Add to draft")}</button>
      </div>
    </div>
  </Modal>,document.body);
}

export function ResearchMode({ value, select, disabled }) {
  const [pasting, setPasting] = useState(false);
  const t = useT();
  return <div className="research-mode">
    <span><FlaskConical size={14}/>{t("科研分析", "Research")}</span>
    {value.sourceSeq ? <button disabled={disabled} type="button" onClick={() => select({})}
      title={t("下一轮会附上这份结果的数据与方法。点击移除引用。", "The next turn includes this table and method. Click to remove.")}>
      <ChartNoAxesCombined size={13}/><span>#{value.sourceSeq} · {value.title}</span><X size={12}/>
    </button> : <small>{t("结果随回复显示", "Results appear in the reply")}</small>}
    <button type="button" className="research-clipboard" disabled={disabled} onClick={() => setPasting(true)}
      aria-label={t("粘贴表格","Paste table")} title={t("粘贴表格","Paste table")}>
      <ClipboardPaste size={14}/><span>{t("粘贴表格","Paste table")}</span>
    </button>
    {pasting && !disabled && <PasteTable close={() => setPasting(false)} insert={text => select(value,text)}/>}
    <IconButton disabled={disabled} icon={X} label={t("退出科研分析", "Exit research mode")} onClick={() => select(null)}/>
  </div>;
}
