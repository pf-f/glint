// Runs inside the staged Host version after its manifest has been verified.
const fs = require("node:fs");
const path = require("node:path");
const { gunzipSync } = require("node:zlib");
const { spawnSync } = require("node:child_process");

async function probeNative() {
  const native = require("./lib/index.js");
  const code = `
    if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(2);
    console.log("GLINT_PTY_READY");
    process.stdin.once("data", data => {
      const tty = new (require("node:tty").WriteStream)(require("node:fs").openSync("/dev/tty", "w"));
      const ok = tty.columns === 73 && tty.rows === 19 && data.toString().trim() === "glint-check";
      process.exit(ok ? 0 : 3);
    });
  `;
  const term = native.spawn(process.execPath, ["-e", code], {
    cwd: __dirname,
    cols: 40,
    rows: 20,
    name: "xterm",
    env: process.env,
  });
  await new Promise((resolve, reject) => {
    let text = "",
      sent = false;
    const timer = setTimeout(() => {
      term.kill();
      reject(Error("TTY input or resize timed out"));
    }, 5000);
    term.onData((data) => {
      text = (text + data).slice(-1024);
      if (!sent && text.includes("GLINT_PTY_READY")) {
        sent = true;
        term.resize(73, 19);
        term.write("glint-check\r");
      }
    });
    term.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (sent && exitCode === 0) resolve();
      else reject(Error("TTY child failed (" + exitCode + ")"));
    });
  });
}
async function main() {
  if (process.platform !== "linux") return;
  const binary = path.join(
    __dirname,
    "prebuilds",
    "linux-" + process.arch,
    "pty.node",
  );
  try {
    const contents = gunzipSync(fs.readFileSync(binary + ".gz"));
    fs.writeFileSync(binary, contents, { mode: 0o600 });
    await probeNative();
    console.log("Glint Linux terminal: Microsoft node-pty native PTY");
  } catch (nativeError) {
    // Keep the production loader on the same backend that passed this installation.
    fs.rmSync(binary, { force: true });
    const probe = spawnSync(
      "/usr/bin/python3",
      [
        "-I",
        "-c",
        "import os,pty,termios,fcntl,struct; a,b=pty.openpty(); assert os.isatty(b); fcntl.ioctl(b,termios.TIOCSWINSZ,struct.pack('HHHH',19,73,0,0)); assert os.get_terminal_size(b)==(73,19); os.close(a); os.close(b)",
      ],
      { timeout: 3000, encoding: "utf8" },
    );
    if (probe.status !== 0)
      throw Error(
        "ERR_LINUX_PTY_UNAVAILABLE: " +
          nativeError.message +
          "; /usr/bin/python3 PTY: " +
          (probe.error?.message || probe.stderr || probe.status),
      );
    console.log(
      "Glint Linux terminal: system Python PTY fallback (" +
        nativeError.message +
        ")",
    );
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
