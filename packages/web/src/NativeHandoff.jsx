import React, { useId, useState } from "react";
import { ExternalLink } from "lucide-react";
import { errText, isMac, rpc, useResource, useT } from "./shared";

export default function NativeHandoff({ host, task, segment, external, reload }) {
  const t = useT(), menuId = useId();
  const [expanded, setExpanded] = useState(false), [working, setWorking] = useState(false);
  const [error, setError] = useState(""), [command, setCommand] = useState(""), [recover, setRecover] = useState(false);
  const { providerId } = segment;
  const personalOpenCode = providerId === "opencode" && segment.openCodeHistory === "personal";
  const localMac = host === "local" && isMac;
  const result = useResource(host, "task.nativeLocation", {taskId: task.id, expectedSegmentId: segment.id}, 0,
    expanded && !segment.previousSessionRetired);
  const located = result.value;
  const restricted = located?.kind === "protected" || segment.parallelIsolation || !!segment.protectedPaths?.length ||
    task.parallelGroupId || (providerId === "opencode" && !personalOpenCode);
  const available = ["completed", "interrupted", "failed"].includes(segment.status) && !segment.previousSessionRetired;

  async function act(destination = "default", force = false) {
    if (working) return;
    setWorking(true); setError(""); setRecover(false);
    try {
      if (external) {
        await rpc(host, "task.nativeReturn", {taskId: task.id, expectedSegmentId: segment.id, confirmedStopped: force});
        setCommand("");
      } else {
        const result = await window.glint.openNativeSession(host, task.id, segment.id, destination);
        if (!result.opened) setCommand(result.command);
      }
    } catch (cause) {
      setError(errText(cause));
      if (external && !errText(cause).includes("ERR_NATIVE_SESSION_BUSY")) setRecover(true);
    } finally { reload(); setWorking(false); }
  }

  let location;
  if (!restricted && (result.loading || !located)) {
    location = result.error || t("正在核对会话位置…", "Checking the chat location…");
  } else if (located?.kind === "codex") {
    if (located.section) location = t("Codex 分区 · ", "Codex section · ") + located.section;
    else if (located.grouping === "pending") location = t("等待 Codex 归组", "Codex grouping pending");
    else if (located.grouping === "failed") location = t("Codex 分区未完成", "Codex grouping incomplete");
    else location = t("当前没有 Codex 侧栏分区", "No current Codex sidebar section");
  } else if (providerId === "antigravity") {
    location = t("Antigravity 将这条会话保存在执行机的 CLI 历史中。", "Antigravity keeps this chat in the execution host’s CLI history.");
  } else if (personalOpenCode && !restricted) {
    location = localMac
      ? t("在 OpenCode 中打开下方目录，再从项目中选择这条会话。", "Open this folder in OpenCode, then select this chat in the project.")
      : t("这条会话保存在执行机的 OpenCode 历史中。", "This chat is in the execution host’s OpenCode history.");
  }

  if (!external && segment.previousSessionRetired) return null;
  const terminalAction = t("在官方终端继续", "Continue in official CLI");
  return <>
    <button type="button" popoverTarget={menuId} aria-expanded={expanded}>
      <ExternalLink size={14}/>{t("官方会话", "Official chat")}
    </button>
    <div id={menuId} popover="auto" className="native-location" onToggle={e => setExpanded(e.currentTarget.matches(":popover-open"))}>
      {location && <p role="status">{location}</p>}
      {personalOpenCode && !restricted && <>
        <p><code>{task.cwd}</code></p>
        {located?.title && <p>{located.title}</p>}
        <p><code>{segment.vendorSessionId}</code></p>
      </>}
      {host !== "local" && <small>{t("执行机 · ", "Execution host · ")}{host}</small>}
      {restricted ? <p>{t("这条会话受 Glint 保护，可在当前任务中继续。", "Continue this protected chat in the current Glint task.")}</p>
        : !external && !available ? <small>{t("回合结束后可以交给官方客户端。", "Available after the current turn ends.")}</small>
        : !external && located && !result.error && !result.loading && <>
            <small>{t("前往后使用官方客户端的权限。返回时点「接回 Glint」。", "The official client’s permissions apply there. Choose Return to Glint when finished.")}</small>
            {personalOpenCode && localMac && <button disabled={working} onClick={() => act("opencode-project")}>
              {t("在 OpenCode 中定位", "Locate in OpenCode")}
            </button>}
            <button disabled={working} onClick={() => act()}>
              {providerId === "codex" && localMac ? t("在 Codex 中继续", "Continue in Codex") : terminalAction}
            </button>
          </>}
      {command && <label>{t("在执行机的终端运行", "Run in a terminal on the execution host")}<code>{command}</code></label>}
      {!external && error && <span role="alert">{error}</span>}
    </div>
    {external && <button disabled={working} onClick={() => act()}>{t("接回 Glint", "Return to Glint")}</button>}
    {external && error && <span role="alert">{error}</span>}
    {recover && <button disabled={working} onClick={() => act("default", true)}>{t("我已停止外部回合，结束同步", "I have stopped the external turn. End synchronization")}</button>}
  </>;
}
