export function twoPagePdf(firstColor = "1 0 0") {
  const stream = (color) => {
    const content = color + " rg 0 0 200 240 re f\n";
    return (
      "<< /Length " + content.length + " >>\nstream\n" + content + "endstream"
    );
  };
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 240] /Contents 4 0 R /Resources << >> >>",
    stream(firstColor),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 240] /Contents 6 0 R /Resources << >> >>",
    stream("0 0 1"),
  ];
  let raw = "%PDF-1.4\n",
    entries = ["0000000000 65535 f "];
  for (const [i, object] of objects.entries()) {
    entries.push(String(raw.length).padStart(10, "0") + " 00000 n ");
    raw += i + 1 + " 0 obj\n" + object + "\nendobj\n";
  }
  raw += " ".repeat(160000) + "\n";
  const offset = raw.length;
  return (
    raw +
    "xref\n0 " +
    entries.length +
    "\n" +
    entries.join("\n") +
    "\ntrailer\n<< /Size " +
    entries.length +
    " /Root 1 0 R >>\nstartxref\n" +
    offset +
    "\n%%EOF\n"
  );
}
