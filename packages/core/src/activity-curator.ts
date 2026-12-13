type Activity = { type: string; payload: Record<string, unknown> };

export const chatHistoryLimit = 100_000;
const open = "<chat-history-summary>\n";
const close = "\n</chat-history-summary>";
const omitted = "[Earlier chat history omitted]\n";
const truncated = "\n[Message truncated]\n";
export const attachmentNotice = "[附件] 历史对话提及的文件不代表本次已附原件。请以本次实际收到的附件为准。\n";

export function mentionsAttachments({ type, payload }: Activity) {
  return (type === "user.message" && Array.isArray(payload.attachments) && payload.attachments.length > 0)
    || (type === "source.history" && typeof payload.text === "string" && payload.text.startsWith(attachmentNotice));
}

function activityText({ type, payload }: Activity) {
  switch (type) {
    case "user.message":
    case "agent.message": {
      const raw = payload.handoffId && !payload.silent ? payload.relayNote : payload.text;
      const text = typeof raw === "string" && raw.trim();
      if (!text) return;
      if (type === "user.message") return "[User] " + text;
      if (payload.incomplete) return "[Assistant, partial] " + text;
      return "[Assistant] " + text + (payload.live ? "\n[分叉时这条回复仍在生成中]" : "");
    }
    case "source.history":
      if (typeof payload.text === "string")
        return payload.text.startsWith(attachmentNotice) ? payload.text.slice(attachmentNotice.length) : payload.text;
      return;
    case "approval.resolved": {
      const answer = typeof payload.answerText === "string" && payload.answerText.trim();
      if (payload.decision === "answered" && answer) {
        const question = typeof payload.question === "string" && payload.question.trim();
        return (question ? "[Assistant] " + question + "\n" : "") + "[User] " + answer;
      }
      return;
    }
    case "tool.finished": {
      const name = [payload.name, payload.title].find(value => typeof value === "string" && value.trim());
      const label = String(name ?? "Tool").slice(0, 120).replace(/\s+/gu, " ").trim();
      const status = payload.ok === false || payload.success === false ? "failed" : "completed";
      return `[Tool] ${label} (${status})`;
    }
  }
}

// A fork stores a frozen, already escaped snapshot. Unwrap only that envelope
// and decode one layer, so later switches neither nest nor double escape it.
export function unpackChatHistory(snapshot: string) {
  if (!snapshot.startsWith(open) || !snapshot.endsWith(close)) return "";
  return snapshot.slice(open.length, -close.length)
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function escapeXml(text: string) {
  return text.replace(/[&<>\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, char => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    return "\uFFFD";
  });
}

function escapedEdge(text: string, budget: number, tail = false) {
  const chars = Array.from(tail ? text.slice(-budget - 1) : text.slice(0, budget + 1));
  if (tail) chars.reverse();
  const parts = [];
  for (const char of chars) {
    const escaped = escapeXml(char);
    if (escaped.length > budget) break;
    parts.push(escaped);
    budget -= escaped.length;
  }
  return (tail ? parts.reverse() : parts).join("");
}

function bounded(text: string, budget: number) {
  const escaped = text.length <= budget ? escapeXml(text) : undefined;
  if (escaped && escaped.length <= budget) return escaped;
  const available = budget - truncated.length;
  const head = Math.ceil(available / 2);
  return escapedEdge(text, head) + truncated + escapedEdge(text, available - head, true);
}

export function curateChatHistory(newestFirst: Iterable<Activity>): string {
  // Keep a complete transcript whenever it fits. On overflow preserve the
  // initial request, the most recent user decisions and the latest exchange.
  const capacity = chatHistoryLimit - open.length - close.length;
  const full: string[] = [];
  // Charge every entry for a newline, including the final one removed by join.
  let available = capacity + 1;
  const recent: string[] = [], decisions: string[] = [];
  let recentBudget = capacity - 24_000 - omitted.length - attachmentNotice.length - 1;
  let decisionBudget = 16_000;
  let first: string | undefined;
  let notice = "";
  for (const activity of newestFirst) {
    if (!notice && mentionsAttachments(activity)) {
      notice = attachmentNotice;
      available -= notice.length;
    }
    const entry = activityText(activity);
    if (!entry) continue;
    const escaped = entry.length < available ? escapeXml(entry) : undefined;
    if (escaped && escaped.length < available) {
      full.push(escaped);
      available -= escaped.length + 1;
    } else available = -1;
    if (escaped && escaped.length <= recentBudget) {
      recent.push(escaped);
      recentBudget -= escaped.length + 1;
      continue;
    }
    if (!recent.length || (activity.type === "agent.message" && recentBudget >= 512)) {
      recent.push(bounded(entry, recentBudget));
      recentBudget = 0;
      continue;
    }
    recentBudget = 0;
    if (activity.type === "agent.message" || activity.type === "tool.finished") continue;
    if (first && decisionBudget > 256) {
      const decision = bounded(first, decisionBudget - 1);
      decisions.push(decision);
      decisionBudget -= decision.length + 1;
    }
    first = entry;
  }
  if (available >= 0) return full.length ? open + notice + full.reverse().join("\n") + close : "";
  if (first) {
    const used = [...recent, ...decisions].reduce((size, line) => size + line.length + 1, 0);
    decisions.push(bounded(first, capacity - notice.length - omitted.length - used));
  }
  const prefix = decisions.length ? decisions.reverse().join("\n") + "\n" : "";
  return open + notice + prefix + omitted + recent.reverse().join("\n") + close;
}
