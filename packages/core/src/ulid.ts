import { randomBytes } from "node:crypto";
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastMs = -1,
  randomness = 0n;
const limit = (1n << 80n) - 1n;
export function ulid() {
  const clockMs = Date.now();
  if (clockMs > lastMs) {
    lastMs = clockMs;
    randomness = BigInt("0x" + randomBytes(10).toString("hex"));
  } else if (randomness === limit) {
    lastMs++;
    randomness = 0n;
  } else randomness++;
  let value = (BigInt(lastMs) << 80n) | randomness,
    result = "";
  for (let i = 0; i < 26; i++) {
    result = alphabet[Number(value & 31n)] + result;
    value >>= 5n;
  }
  return result;
}
