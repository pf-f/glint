"""Verify the signed app inside the distributed image. Run after pnpm build:installer."""
from datetime import datetime, timezone
import hashlib
import json
import os
import platform
import plistlib
import signal
from pathlib import Path
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = Path(os.environ.get("GLINT_EVIDENCE_DIR", ROOT / "docs" / "evidence")).resolve()


def run(*args, **kwargs):
    return subprocess.run([str(arg) for arg in args], cwd=ROOT, check=True, **kwargs)


def checksum(file):
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def eject_test_mount(mountpoint, image):
    start = time.monotonic()
    if mountpoint.parent.resolve() != Path(tempfile.gettempdir()).resolve() or not mountpoint.name.startswith("glint-mounted-"):
        raise ValueError("Unexpected test mount")
    mounts = plistlib.loads(run("hdiutil", "info", "-plist", capture_output=True).stdout)["images"]
    if not any(Path(info.get("image-path", "")).resolve() == image.resolve() and
               any(Path(entry.get("mount-point", "")).resolve() == mountpoint.resolve()
                   for entry in info.get("system-entities", [])) for info in mounts):
        raise ValueError("The image path and mount point do not identify this test")
    binary = mountpoint.resolve() / "Glint.app/Contents/MacOS/Glint"
    daemon = mountpoint.resolve() / "Glint.app/Contents/Resources/runtime/daemon.cjs"
    expected_command = f"{binary} {daemon}"
    def test_hosts():
        rows = run("ps", "-wwaxo", "pid=,command=", capture_output=True, text=True).stdout.splitlines()
        return [int(pid) for row in rows if row.strip()
                for pid, command in [row.strip().split(None, 1)] if command == expected_command]
    signals = []
    for attempt in range(25):
        detached = subprocess.run(["hdiutil", "detach", str(mountpoint)], capture_output=True, text=True)
        if detached.returncode == 0:
            return {"ejected": True, "forceEject": False, "detachAttempts": attempt + 1,
                    "elapsedMs": round((time.monotonic() - start) * 1000), "testHostSignals": signals}
        if attempt in (2, 12):
            sig = signal.SIGTERM if attempt == 2 else signal.SIGKILL
            for pid in test_hosts():
                current = subprocess.run(["ps", "-ww", "-p", str(pid), "-o", "command="], capture_output=True, text=True)
                if current.stdout.strip() == expected_command:
                    try:
                        os.kill(pid, sig)
                        signals.append({"pid": pid, "signal": sig.name})
                    except ProcessLookupError:
                        pass
        time.sleep(.5)
    raise RuntimeError(f"Could not eject the test mount {mountpoint}: {detached.stderr}")


def verify(image):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    mountpoint = Path(tempfile.mkdtemp(prefix="glint-mounted-"))
    mounted = False
    try:
        run("hdiutil", "verify", image, stdout=subprocess.DEVNULL)
        run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mountpoint,
            image, stdout=subprocess.DEVNULL)
        mounted = True
        app = mountpoint / "Glint.app"
        binary = app / "Contents" / "MacOS" / "Glint"
        runtime = app / "Contents" / "Resources" / "runtime"
        run("codesign", "--verify", "--deep", "--strict", app)
        manifest = json.loads((runtime / "manifest.json").read_text())
        arch = run("lipo", "-archs", binary, capture_output=True, text=True).stdout.strip()
        expected = {"arm64": "arm64", "x64": "x86_64"}[image.stem.rsplit("-", 1)[-1]]
        if expected not in arch.split():
            raise ValueError(f"Expected {expected} in {image.name}, found {arch}")
        for name, expected in manifest["files"].items():
            if checksum(runtime / name) != expected:
                raise ValueError(f"Invalid installed file checksum: {name}")
        pty = run(binary, "scripts/verify-installed-pty.cjs", stdout=subprocess.PIPE, text=True,
                  env={**os.environ, "ELECTRON_RUN_AS_NODE": "1"})
        native_pty = json.loads(pty.stdout)
        if not native_pty["nativePty"]:
            raise ValueError("Installed native PTY probe failed")
        verified_payload = {
            "date": datetime.now(timezone.utc).isoformat(),
            "file": image.name,
            "size": image.stat().st_size,
            "sha256": checksum(image),
            "runtimeBuildId": manifest["buildId"],
            "appAsarSha256": checksum(app / "Contents" / "Resources" / "app.asar"),
            "arch": arch,
            "testHostArchitecture": platform.machine(),
            "codesign": "ad-hoc; codesign --verify --deep --strict passed",
            "notarized": False,
            "diskImageVerified": True,
            "mountedReadOnly": True,
            "runtimeFilesVerified": len(manifest["files"]),
            "installedNativePty": native_pty,
        }
        (EVIDENCE / "mac-mounted-payload.json").write_text(json.dumps(verified_payload, indent=2) + "\n")
        run("node", "scripts/desktop-smoke.mjs", binary,
            env={**os.environ, "GLINT_EVIDENCE_DIR": str(EVIDENCE),
                 "GLINT_SMOKE_SOURCE": f"read-only mounted {arch} DMG"})
        ssh = run("pnpm", "exec", "tsx", "scripts/verify-ssh.ts", runtime,
                  stdout=subprocess.PIPE, text=True)
        json.loads(ssh.stdout)
        (EVIDENCE / "mac-ssh-loopback.json").write_text(ssh.stdout)
        record = {
            **verified_payload,
            "macDesktopSmokePassed": True,
            "loopbackSshWithMountedRuntimePassed": True,
        }
        (EVIDENCE / "mac-package.json").write_text(json.dumps(record, indent=2) + "\n")
        print(json.dumps(record, indent=2))
    finally:
        if mounted:
            cleanup = eject_test_mount(mountpoint, image)
        if mountpoint.exists():
            mountpoint.rmdir()
        if mounted:
            cleanup["mountpointRemoved"] = not mountpoint.exists()
            (EVIDENCE / "mac-mount-cleanup.json").write_text(json.dumps(cleanup, indent=2) + "\n")


if __name__ == "__main__":
    version = json.loads((ROOT / "package.json").read_text())["version"]
    image = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "release" / version / f"Glint-{version}-arm64.dmg"
    verify(image.resolve())
