// Windows displays taskbar overlays at 16×16. Draw the number at that size.
const digits = [
  ["111", "101", "101", "101", "111"],
  ["010", "110", "010", "010", "111"],
  ["111", "001", "111", "100", "111"],
  ["111", "001", "111", "001", "111"],
  ["101", "101", "111", "001", "001"],
  ["111", "100", "111", "001", "111"],
  ["111", "100", "111", "101", "111"],
  ["111", "001", "010", "010", "010"],
  ["111", "101", "111", "101", "111"],
  ["111", "101", "111", "001", "111"],
];
export function badgeBitmap(count: number) {
  const plus = ["000", "010", "111", "010", "000"];
  const glyphs = count > 9 ? [digits[9], plus] : [digits[count]];
  const pixels = Buffer.alloc(16 * 16 * 4);
  const left = glyphs.length === 1 ? 5 : 1;
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    if (Math.hypot(x - 7.5, y - 7.5) > 8) continue;
    const column = Math.floor((x - left) / 2);
    const ink = column >= 0 && glyphs[Math.floor(column / 4)]?.[Math.floor((y - 3) / 2)]?.[column % 4] === "1";
    const i = (y * 16 + x) * 4;
    // Chromium's native bitmap format on Windows is BGRA.
    pixels.set(ink ? [255, 255, 255, 255] : [42, 63, 175, 255], i);
  }
  return pixels;
}
