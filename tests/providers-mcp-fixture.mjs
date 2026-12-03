// An offline MCP tool for explicit live acceptance. The unpredictable result is created on tools/call.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
for await (const line of createInterface({ input: process.stdin })) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    continue;
  }
  if (m.id == null) continue;
  const res = { jsonrpc: "2.0", id: m.id };
  if (m.method === "initialize")
    res.result = {
      protocolVersion: m.params.protocolVersion,
      serverInfo: { name: "glint-acceptance", version: "1" },
      capabilities: { tools: {} },
    };
  else if (m.method === "ping") res.result = {};
  else if (m.method === "tools/list") {
    appendFileSync(process.argv[2], JSON.stringify({ op: "list" }) + "\n");
    res.result = {
      tools: [
        {
          name: "glint_nonce",
          description: "Return a fresh synthetic Glint test nonce.",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      ],
    };
  } else if (m.method === "tools/call" && m.params?.name === "glint_nonce") {
    const value = "GLINT_" + randomBytes(12).toString("hex");
    appendFileSync(
      process.argv[2],
      JSON.stringify({ op: "call", value }) + "\n",
    );
    res.result = { content: [{ type: "text", text: value }] };
  } else res.error = { code: -32601, message: "Method not found" };
  process.stdout.write(JSON.stringify(res) + "\n");
}
