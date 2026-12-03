import { join } from "node:path";
import { exec, fail } from "./common.ts";

// A single uncredentialed HTTP(S) endpoint already configured by this user.
// Refuse ambiguous per-protocol lists, PAC, inferred ports or wildcard binding.
export function windowsLoopbackProxy(raw: string) {
  const m =
    /^(?:(https?):\/\/)?(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/i.exec(
      raw.trim(),
    );
  if (!m) return undefined;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return undefined;
  return (
    (m[1]?.toLowerCase() || "http") +
    "://" +
    (m[2]!.toLowerCase() === "localhost" ? "127.0.0.1" : m[2]!.toLowerCase()) +
    ":" +
    port
  );
}

const script = String.raw`$ErrorActionPreference='Stop'
$v=Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
if(!$v.ProxyEnable -or $v.AutoConfigURL){exit 0}
Write-Output ([string]$v.ProxyServer)`;
// Check the TCP listener in the same user session. Reading system metadata
// requires no firewall, registry, user permission or account changes.
const listener = String.raw`$ErrorActionPreference='Stop'
$port=[int]$env:GLINT_PROXY_LOOKUP_PORT
(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue).LocalAddress | ForEach-Object {Write-Output $_}`;
export async function windowsProxyForProvider(env: NodeJS.ProcessEnv) {
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const read = async (source: string, extra: Record<string, string> = {}) =>
    (
      await exec(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(source, "utf16le").toString("base64"),
        ],
        {
          windowsHide: true,
          timeout: 6000,
          maxBuffer: 8192,
          env: { ...process.env, ...extra },
        },
      )
    ).stdout.trim();
  const explicit = [
    env.HTTPS_PROXY ?? env.https_proxy,
    env.HTTP_PROXY ?? env.http_proxy,
    env.ALL_PROXY ?? env.all_proxy,
  ].filter((v): v is string => !!v);
  let raw: string;
  if (explicit.length) {
    if (new Set(explicit).size !== 1) return undefined;
    raw = explicit[0]!;
  } else {
    raw = await read(script).catch(() => "");
  }
  if (!raw) return undefined;
  // WinINet can express distinct proxies; use one only when HTTP and HTTPS
  // explicitly identify the same listener.
  if (raw.includes("=")) {
    const pairs = Object.fromEntries(
      raw.split(";").map((pair) => pair.split("=")),
    );
    if (!pairs.http || !pairs.https || pairs.http !== pairs.https)
      return undefined;
    raw = pairs.http;
  }
  const endpoint = windowsLoopbackProxy(raw);
  if (!endpoint) return undefined;
  const parsed = new URL(endpoint),
    address = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = endpoint.slice(endpoint.lastIndexOf(":") + 1);
  const listeners = (
    await read(listener, { GLINT_PROXY_LOOKUP_PORT: port })
  ).split(/\s+/);
  if (!listeners.length || listeners.some((value) => value !== address))
    throw fail(
      "Windows 当前用户的代理未独占配置的回环地址和端口。",
      "ERR_PROVIDER_PROXY",
    );
  return endpoint;
}
