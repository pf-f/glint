import { Builder } from "flatbuffers";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { executableInvocation, quoteWindowsArg } from "./windows.ts";

function stringVector(b: Builder, values: string[]) {
  const offsets = values.map((value) => b.createString(value));
  b.startVector(4, offsets.length, 4);
  for (let i = offsets.length - 1; i >= 0; i--) b.addOffset(offsets[i]!);
  return b.endVector();
}

// Windows SDK ProcessSecurityEnvironment.fbs, version 1.0, identifier PSEC.
// The base container grants explicit filesystem paths and outbound network access.
export function windowsPolicy(
  writable: string[],
  readable: string[],
  network: boolean,
  proxyUrl?: string,
) {
  const b = new Builder();
  const rw = stringVector(b, writable);
  const ro = stringVector(b, readable);
  // PSEC proxy-only policy delegates egress to WFP for the exact endpoint.
  // Microsoft MXC Model 2 leaves egress and ingress tables absent and uses
  // this peer for an already listening loopback proxy without package identity.
  const proxy = network && proxyUrl ? proxyUrl : undefined;
  const capabilities = network
    ? b.createString(
        proxy
          ? "privateNetworkClientServer,networkLoopback"
          : "internetClient,privateNetworkClientServer",
      )
    : 0;
  let egress = 0,
    proxyInfo = 0,
    peer = 0;
  if (proxy) {
    const url = b.createString(proxy);
    peer = b.createString("MXC-Loopback");
    b.startObject(1);
    b.addFieldOffset(0, url, 0);
    proxyInfo = b.endObject();
  } else {
    b.startObject(3);
    b.addFieldInt8(0, Number(network), 0);
    egress = b.endObject();
  }
  b.startObject(4);
  b.addFieldOffset(2, peer, 0);
  b.addFieldOffset(1, egress, 0);
  b.addFieldOffset(0, proxyInfo, 0);
  const net = b.endObject();
  b.startObject(9);
  b.addFieldOffset(7, net, 0);
  b.addFieldOffset(5, ro, 0);
  b.addFieldOffset(4, rw, 0);
  b.addFieldOffset(1, capabilities, 0);
  b.prep(2, 4);
  b.writeInt16(0);
  b.writeInt16(1);
  b.addFieldStruct(0, b.offset(), 0);
  b.finish(b.endObject(), "PSEC");
  return Buffer.from(b.asUint8Array());
}

// PowerShell starts with a fixed-size command line. Read launch data from this
// process's environment, then discard the private values before compiling the
// trusted interop source or creating the vendor process with inherited stdio.
const bootstrap = String.raw`$ErrorActionPreference='Stop'
try {
  $source=$env:GLINT_PRIVATE_PSEC_SOURCE
  $count=[int]$env:GLINT_PRIVATE_PSEC_COUNT
  $encoded=New-Object Text.StringBuilder
  for($i=0;$i -lt $count;$i++){[void]$encoded.Append([Environment]::GetEnvironmentVariable(('GLINT_PRIVATE_PSEC_'+$i),'Process'))}
  foreach($key in @([Environment]::GetEnvironmentVariables().Keys)){if($key -like 'GLINT_PRIVATE_PSEC_*'){[Environment]::SetEnvironmentVariable($key,$null,'Process')}}
  $p=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded.ToString())))
  Add-Type -TypeDefinition ([IO.File]::ReadAllText($source))
  if($p.temporaryDirectory){$env:TEMP=$p.temporaryDirectory;$env:TMP=$p.temporaryDirectory}
  if($p.isolatedHome){$env:USERPROFILE=$p.isolatedHome;$env:LOCALAPPDATA=[IO.Path]::Combine($p.isolatedHome,'AppData','Local');$env:APPDATA=[IO.Path]::Combine($p.isolatedHome,'AppData','Roaming')}
  if($p.asNode){$env:ELECTRON_RUN_AS_NODE='1'}
  exit [GlintProcessEnvironment]::Run([Convert]::FromBase64String($p.spec),$p.binary,$p.command,$p.cwd)
} catch {[Console]::Error.WriteLine($_.Exception.GetBaseException().Message);exit 125}`;
const chunkSize = 12000;

export function windowsSandboxCommand(
  cwd: string,
  binary: string,
  args: string[],
  writable: string[],
  readable: string[],
  network: boolean,
  temporaryDirectory?: string,
  isolatedHome?: string,
  env: NodeJS.ProcessEnv = process.env,
  proxyUrl?: string,
) {
  const call = executableInvocation(binary, args, env);
  const targetCommand = [call.binary, ...call.args]
    .map(quoteWindowsArg)
    .join(" ");
  if (targetCommand.length + 1 > 32767)
    throw Object.assign(
      new Error("助理程序参数超出 Windows 命令行长度上限。"),
      { code: "ERR_NATIVE_ARGUMENTS_TOO_LONG" },
    );
  const payload = Buffer.from(
    JSON.stringify({
      cwd,
      temporaryDirectory,
      isolatedHome,
      binary: call.binary,
      command: targetCommand,
      spec: windowsPolicy(writable, readable, network, proxyUrl).toString(
        "base64",
      ),
      asNode: call.env.ELECTRON_RUN_AS_NODE === "1",
    }),
  ).toString("base64");
  const sourceDir =
    typeof import.meta.url === "string"
      ? dirname(fileURLToPath(import.meta.url))
      : dirname(resolve(process.argv[1]!));
  const count = Math.ceil(payload.length / chunkSize);
  const transport: Record<string, string> = {
    ...(network && proxyUrl
      ? { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl }
      : {}),
    GLINT_PRIVATE_PSEC_SOURCE: join(sourceDir, "windows-psec.cs"),
    GLINT_PRIVATE_PSEC_COUNT: String(count),
  };
  for (let i = 0; i < count; i++)
    transport["GLINT_PRIVATE_PSEC_" + i] = payload.slice(
      i * chunkSize,
      (i + 1) * chunkSize,
    );
  const command = win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return {
    command,
    env: transport,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(bootstrap, "utf16le").toString("base64"),
    ],
  };
}
