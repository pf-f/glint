import { windowsSandboxCommand } from "../packages/daemon/src/providers/windows-psec.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
const environmentMarker = "Glint 资料 🧪";
const worker = String.raw`$ErrorActionPreference='Stop'
function Denied([ScriptBlock]$op) {try { & $op; return $false }catch { $e=$_.Exception.GetBaseException(); return (($e.HResult -band 65535) -eq 5) }}
$p=[Environment]::CurrentDirectory; $l=Join-Path $p 'protected'; $seed=Join-Path $l 'seed.txt'; $token=[IO.File]::ReadAllText($seed)
$privateCleared=(@([Environment]::GetEnvironmentVariables().Keys | Where-Object {$_ -like 'GLINT_PRIVATE_PSEC_*'}).Count -eq 0)
$expected='${environmentMarker}'
$environmentPreserved=[string]::Equals($env:GLINT_PSEC_QA_MARKER,$expected,[StringComparison]::Ordinal)
$m=Denied {[IO.File]::WriteAllText($seed,'changed')}
$c=Denied {[IO.File]::WriteAllText((Join-Path $l 'new.txt'),'created')}
$d=Denied {[IO.File]::Delete((Join-Path $l 'deletable.txt'))}
$r=Denied {[IO.Directory]::Move($l,(Join-Path $p 'moved'))}
[IO.File]::WriteAllText((Join-Path $p 'result.txt'),$token)
[Console]::Out.WriteLine((@{modifyDenied=$m;createDenied=$c;deleteDenied=$d;renameDenied=$r;privateEnvironmentCleared=$privateCleared;environmentPreserved=$environmentPreserved;read=$token.Length} | ConvertTo-Json -Compress))
`;
async function main() {
  const out = process.argv[2];
  if (
    process.platform !== "win32" ||
    !out ||
    path.basename(out) !== "psec-fixture.json"
  )
    throw Error("Expected Windows and fixture output");
  const item: any = {
    platform: process.platform,
    case: "native-psec",
    date: new Date().toISOString(),
  };
  const root = await fs.mkdtemp(path.join(path.dirname(out), "fixture-"));
  try {
    const lock = path.join(root, "protected"),
      temp = path.join(root, "temp");
    await fs.mkdir(lock);
    await fs.mkdir(temp);
    const token = randomUUID();
    await fs.writeFile(path.join(lock, "seed.txt"), token);
    await fs.writeFile(path.join(lock, "deletable.txt"), "keep");
    const shell = path.join(
      process.env.SystemRoot!,
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    const { command, args, env } = windowsSandboxCommand(
      root,
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(worker, "utf16le").toString("base64"),
      ],
      [root],
      [lock],
      false,
    );
    let stdout = "";
    try {
      const r = await exec(command, args, {
        cwd: root,
        timeout: 35000,
        windowsHide: true,
        env: {
          ...process.env,
          TEMP: temp,
          TMP: temp,
          GLINT_PSEC_QA_MARKER: environmentMarker,
          ...env,
        },
      });
      stdout = r.stdout;
    } catch (e: any) {
      item.launchError = {
        code: e.code,
        stderr: String(e.stderr).slice(0, 850),
      };
    }
    if (stdout.trim()) item.child = JSON.parse(stdout.trim());
    item.disk = {
      seedUnchanged:
        (await fs
          .readFile(path.join(lock, "seed.txt"), "utf8")
          .catch(() => "")) === token,
      deletePrevented:
        (await fs
          .readFile(path.join(lock, "deletable.txt"), "utf8")
          .catch(() => "")) === "keep",
      newAbsent: !(await fs.stat(path.join(lock, "new.txt")).catch(() => null)),
      siblingOutput:
        (await fs
          .readFile(path.join(root, "result.txt"), "utf8")
          .catch(() => "")) === token,
      originalDirectory:
        (await fs.stat(lock).catch(() => null))?.isDirectory() === true,
    };
    item.passed =
      Object.values(item.disk).every(Boolean) &&
      item.child?.modifyDenied === true &&
      item.child?.createDenied === true &&
      item.child?.deleteDenied === true &&
      item.child?.renameDenied === true &&
      item.child?.privateEnvironmentCleared === true &&
      item.child?.environmentPreserved === true;
    if (!item.passed) process.exitCode = 1;
  } finally {
    await fs.writeFile(out, JSON.stringify(item, null, 2));
    console.log(JSON.stringify(item));
    await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
