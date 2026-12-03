import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { stdioRpc } from "../packages/daemon/src/providers/rpc.ts";

test("an initialization disconnect preserves a fatal Windows access denial, never warning text or paths", async () => {
  for (const denied of [true, false]) {
    const stderr = "WARNING: private-dir (os error 5)\r\n" +
      (denied ? "Error: 拒绝访问。 (os error 5)" : "Error: other failure");
    const script = `process.stdin.once('data', () => { console.error(${JSON.stringify(stderr)}); process.exit(1) })`;
    const rpc = stdioRpc(process.execPath, ["-e", script], process.cwd(),
      process.env, async () => {}, () => {});
    try {
      await assert.rejects(rpc.call("initialize", {}), (error: any) => {
        assert.equal(error.code, "ERR_PROVIDER_DISCONNECTED");
        assert.equal(error.windowsAccessDenied === true, denied && process.platform === "win32");
        assert.ok(!(error.message + JSON.stringify(error)).includes("private-dir"));
        return true;
      });
    } finally {
      await rpc.close();
    }
  }
});

test("ACP preserves the local service error marker without exposing vendor error data", async () => {
  const script = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        error: { code: -32603, message: 'Internal service error', data: {
          errorName: request.params.errorName, secret: 'fixture-local-path'
        } }
      }) + '\\n');
    });
  `;
  const rpc = stdioRpc(process.execPath, ["-e", script], process.cwd(),
    process.env, async () => {}, () => {});
  try {
    for (const errorName of ["ServerUnavailable", "OtherFailure"]) {
      await assert.rejects(rpc.call("session/new", { errorName }), (error: any) => {
        assert.equal(error.rpcCode, -32603);
        assert.equal(error.rpcServerUnavailable, errorName === "ServerUnavailable");
        assert.equal(error.data, undefined);
        assert.ok(!error.message.includes("fixture-local-path"));
        return true;
      });
    }
  } finally {
    await rpc.close();
  }
});

test("stdio to HTTP fallback preserves session and protocol headers and resumes a streamed result without a second POST", async () => {
  const replies: string[] = [],
    requests: string[] = [];
  let calls = 0,
    receivedSession = false,
    resumed = false;
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET") {
      resumed =
        req.headers["last-event-id"] === "part-a" &&
        req.headers["mcp-session-id"] === "fixture-session";
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(
          "id: part-b\ndata: " +
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: { content: [{ type: "text", text: "result" }] },
            }) +
            "\n\n",
        );
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(msg.method);
    if (msg.method === "initialize") {
      res
        .writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "fixture-session",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25" },
          }),
        );
      return;
    }
    receivedSession =
      req.headers["mcp-session-id"] === "fixture-session" &&
      req.headers["mcp-protocol-version"] === "2025-11-25";
    calls++;
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(
        "id: part-a\nretry: 1\ndata: " +
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { value: 1 },
          }) +
          "\n\n",
      );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const host = server.address() as { port: number },
    url = "http://127.0.0.1:" + host.port + "/mcp";
  const rpc = stdioRpc(
    process.execPath,
    [
      fileURLToPath(
        new URL("../profiles/_runtime/mcp-http.cjs", import.meta.url),
      ),
      url,
    ],
    process.cwd(),
    { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    async (method) => {
      replies.push(method);
    },
    () => {},
  );
  try {
    const init = await rpc.call("initialize", {});
    assert.equal(init.protocolVersion, "2025-11-25");
    const out = await rpc.call("tools/call", { name: "fixture" });
    assert.equal(out.content[0].text, "result");
    assert.deepEqual(requests, ["initialize", "tools/call"]);
    assert.equal(calls, 1);
    assert(receivedSession && resumed);
    assert.deepEqual(replies, ["notifications/progress"]);
  } finally {
    await rpc.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
