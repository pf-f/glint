import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export type SshHostKey = { algorithm: string; fingerprint: string };
export type SshCredential = { kind: "password" | "passphrase"; value: Buffer };
type SshOutput = { stdout: string; stderr: string };

const keyPattern = /^debug1: Server host key: ([\w@.-]+) (SHA256:[A-Za-z0-9+/]{43})$/m;
export function serverKey(stderr: string): SshHostKey | undefined {
  const match = stderr.replaceAll("\r", "").match(keyPattern);
  return match ? { algorithm: match[1], fingerprint: match[2] } : undefined;
}

export function sshError(error: any, fallback = "ERR_SSH_CONNECTION") {
  const stderr = String(error?.stderr || "");
  const code = String(error?.message || "");
  if (/^ERR_[A-Z0-9_]+$/.test(code)) return code;
  if (error?.code === "ENOENT") return "ERR_SSH_CLIENT_MISSING";
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|POSSIBLE DNS SPOOFING|Offending .* key/i.test(stderr))
    return "ERR_SSH_HOST_KEY_CHANGED";
  if (/No .* host key is known for /i.test(stderr)) return "ERR_SSH_UNKNOWN_HOST";
  if (/Host key verification failed/i.test(stderr)) return "ERR_SSH_HOST_KEY_VERIFICATION";
  if (/Permission denied \([^\r\n]+\)|Too many authentication failures/i.test(stderr))
    return "ERR_SSH_AUTH_REQUIRED";
  if (/Could not resolve hostname/i.test(stderr)) return "ERR_SSH_HOSTNAME";
  if (error?.killed || /[Tt]imed out/.test(stderr)) return "ERR_SSH_TIMEOUT";
  if (/Connection refused/i.test(stderr)) return "ERR_SSH_REFUSED";
  return fallback;
}

const helperScript = (port: number, token: string) => `const net = require("node:net");
if (process.env.SSH_ASKPASS_PROMPT === "none") process.exit(0);
const socket = net.connect(${port}, "127.0.0.1", () => {
  socket.write(${JSON.stringify(token)} + (process.env.SSH_ASKPASS_PROMPT === "confirm" ? "Y" : "N"));
});
socket.setTimeout(3000, () => socket.destroy());
socket.on("data", (data) => {
  process.stdout.write(data, () => data.fill(0));
});
socket.on("error", () => { process.exitCode = 1; });
`;

// Each invocation accepts at most one authenticated request from OpenSSH's
// helper. The private helper file keeps its endpoint and nonce out of the SSH
// environment, including configurations that forward environment variables.
export async function openAskpass(
  answer: (confirmation: boolean, stderr: () => string) => Promise<Buffer | undefined> | Buffer | undefined,
) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "glint-askpass-"));
  const windows = process.platform === "win32";
  const script = path.join(folder, "reply.cjs");
  const wrapper = path.join(folder, "askpass.sh");
  const token = randomBytes(32).toString("hex");
  let used = false, diagnostics = "";
  const sockets = new Set<net.Socket>();
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let request = "";
    socket.on("data", (data) => {
      request += data.toString("ascii");
      if (request.length < token.length + 1) return;
      socket.pause();
      if (used || (request !== token + "Y" && request !== token + "N")) {
        socket.destroy();
        return;
      }
      used = true;
      Promise.resolve(answer(request.endsWith("Y"), () => diagnostics))
        .then((response) => response ? socket.end(response) : socket.end(), () => socket.destroy());
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as net.AddressInfo;
    await writeFile(script, helperScript(port, token), { mode: 0o600, flag: "wx" });
    if (!windows)
      await writeFile(wrapper, '#!/bin/sh\nexec "$GLINT_ASKPASS_EXEC" "${0%/*}/reply.cjs"\n', { mode: 0o700, flag: "wx" });
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        LC_ALL: "C",
        DISPLAY: process.env.DISPLAY || "1",
        // Win32 OpenSSH preserves a quoted executable and its arguments for
        // CreateProcessW. The prompt reaches Node as an argument to this script.
        SSH_ASKPASS: windows ? `"${process.execPath}" "${script}"` : wrapper,
        SSH_ASKPASS_REQUIRE: "force",
        GLINT_ASKPASS_EXEC: process.execPath,
    };
    delete env.SSH_ASKPASS_PROMPT;
    const capture = (chunk: Buffer | string) => { diagnostics = (diagnostics + chunk).slice(-65536); };
    return { env, close, capture };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function runWithAskpass(
  binary: string,
  args: string[],
  timeout: number,
  answer: Parameters<typeof openAskpass>[0],
) {
  const askpass = await openAskpass(answer);
  try {
    return await new Promise<SshOutput>((resolve, reject) => {
      const child = execFile(binary, args, {
        env: askpass.env, timeout, maxBuffer: 1024 * 1024, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve({ stdout, stderr });
      });
      child.stderr?.on("data", askpass.capture);
      child.stdin?.end();
    });
  } finally {
    await askpass.close();
  }
}
