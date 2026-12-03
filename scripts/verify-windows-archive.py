"""Compare files inside the NSIS installer with the candidate runtime and desktop."""
import argparse
import hashlib
import json
import struct
import subprocess
import tempfile
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("installer", type=Path)
parser.add_argument("seven_zip", type=Path)
parser.add_argument("report", type=Path)
args = parser.parse_args()
staged = args.installer.parent / "win-unpacked"
digest = lambda data: hashlib.sha256(data).hexdigest()

def extract(archive, name, output):
    subprocess.run([args.seven_zip, "e", "-so", archive, name], stdout=output, check=True)

def test(archive):
    subprocess.run([args.seven_zip, "t", archive], stdout=subprocess.DEVNULL, check=True)

test(args.installer)
result = {"installer": args.installer.name, "sha256": digest(args.installer.read_bytes()),
          "format": "NSIS", "installedOrRunOnWindows": False}
with tempfile.TemporaryDirectory(prefix="glint-win-package-") as temp:
    base = Path(temp)
    inner = base / "app.7z"
    with inner.open("wb") as out:
        extract(args.installer, "$PLUGINSDIR/app-64.7z", out)
    test(inner)
    result["archiveSha256"] = digest(inner.read_bytes())
    # Extract the binary and only the relevant distribution resources.
    subprocess.run([args.seven_zip, "x", "-y", "-o" + str(base), inner, "Glint.exe",
                    "resources/app.asar", "resources/runtime/*"], check=True, stdout=subprocess.DEVNULL)
    exe = (base / "Glint.exe").read_bytes()
    offset = struct.unpack_from("<I", exe, 60)[0]
    assert exe[offset:offset+4] == b"PE\0\0" and struct.unpack_from("<H", exe, offset+4)[0] == 0x8664
    manifest = json.loads((base / "resources/runtime/manifest.json").read_bytes())
    result.update(machine="AMD64", buildId=manifest["buildId"], version=manifest["version"])
    files = {"Glint.exe", "resources/app.asar", "resources/runtime/manifest.json"}
    for name, expected in manifest["files"].items():
        rel = Path("resources/runtime") / name
        assert (base / rel).resolve().is_relative_to(base.resolve()) and digest((base / rel).read_bytes()) == expected
        files.add(str(rel))
    for name in files:
        assert digest((base / name).read_bytes()) == digest((staged / name).read_bytes())
    result.update(comparedFiles=len(files), asarSha256=digest((base/"resources/app.asar").read_bytes()), passed=True)
args.report.write_text(json.dumps(result, indent=2) + "\n")
