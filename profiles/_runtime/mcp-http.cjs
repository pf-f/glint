// Streamable HTTP MCP for native clients that only launch stdio servers.
// Incoming lines and outgoing events follow the MCP JSON-RPC lifecycle.
const { createInterface } = require("node:readline");
const { Readable } = require("node:stream");
const endpoint = new URL(process.argv[2]);
if (
  !["http:", "https:"].includes(endpoint.protocol) ||
  endpoint.username ||
  endpoint.password ||
  endpoint.search ||
  endpoint.hash
)
  throw Error("Invalid MCP endpoint");
let session,
  protocol,
  finished = false;
const aborter = new AbortController(),
  limit = 4 * 1024 * 1024;
function headers(listen = false) {
  return {
    Accept: listen
      ? "text/event-stream"
      : "application/json, text/event-stream",
    "Content-Type": "application/json",
    ...(session ? { "Mcp-Session-Id": session } : {}),
    ...(protocol ? { "MCP-Protocol-Version": protocol } : {}),
  };
}
function send(message) {
  if (message?.jsonrpc !== "2.0") throw Error("Invalid JSON-RPC response");
  process.stdout.write(JSON.stringify(message) + "\n");
}
async function limitedJSON(body) {
  const chunks = [];
  let size = 0;
  for await (const c of body) {
    size += c.length;
    if (size > limit) throw Error("Large MCP response");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function events(response, deliver) {
  let data = [],
    size = 0,
    lastId = "",
    retry = 0;
  for await (const line of createInterface({
    input: Readable.fromWeb(response.body),
    crlfDelay: Infinity,
  })) {
    if (!line) {
      if (data.length) {
        const value = data.join("\n");
        if (value) deliver(JSON.parse(value));
      }
      data = [];
      size = 0;
      continue;
    }
    const i = line.indexOf(":"),
      k = i < 0 ? line : line.slice(0, i),
      v = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
    if (k === "id") lastId = v;
    if (k === "retry" && /^\d+$/.test(v)) retry = Math.min(Number(v), 60000);
    if (k === "data") {
      if ((size += Buffer.byteLength(v)) > limit)
        throw Error("Large MCP event");
      data.push(v);
    }
  }
  return { lastId, retry };
}
async function request(m) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(m),
    signal: aborter.signal,
    redirect: "error",
  });
  if (!response.ok) throw Error("MCP HTTP request failed");
  if (m.method === "initialize")
    session = response.headers.get("mcp-session-id") ?? undefined;
  if (response.status === 202 || response.status === 204) return;
  let replied = false;
  function deliver(msg) {
    if (m.id !== undefined && msg.id === m.id && !msg.method) {
      replied = true;
      if (m.method === "initialize") protocol = msg.result?.protocolVersion;
    }
    send(msg);
  }
  const media = (response.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (media === "application/json") {
    deliver(await limitedJSON(response.body));
    return;
  }
  if (media !== "text/event-stream" || !response.body)
    throw Error("Unsupported MCP reply");
  let stream = response;
  while (!finished) {
    const { lastId, retry } = await events(stream, deliver);
    if (replied || m.id === undefined || !m.method) return;
    if (!lastId) throw Error("Incomplete MCP reply");
    if (retry) await new Promise((r) => setTimeout(r, retry));
    stream = await fetch(endpoint, {
      headers: { ...headers(true), "Last-Event-ID": lastId },
      signal: aborter.signal,
      redirect: "error",
    });
    if (
      !stream.ok ||
      !stream.body ||
      !stream.headers.get("content-type")?.includes("text/event-stream")
    )
      throw Error("MCP stream expired");
  }
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (finished) return;
  let m;
  try {
    if (Buffer.byteLength(line) > limit) throw Error();
    m = JSON.parse(line);
    if (m?.jsonrpc !== "2.0") throw Error();
  } catch {
    process.exitCode = 1;
    lines.close();
    return;
  }
  void request(m).catch(() => {
    if (!finished && m.id !== undefined && m.method)
      send({
        jsonrpc: "2.0",
        id: m.id,
        error: {
          code: -32000,
          message: "MCP HTTP exchange failed. Refresh the tool connection.",
        },
      });
  });
});
async function close() {
  if (finished) return;
  finished = true;
  aborter.abort();
  if (session)
    await fetch(endpoint, {
      method: "DELETE",
      headers: headers(),
      redirect: "error",
      signal: AbortSignal.timeout(1000),
    }).catch(() => {});
}
lines.on("close", () => void close());
process.on("SIGTERM", () => void close().finally(() => process.exit(0)));
