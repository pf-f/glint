const hints: Record<string, string> = {
  ERR_PROVIDER_NOT_INSTALLED: "安装助理或到设置中指定其可执行文件。",
  ERR_PROVIDER_AUTH_REQUIRED: "在当前主机完成助理登录后刷新诊断。",
  ERR_PROVIDER_QUOTA_EXCEEDED: "等待限额恢复，或交接给另一位可用助理。",
  ERR_PROTECTED_PATH_VIOLATION:
    "选择保护目录外的文件，或在任务空闲时修改保护设置。",
  ERR_ARCHIVE_BUSY: "先停止当前执行、处理待审批项或核实上次派发，再归档。",
  ERR_ARCHIVED: "先还原任务和所属项目，再发起写入操作。",
  ERR_BRANCH_UNAVAILABLE: "在切换助理时选择新会话，或选择另一条可恢复分支。",
  ERR_BRANCH_IDENTITY_CHANGED: "在交接预览中核对助理会话或改选新会话。",
  ERR_HANDOFF_SOURCE_BUSY: "等待本轮结束，或停止当前回合后再确认。",
  ERR_ENV_NOT_FOUND: "在当前主机重新选择可用环境。",
  ERR_SSH_TUNNEL_LOST: "等待 SSH 自动重连后刷新任务。",
  ERR_APPROVAL_ALREADY_RESOLVED: "刷新任务以查看已经保存的审批决定。",
};
export function rpcError(error: unknown) {
  const e = error as { code?: unknown; message?: string },
    message = String(e?.message || "请求失败。");
  const causeCode =
    (typeof e?.code === "string" && e.code.startsWith("ERR_")
      ? e.code
      : message.match(/\bERR_[A-Z0-9_]+\b/)?.[0]) || "ERR_RPC";
  const errorCode =
    (
      {
        ERR_PROVIDER_RATE_LIMIT: "ERR_PROVIDER_QUOTA_EXCEEDED",
        ERR_ENV_UNAVAILABLE: "ERR_ENV_NOT_FOUND",
      } as Record<string, string>
    )[causeCode] || causeCode;
  const code =
    errorCode === "ERR_PARSE"
      ? -32700
      : errorCode === "ERR_BAD_REQUEST"
        ? -32600
        : ["ERR_METHOD_NOT_FOUND", "ERR_UNKNOWN_METHOD"].includes(errorCode)
          ? -32601
          : errorCode === "ERR_INVALID"
            ? -32602
            : -32001;
  return {
    code,
    message,
    data: {
      errorCode,
      ...(errorCode !== causeCode ? { causeCode } : {}),
      ...(hints[errorCode] ? { hint: hints[errorCode] } : {}),
    },
  };
}
