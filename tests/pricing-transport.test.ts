import assert from "node:assert/strict";
import dns from "node:dns";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { officialFreeModels, pricingUrl } from "../packages/daemon/src/providers/free.ts";
import { windowsPricingReader } from "../packages/daemon/src/providers/pricing-transport.ts";

const blocked = { code: "ERR_FREE_MODEL_UNCONFIRMED", delivery: "not_sent" };
const row = { id: "qa-free", cost: { text: { input: { price: 0 }, output: { price: 0 } } } };
const good = () => Response.json({ data: [row] });

test("Windows price GET verifies the route on each attempt and never reuses settled authorization", async () => {
  let routes = 0, direct = 0;
  const read = windowsPricingReader(async (input, options) => {
    assert.equal(input, pricingUrl);
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.redirect, "error");
    if (++direct === 1) throw Object.assign(new Error(), { code: "ECONNREFUSED" });
    return good();
  }, async () => {
    if (++routes > 2) throw new Error("Proxy settings unclear");
    return undefined;
  });
  const shared = officialFreeModels(read);
  assert.equal(officialFreeModels(read), shared);
  assert.deepEqual([...(await shared)], ["opencode/qa-free"]);
  await assert.rejects(officialFreeModels(read), blocked);
  assert.equal(routes, 3);
  assert.equal(direct, 2);
});

test("Windows pricing keeps anonymous CONNECT despite NO_PROXY and never falls back after 407", async t => {
  const server = createServer();
  const requests: unknown[] = [];
  server.on("connect", (req, socket, head) => {
    requests.push([req.method, req.url, req.headers, head.length]);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const proxy = "http://127.0.0.1:" + address.port;
  // Use a test-only object so the native process environment remains untouched.
  t.mock.property(process, "env", { ...process.env, NO_PROXY: "*", no_proxy: "opencode.ai" });
  // The proxy is a numeric loopback address. Block DNS even on regression.
  const lookup = t.mock.method(dns, "lookup", () => { throw new Error("Unexpected direct DNS lookup"); });
  let direct = 0;
  for (const endpoint of [proxy, proxy.replace("//", "//user:example@"), "http://proxy.invalid:8080"]) {
    await assert.rejects(officialFreeModels(windowsPricingReader(async () => {
      direct++;
      return good();
    }, async () => endpoint)), blocked);
  }
  assert.equal(direct, 0);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(process.env.NO_PROXY, "*");
  assert.equal(process.env.no_proxy, "opencode.ai");
  assert.deepEqual(requests, [["CONNECT", "opencode.ai:443", { host: "opencode.ai:443" }, 0]]);
});

test("a cancelled Windows proxy lookup cannot start a late GET", async () => {
  const controller = new AbortController();
  let resume!: () => void, direct = 0;
  const pending = new Promise<void>(release => { resume = release; });
  const read = windowsPricingReader(async () => { direct++; return good(); }, async () => {
    await pending;
    return undefined;
  });
  const waiting = read(pricingUrl, { signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(direct, 0);
});

test("redirected catalogues, unexpected cost arrays and TLS failures cannot prove a free price", async () => {
  for (const extra of [{ redirected: true }, { url: "https://other.invalid/" }]) {
    await assert.rejects(officialFreeModels(async () =>
      Object.defineProperties(good(), Object.getOwnPropertyDescriptors(extra))), blocked);
  }
  const prices = await officialFreeModels(async () =>
    Response.json({ data: [{ ...row, cost: { ...row.cost, unknown: [0] } }] }));
  assert.equal(prices.size, 0);
  let reads = 0;
  await assert.rejects(officialFreeModels(async () => {
    if (++reads === 1) throw Object.assign(new Error(), { code: "CERT_HAS_EXPIRED" });
    return good();
  }), blocked);
  assert.equal(reads, 1);
});

test("disabled host certificate verification blocks the price read before network access", async () => {
  const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  let reads = 0;
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    await assert.rejects(officialFreeModels(async () => { reads++; return good(); }), blocked);
    assert.equal(reads, 0);
  } finally {
    if (original === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = original;
  }
});
