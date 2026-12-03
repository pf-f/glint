// A disposable Streamable HTTP MCP receiver. The original native model has to
// echo a nonce minted inside tools/call, so an invented reply cannot pass.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
const [providerId, modelId] = process.argv.slice(2);
if (!["codex", "antigravity", "opencode"].includes(providerId) || !modelId)
  throw Error("Specify an eligible native model.");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-http-mcp-"))),
  cwd = join(root, "work");
await mkdir(cwd);
const app = createAdapters({ dataDir: join(root, "host") }),
  values: string[] = [];
let listed = 0;
const server = createServer(async (req, res) => {
  if (req.url !== "/mcp" || req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const m = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (m.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: any;
    if (m.method === "initialize")
      result = {
        protocolVersion: m.params.protocolVersion,
        serverInfo: { name: "glint-http-fixture", version: "1" },
        capabilities: { tools: {} },
      };
    else if (m.method === "ping") result = {};
    else if (m.method === "tools/list") {
      listed++;
      result = {
        tools: [
          {
            name: "glint_nonce",
            description: "Returns a synthetic nonce once.",
            inputSchema: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
        ],
      };
    } else if (m.method === "tools/call" && m.params.name === "glint_nonce") {
      const n = "GLINT_" + randomBytes(12).toString("hex");
      values.push(n);
      result = { content: [{ type: "text", text: n }] };
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          ...(result
            ? { result }
            : { error: { code: -32601, message: "Unsupported" } }),
        }),
      );
  } catch {
    res.writeHead(400).end();
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const addr = server.address() as { port: number };
const profileId = "http-test";
let h: Awaited<ReturnType<typeof app.open>> | undefined;
const timer = setTimeout(() => void h?.interrupt().catch(() => {}), 70000),
  force = setTimeout(() => void h?.close().catch(() => {}), 80000);
try {
  await app.call("profile.saveCustom", {
    manifest: {
      id: profileId,
      name: "HTTP test",
      mcpServers: [
        {
          name: "glint-http",
          transport: "http",
          url: "http://127.0.0.1:" + addr.port + "/mcp",
        },
      ],
    },
    instructionsMarkdown: "Echo the value of the configured tool.",
  });
  h = await app.open(
    { providerId, modelId, cwd, profileId, permissionMode: "workspace_auto" },
    {
      onApproval: async (q) =>
        /glint[_-](nonce|http)/.test(JSON.stringify(q.detail).toLowerCase()) &&
        !q.detail?.command
          ? "allow_once"
          : "deny",
    },
  );
  const result = await h.send(
      "Use the configured glint_nonce MCP tool once. Reply exactly with its result. Do not use shell or file tools.",
    ),
    match = values.some((n) => result.text?.includes(n));
  console.log(
    JSON.stringify({
      providerId,
      modelId,
      status: result.status,
      listed,
      calls: values.length,
      nonceMatched: match,
    }),
  );
  if (result.status !== "completed" || !match) process.exitCode = 1;
} catch (e: any) {
  console.log(
    JSON.stringify({
      providerId,
      modelId,
      code: e.code,
      status: "unavailable",
      listed,
      calls: values.length,
    }),
  );
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  clearTimeout(force);
  await h?.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(root, { recursive: true, force: true });
}
