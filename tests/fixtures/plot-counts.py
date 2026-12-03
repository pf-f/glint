"""Tiny vector chart fixture that runs inside an otherwise empty project venv."""
import csv
import json
import sys
from collections import Counter
from pathlib import Path

with Path("input.csv").open() as source:
    counts = Counter(row["id"] for row in csv.DictReader(source))
with Path("counts.tsv").open("w") as output:
    print("sample_id", "observed_n", sep="\t", file=output)
    for sample, count in sorted(counts.items()):
        print(sample, count, sep="\t", file=output)
Path("runtime.json").write_text(json.dumps({"prefix": sys.prefix, "executable": sys.executable}))

def text(x, y, label):
    return f"BT /F1 14 Tf {x} {y} Td ({label}) Tj ET"

drawing = [text(28, 168, "Observed counts")]
for index, (sample, count) in enumerate(sorted(counts.items())):
    assert sample in {"S01", "S02", "S03"}
    y = 128 - 40 * index
    drawing.extend([text(28, y, sample), f"0.16 0.45 0.42 rg 76 {y} {count * 42} 14 re f 0 g", text(84 + count * 42, y, count)])
stream = ("\n".join(drawing) + "\n").encode("ascii")
objects = [
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"endstream",
]
with Path("plot.pdf").open("wb") as pdf:
    pdf.write(b"%PDF-1.4\n")
    offsets = []
    for number, contents in enumerate(objects, 1):
        offsets.append(pdf.tell())
        pdf.write(b"%d 0 obj\n" % number + contents + b"\nendobj\n")
    xref = pdf.tell()
    pdf.write(b"xref\n0 6\n0000000000 65535 f \n")
    for offset in offsets:
        pdf.write(b"%010d 00000 n \n" % offset)
    pdf.write(b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref)
