import { readFileSync, statSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";

// Resolve the installed target of an npm-style shim without asking cmd.exe to
// reinterpret model arguments, profile JSON, ampersands or percent expansion.
export function executableInvocation(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  if (process.platform !== "win32" || !/[.]cmd$|[.]bat$/i.test(binary))
    return { binary, args, env };
  if (statSync(binary).size > 65536)
    throw Error("ERR_BINARY_UNSUPPORTED: select the native executable.");
  const body = readFileSync(binary, "utf8"),
    base = dirname(binary);
  const refs = [
    ...body.matchAll(
      /%(?:~dp0|dp0%)[\\/]?([a-zA-Z0-9.@_\/\\-]+\.(?:cjs|mjs|js|exe))"/gi,
    ),
  ].map((m) => m[1]!);
  for (const ref of refs) {
    if (/^(?:node|node.exe)$/i.test(ref)) continue;
    const candidate = join(base, ref),
      rel = relative(base, candidate);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith("..\\")) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
    } catch {
      continue;
    }
    if (/\.exe$/i.test(candidate)) return { binary: candidate, args, env };
    return {
      binary: process.execPath,
      args: [candidate, ...args],
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  throw Error(
    "ERR_BINARY_UNSUPPORTED: select the vendor .exe or npm entry point.",
  );
}

// Quote one Windows argv element for CreateProcessW. No command shell is used.
export function quoteWindowsArg(arg: string) {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return (
    '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, (m) => m + m) + '"'
  );
}
const wrapper = String.raw`$ErrorActionPreference='Stop'
$launch=ConvertFrom-Json $env:GLINT_PRIVATE_JOB_LAUNCH
Remove-Item Env:GLINT_PRIVATE_JOB_LAUNCH
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class GlintOwnedJob {
 [StructLayout(LayoutKind.Sequential)] struct Limits { public long processTime,jobTime; public uint flags; public UIntPtr min,max; public uint active; public UIntPtr affinity; public uint priority,scheduling; }
 [StructLayout(LayoutKind.Sequential)] struct Extended { public Limits limits; public ulong reads,writes,others,readBytes,writeBytes,otherBytes; public UIntPtr processMemory,jobMemory,peakProcess,peakJob; }
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {public uint size;public string reserved,desktop,title;public uint x,y,xSize,ySize,xCount,yCount,fill,flags;public ushort show,reserved2;public IntPtr bytes,input,output,error;}
 [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {public IntPtr process,thread;public uint pid,tid;}
 [DllImport("kernel32",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs,string name);
 [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr h,int info,ref Extended data,uint size);
 [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32")] static extern IntPtr GetStdHandle(int index);
 [DllImport("kernel32",SetLastError=true)] static extern bool SetHandleInformation(IntPtr h,uint mask,uint flags);
 [DllImport("kernel32",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string image,StringBuilder args,IntPtr procAttrs,IntPtr threadAttrs,bool inherit,uint flags,IntPtr env,string cwd,ref Startup start,out ProcessInfo process);
 [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h,uint timeout);
 [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h,out uint code);
 [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
 static void Check(bool ok){if(!ok)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
 public static int Run(string image,string args){
  IntPtr job=CreateJobObject(IntPtr.Zero,null);Check(job!=IntPtr.Zero);
  Extended limits=new Extended();limits.limits.flags=0x2000;
  Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Extended))));
  Check(AssignProcessToJobObject(job,GetCurrentProcess()));
  Startup s=new Startup();s.size=(uint)Marshal.SizeOf(typeof(Startup));s.flags=0x100;
  s.input=GetStdHandle(-10);s.output=GetStdHandle(-11);s.error=GetStdHandle(-12);
  foreach(IntPtr h in new IntPtr[]{s.input,s.output,s.error})Check(SetHandleInformation(h,1,1));
  ProcessInfo p;Check(CreateProcess(image,new StringBuilder(args),IntPtr.Zero,IntPtr.Zero,true,0,IntPtr.Zero,null,ref s,out p));
  CloseHandle(p.thread);WaitForSingleObject(p.process,0xffffffff);uint code;Check(GetExitCodeProcess(p.process,out code));CloseHandle(p.process);
  // The wrapper owns the only job handle. Its exit also closes the job when
  // the Host terminates it during a live request.
  return unchecked((int)code);
 }
}
'@
$result=[GlintOwnedJob]::Run([string]$launch.image,[string]$launch.command)
exit $result
`;
export function windowsJob(
  binary: string,
  args: string[],
  base: NodeJS.ProcessEnv,
) {
  const call = executableInvocation(binary, args, base);
  return {
    binary: join(
      process.env.SystemRoot || "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    ),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(wrapper, "utf16le").toString("base64"),
    ],
    env: {
      ...call.env,
      GLINT_PRIVATE_JOB_LAUNCH: JSON.stringify({
        image: call.binary,
        command: [call.binary, ...call.args].map(quoteWindowsArg).join(" "),
      }),
    },
  };
}
