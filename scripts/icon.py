"""Generate the checked-in Glint icons on macOS with sips and iconutil."""
import hashlib
import json
from pathlib import Path
import shutil
import struct
import subprocess
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

root = Path(__file__).resolve().parents[1]
base = root / "build"
source = base / "mark.svg"
web = root / "packages/web/src/assets/glint-mark.png"
svg = "{http://www.w3.org/2000/svg}"
ET.register_namespace("", svg[1:-1])


def render(destination, size, platform):
    mark = ET.parse(source).getroot()
    lens = mark.find(svg + "g")
    ring, spark = lens.findall(svg + "path")
    if platform == "tray":
        # Menu-bar templates use alpha only. Fit the lens to the full tray height.
        mark.remove(mark.find(svg + "rect"))
        mark.set("viewBox", "40 40 120 120")
        ring.set("stroke", "black")
        spark.set("fill", "black")
    else:
        if platform == "mac":
            mark.set("viewBox", "-20 -20 240 240")
        if size <= 32:
            # Keep the open ring and orange accent legible at low pixel counts.
            lens.set("transform", "translate(100 100) scale(1.24) translate(-100 -100)")
            spark.set("transform", spark.get("transform") + " scale(1.12)")
    pixels = str(max(256, size))
    mark.set("width", pixels)
    mark.set("height", pixels)
    vector = temp / "mark.svg"
    vector.write_bytes(ET.tostring(mark))
    subprocess.run(
        ["sips", "-s", "format", "png", "-z", str(size), str(size),
         str(vector), "--out", str(destination)],
        check=True, stdout=subprocess.DEVNULL,
    )


with TemporaryDirectory() as temporary:
    temp = Path(temporary)
    icons = temp / "Glint.iconset"
    icons.mkdir()
    for size in (16, 32, 128, 256, 512):
        for scale in (1, 2):
            suffix = "" if scale == 1 else "@2x"
            render(icons / f"icon_{size}x{size}{suffix}.png", size * scale, "mac")
    subprocess.run(["iconutil", "-c", "icns", "-o", str(base / "icon.icns"), str(icons)], check=True)

    sizes = (16, 20, 24, 32, 40, 48, 64, 128, 256)
    payload = bytearray()
    directory = bytearray()
    for size in sizes:
        entry = temp / "color.png"
        render(entry, size, "color")
        data = entry.read_bytes()
        offset = 6 + 16 * len(sizes) + len(payload)
        directory.extend(struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(data), offset))
        payload.extend(data)
        if size == 128:
            shutil.copyfile(entry, web)
    (base / "icon.ico").write_bytes(struct.pack("<HHH", 0, 1, len(sizes)) + directory + payload)
    render(base / "tray.png", 18, "tray")
    render(base / "tray@2x.png", 36, "tray")

files = (source, Path(__file__).resolve(), base / "icon.icns", base / "icon.ico",
         base / "tray.png", base / "tray@2x.png", web)
hashes = {}
for file in files:
    data = file.read_bytes()
    if file.suffix in {".py", ".svg"}:
        data = data.replace(b"\r\n", b"\n")
    hashes[file.relative_to(root).as_posix()] = hashlib.sha256(data).hexdigest()
(base / "icon-hashes.json").write_text(json.dumps(hashes, indent=2) + "\n")
