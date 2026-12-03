import React, { useState } from "react";
import { rpc, useT } from "./shared";

// Keep a diagnostic tied to the exact UI selection even when the result arrives
// after the user has changed hosts, models, permissions, or working directories.
export function useTaskSessionCheck(host, cwd, providerId, modelId, permissionMode, member = false) {
  const [sample, setSample] = useState(null);
  const key = JSON.stringify([host, cwd, providerId, modelId, permissionMode, member]);
  async function check() {
    setSample(null);
    const result = await rpc(host, "provider.listModels", {
      providerId, cwd: cwd || undefined, modelId: modelId || undefined, permissionMode,
      forceRefresh: true, checkTaskSession: !!cwd && !member,
    });
    setSample({ key, receipt: result.taskSession ?? null });
  }
  return { check, sample: sample?.key === key ? sample : null };
}

export function TaskSessionNote({ sample }) {
  const t = useT();
  if (!sample) return null;
  const receipt = sample.receipt;
  if (!receipt) return <small role="status">{t("已刷新执行机模型目录，当前任务的会话尚待验证。", "Host catalog refreshed. This task’s session still needs verification.")}</small>;
  if (receipt.state !== "ready") return <small role="status">{receipt.reason || t("会话尚待验证，可重新检测或选择另一位助理。", "Session unverified. Check again or select another agent.")}</small>;
  return <small role="status">{t("助理已在同卷样例中按所选权限建立空会话。", "The provider opened an empty session in a same-volume sample with the selected permissions.")} {receipt.locked ? t("样例含目录锁。", "The sample used a directory lock.") : ""} {t("真实任务回执将在发送后显示。", "The task receipt will appear after sending.")}</small>;
}
