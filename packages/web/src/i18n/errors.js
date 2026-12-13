const messages = {
  ERR_RESEARCH_TABLE: ["请使用 UTF-8 编码的 CSV 或 TSV，确保表头不重复且每行的列数相同。", "Use a UTF-8 CSV or TSV with distinct headers and the same number of columns on every row."],
  ERR_RESEARCH_SIZE: ["每张原表最多 1 MiB、2 万行、64 列和 200 组。", "Each source table supports up to 1 MiB, 20,000 rows, 64 columns and 200 groups."],
  ERR_RESEARCH_GROUP: ["分组名不能为空。结果首列的组名应当唯一。", "Group names must be present and unique in the first column of the result."],
  ERR_RESEARCH_VALUE: ["数值列应只含数字或空白。请检查单位、缺失标记和数值范围。", "Select a column with numbers and blanks only. Check units, missing value codes and numeric range."],
  ERR_RESEARCH_SOURCE: ["无法引用这份分析结果，请在当前会话中重新选择。", "Select a complete result from this chat to continue."],
  ERR_TURN_OPTION_UNAVAILABLE: ["当前模型不再支持所选速度或计划模式，请重新选择。消息尚未发送。", "The chosen speed or plan mode is unavailable for this model. Select again. No message was sent."],
  ERR_TURN_OPTION_STEER: ["速度和计划模式只适用于新回合。请排队或等当前回复结束。", "Speed and plan mode only apply to a new turn. Queue the message or wait for the reply."],
  ERR_ATTACHMENTS: [
    "每次最多添加 32 个附件，单件最多 50 MiB，总计最多 100 MiB。",
    "Attach up to 32 files, with a limit of 50 MiB per file and 100 MiB total.",
  ],
  ERR_ATTACHMENT_UNSUPPORTED: [
    "无法读取此附件。请重新选择文件，或在消息中引用工作区路径。",
    "This attachment cannot be read. Select it again or reference its workspace path in the message.",
  ],
  ERR_ATTACHMENT_CHANGED: ["附件已发生变化。请重新添加并核对内容。", "This file changed. Attach it again and verify its contents."],
  ERR_ATTACHMENT_ISOLATED: ["当前隔离环境无法读取执行机附件。请改用短文本或常用图片。", "This isolated session cannot access host files. Use a short text file or a supported image."],
  ERR_ATTACHMENT_UPLOAD: ["附件上传未完成。请重新选择文件。", "The upload is incomplete. Select the file again."],
  ERR_ATTACHMENT_UPLOAD_MISSING: ["附件已过期，或当前主机找不到该文件。请重新添加。", "This attachment expired or is missing on this host. Add it again."],
  ERR_RELAY_FILE_STALE: ["历史附件不可用，请取消勾选或重新添加。", "Deselect the unavailable file or attach it again."],
  ERR_INVALID_CWD: ["请选择可用的工作目录。", "Choose an available working folder."],
  ERR_TERMINAL_CLOSED: ["终端已关闭，可以重新打开。", "This terminal closed. You can reopen it."],
  ERR_TERMINAL_WORKSPACE_CHANGED: ["终端所属的工作目录已变化。请重新打开终端。", "The working folder changed. Reopen the terminal."],
  ERR_HOST_DISCONNECTED: ["主机已断开。连接后重试。", "The host disconnected. Reconnect and try again."],
  ERR_PROVIDER_PROXY: ["未能核实助理使用的本机代理。请检查系统代理和监听端口后重试。", "The local proxy could not be verified. Check the system proxy and its listening port, then try again."],
  ERR_PROVIDER_AUTH_REQUIRED: ["请在设置的「助理与模型」中登录，然后重新检查。", "Sign in under Settings → Agents & models, then check again."],
  ERR_PROVIDER_NETWORK: ["无法连接助理服务，请检查网络后重试。", "Check your connection and try the agent again."],
  ERR_PROVIDER_RATE_LIMIT: ["助理额度或服务容量不足，请稍后重试或切换助理。", "This agent has reached a usage or capacity limit. Try later or switch agents."],
  ERR_MODEL_UNAVAILABLE: ["当前主机没有提供可用的所选模型，请刷新列表后重新选择。", "Refresh the model list and select a model available on this host."],
  ERR_WINDOWS_CODEX_ACCESS: ["Windows 拒绝了受保护的 Codex 启动请求（错误 5）。请检查本机 Codex 的访问权限。", "Windows denied access during protected Codex startup (error 5). Check local Codex permissions."],
  ERR_WINDOWS_ACP_AUTH: ["受保护的会话无法使用当前登录。请检查本机助理的登录状态和隔离环境的访问权限。", "The protected session could not use the current sign-in. Check your local agent login and access in the isolated environment."],
  ERR_WINDOWS_OPENCODE_LOCAL: ["受保护的 OpenCode 无法连接本机服务。请检查代理设置和本机服务的访问权限。", "Protected OpenCode could not reach its local service. Check proxy settings and local service access."],
  ERR_FREE_MODEL_UNCONFIRMED: ["无法核实 OpenCode 模型当前免费。请选择已核实的模型。", "OpenCode pricing could not be verified. Choose a verified free model."],
};

export function localizedError(code, t) {
  const pair = messages[code];
  return Array.isArray(pair) ? t(...pair) : undefined;
}

export function translatedError(message, t) {
  if (typeof message !== "string") return message;
  const code = message.match(/\bERR_[A-Z0-9_]+\b/)?.[0];
  return localizedError(code, t) ?? message;
}
