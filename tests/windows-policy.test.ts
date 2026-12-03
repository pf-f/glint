import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ByteBuffer } from "flatbuffers";
import { readFileSync } from "node:fs";
import { windowsJob } from "../packages/daemon/src/providers/windows.ts";
import {
  windowsPolicy,
  windowsSandboxCommand,
} from "../packages/daemon/src/providers/windows-psec.ts";

test("Windows policy encodes separate writable and read-only grants in Microsoft's PSEC v1 schema", () => {
  const workspace = String.raw`E:\数据\第一项`;
  const protectedPath = workspace + "\\raw";
  for (const connected of [true, false]) {
    const reader = new ByteBuffer(
      windowsPolicy([workspace], [protectedPath], connected),
    );
    assert.equal(reader.getBufferIdentifier(), "PSEC");
    const root = reader.readInt32(0);
    function slot(table: number, vtable: number) {
      return table + reader.__offset(table, vtable);
    }
    const version = slot(root, 4);
    assert.equal(reader.readUint16(version), 1);
    assert.equal(reader.readUint16(version + 2), 0);
    for (const [index, expected] of [
      [12, workspace],
      [14, protectedPath],
    ] as const) {
      const vector = slot(root, index);
      assert.equal(reader.__vector_len(vector), 1);
      assert.equal(reader.__string(reader.__vector(vector)), expected);
    }
    const network = reader.__indirect(slot(root, 18));
    const egress = reader.__indirect(slot(network, 6));
    const action = reader.__offset(egress, 4);
    assert.equal(
      action ? reader.readInt8(egress + action) : 0,
      Number(connected),
    );
  }
});

test("Windows policy transport preserves long Unicode paths and vendor arguments without expanding either launcher command", () => {
  const root = String.raw`E:\研发\一项 独立任务`,
    executable = root + "\\vendor.exe";
  const marker = "fixture-secret-path";
  const locked = Array.from(
    { length: 48 },
    (_, i) => root + "\\" + marker + "-" + i + "-" + "较长目录".repeat(12),
  );
  const argument = 'quoted "自定义参数" ' + "abc".repeat(2400);
  const small = windowsSandboxCommand(
    root,
    executable,
    ["-v"],
    [root],
    [locked[0]!],
    false,
  );
  const large = windowsSandboxCommand(
    root,
    executable,
    [argument],
    [root],
    locked,
    true,
  );
  assert.deepEqual(small.args, large.args);
  assert.ok(large.args.join(" ").length < 4096);
  assert.ok(!large.args.join(" ").includes(marker));
  const chunks = Number(large.env.GLINT_PRIVATE_PSEC_COUNT);
  assert.ok(chunks > 1);
  const data = JSON.parse(
    Buffer.from(
      Array.from({ length: chunks }, (_, i) => {
        const value = large.env["GLINT_PRIVATE_PSEC_" + i]!;
        assert.ok(value.length <= 12000);
        return value;
      }).join(""),
      "base64",
    ).toString("utf8"),
  );
  assert.equal(data.cwd, root);
  assert.equal(data.binary, executable);
  assert.ok(data.command.endsWith("abc".repeat(2400) + '"'));
  assert.deepEqual(
    Buffer.from(data.spec, "base64"),
    windowsPolicy([root], locked, true),
  );
  const staticSource = readFileSync(
    large.env.GLINT_PRIVATE_PSEC_SOURCE!,
    "utf8",
  );
  assert.match(staticSource, /CreateProcessSecurityEnvironment/);
  const outer = windowsJob(large.command, large.args, {
    TaskEnvironment: "preserved",
    ...large.env,
  });
  const inherited: NodeJS.ProcessEnv = outer.env;
  assert.equal(inherited.TaskEnvironment, "preserved");
  assert.equal(inherited.GLINT_PRIVATE_PSEC_0, large.env.GLINT_PRIVATE_PSEC_0);
  assert.ok(outer.args.join(" ").length < 32767);
  assert.ok(outer.env.GLINT_PRIVATE_JOB_LAUNCH.length < 5000);
  assert.ok(!outer.env.GLINT_PRIVATE_JOB_LAUNCH.includes(marker));
});
test("Windows catches the actual vendor command's native UTF-16 limit before launching", () => {
  assert.throws(
    () =>
      windowsSandboxCommand(
        "C:\\workspace",
        "C:\\test.exe",
        ["x".repeat(32767)],
        [],
        [],
        false,
      ),
    { code: "ERR_NATIVE_ARGUMENTS_TOO_LONG" },
  );
});

test("Windows proxy-only policy scopes WFP to the user's explicit loopback port and omits direct egress", () => {
  const endpoint = "http://127.0.0.1:7890";
  const reader = new ByteBuffer(
    windowsPolicy(["C:\\workspace"], ["C:\\workspace\\inputs"], true, endpoint),
  );
  const root = reader.readInt32(0);
  const slot = (t: number, n: number) => t + reader.__offset(t, n);
  assert.equal(
    reader.__string(slot(root, 6)),
    "privateNetworkClientServer,networkLoopback",
  );
  const network = reader.__indirect(slot(root, 18));
  assert.equal(reader.__offset(network, 6), 0);
  assert.equal(reader.__offset(network, 10), 0);
  assert.equal(reader.__string(slot(network, 8)), "MXC-Loopback");
  const proxy = reader.__indirect(slot(network, 4));
  assert.equal(reader.__string(slot(proxy, 4)), endpoint);
});

test("Windows proxy recognition requires an explicit loopback address and valid port", async () => {
  const { windowsLoopbackProxy } = await import(
    "../packages/daemon/src/providers/windows-proxy.ts"
  );
  assert.equal(windowsLoopbackProxy("localhost:7890"), "http://127.0.0.1:7890");
  assert.equal(windowsLoopbackProxy("https://[::1]:443"), "https://[::1]:443");
  for (const s of [
    "http://example.org:7890",
    "http://user:pass@127.0.0.1:7890",
    "http://127.0.0.1",
    "127.0.0.1:0",
    "0.0.0.0:7890",
    "127.0.0.1:65536",
    "127.0.0.1:7890/proxy",
    "http://127.0.0.1:7890/?token=test",
  ])
    assert.equal(windowsLoopbackProxy(s), undefined);
});

test("an unreadable Windows proxy or listener stops the launch without exposing local commands", async () => {
  const { windowsProxyForProvider } = await import("../packages/daemon/src/providers/windows-proxy.ts");
  const saved = process.env.SystemRoot;
  process.env.SystemRoot = "missing-private-" + crypto.randomUUID();
  try {
    for (const env of [{}, { HTTPS_PROXY: "http://127.0.0.1:7890" }]) {
      await assert.rejects(windowsProxyForProvider(env), (error: any) => {
        assert.equal(error.code, "ERR_PROVIDER_PROXY");
        assert.doesNotMatch(error.message, /private|EncodedCommand|7890/i);
        return true;
      });
    }
  } finally {
    if (saved === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved;
  }
});

test("an ambiguous or unsupported explicit Windows proxy never becomes a direct connection", async () => {
  const { windowsProxyForProvider } = await import("../packages/daemon/src/providers/windows-proxy.ts");
  for (const env of [
    { HTTPS_PROXY: "invalid" },
    { HTTPS_PROXY: "https://localhost:0" },
    { HTTPS_PROXY: "http=localhost:9000;https=localhost:9001" },
    { HTTP_PROXY: "localhost:9000", HTTPS_PROXY: "localhost:9001" },
  ])
    await assert.rejects(windowsProxyForProvider(env), { code: "ERR_PROVIDER_PROXY" });
});
