import React, { useEffect, useState } from "react";
import { Check, Paperclip, Plus, X } from "lucide-react";
import { providerName, rpc, useT } from "./shared";
import { parseAttachmentReference } from "../../protocol/src/attachment-upload";

export function useRetainUploads(host, attachments) {
  const refs = JSON.stringify(attachments.filter(path => parseAttachmentReference(path)));
  const [result, setResult] = useState(null);
  useEffect(() => {
    const references = JSON.parse(refs);
    if (!references.length) return;
    let active = true;
    const retain = async () => {
      try {
        const { missing } = await rpc(host, "attachment.upload", { action: "retain", references });
        if (active) setResult({ host, refs, missing: missing || [] });
      } catch { /* Hosts predating draft retention still verify on send. */ }
    };
    retain();
    const timer = setInterval(retain, 86400000);
    return () => { active = false; clearInterval(timer); };
  }, [host, refs]);
  return result?.host === host && result?.refs === refs ? result.missing : [];
}

export function RelayFiles({ files, selected, agent, disabled, onChange }) {
  const t = useT();
  if (!files.length) return null;
  const count = selected.length;
  return <section className="relay-files" aria-label={t("随对话转发的附件", "Files to carry over")}>
    <span className="relay-label"><Paperclip size={13}/>{count
        ? <>{t("随对话发给", "Send with chat to")} {providerName(agent)}</>
        : t("不带历史附件，点选添加", "No files carried over. Select to add.")}
      {files.length > 1 && <span>{count}/{files.length}</span>}
    </span>
    {files.map(file => {
      const checked = selected.some(f => f.path === file.path);
      const duplicateName = files.some(f => f.name === file.name && f.path !== file.path);
      const label = duplicateName ? "#" + file.seq + "." + file.position + " · " + file.name : file.name;
      const title = [label, Number.isInteger(file.size) ? file.size.toLocaleString() + " B" : "",
        duplicateName ? "SHA-256 " + file.sha256.slice(0, 12) : ""].filter(Boolean).join(" · ");
      return <button key={file.path} type="button" aria-pressed={checked} title={title} disabled={disabled}
        onClick={() => onChange(file.path, !checked)}>
        {checked ? <Check size={13}/> : <Plus size={13}/>}<span>{label}</span>
      </button>;
    })}
    {count > 1 && <button type="button" className="clear-files" disabled={disabled} onClick={() => onChange(null, false)}>
      <X size={13}/>{t("全部取消", "Clear all")}
    </button>}
  </section>;
}
