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
if($v.AutoConfigURL){Write-Output 'pac';exit 0}
if(!$v.ProxyEnable){Write-Output 'disabled';exit 0}
Write-Output ('enabled:' + [string]$v.ProxyServer)`;
// Check the TCP listener in the same user session. Reading system metadata
// requires no firewall, registry, user permission or account changes.
const listener = String.raw`$ErrorActionPreference='Stop'
$port=[int]$env:GLINT_PROXY_LOOKUP_PORT
[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $port | ForEach-Object {Write-Output $_.Address.ToString()}`;
const unsupported = () => fail(
  "Windows 代理设置无法确认为单一回环代理，已停止启动助理。",
  "ERR_PROVIDER_PROXY",
);
async function read(source: string, extra: Record<string, string> = {}) {
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  try {
    return (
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
          timeout: 15000,
          maxBuffer: 8192,
          env: { ...process.env, ...extra },
        },
      )
    ).stdout.trim();
  } catch {
    throw fail(
      "未能核实 Windows 当前用户的代理设置或监听状态，已停止启动助理，请稍后重试。",
      "ERR_PROVIDER_PROXY",
    );
  }
}

// Only a successful, explicit disabled result permits a direct launch.
// Concurrent members can share the same read, never a previous result.
let settings: Promise<string | undefined> | undefined;
export function readWindowsProxySettings() {
  return settings ??= read(script).then((value) => {
    if (value === "disabled") return undefined;
    const server = /^enabled:(.+)$/.exec(value)?.[1]?.trim();
    if (!server) throw unsupported();
    return server;
  }).finally(() => { settings = undefined; });
}

export async function windowsProxyForProvider(env: NodeJS.ProcessEnv) {
  // A copied environment is case-sensitive in JS even on Windows. Reject
  // conflicts before the native environment block collapses duplicate keys.
  const explicit = Object.entries(env)
    .filter(([key]) => /^(?:https?|all)_proxy$/i.test(key))
    .map(([, value]) => value)
    .filter((v): v is string => !!v);
  if (new Set(explicit).size > 1) throw unsupported();
  let raw = explicit[0] ?? await readWindowsProxySettings();
  if (raw === undefined) return undefined;
  // WinINet can express distinct proxies; use one only when HTTP and HTTPS
  // explicitly identify the same listener.
  if (raw.includes("=")) {
    const entries = raw.split(";").filter(Boolean).map((pair) => pair.split("="));
    if (entries.some(pair => pair.length !== 2) ||
        new Set(entries.map(pair => pair[0])).size !== entries.length) throw unsupported();
    const pairs = Object.fromEntries(entries);
    if (!pairs.http || !pairs.https || pairs.http !== pairs.https)
      throw unsupported();
    raw = String(pairs.http);
  }
  const endpoint = windowsLoopbackProxy(raw);
  if (!endpoint) throw unsupported();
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
