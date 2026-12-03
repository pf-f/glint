import { terminalTheme } from "./styles/theme";
import React, { useEffect, useRef, useState } from "react";
import { Terminal as XTerminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ErrorLine, errText, rpc, useT } from "./shared";
export default function Terminal({ host, taskId, envKey, segmentId }) {
  const node = useRef(null),
    sessionId = useRef(null),
    [terminalId, setTerminalId] = useState(""),
    [connectedEnv, setConnectedEnv] = useState(""),
    [error, setError] = useState(""),
    [exited, setExited] = useState(null),
    [run, setRun] = useState(0);
  const t = useT();
  useEffect(() => {
    let active = true,
      id = null,
      resize = null;
    sessionId.current = null;
    setTerminalId("");
    setConnectedEnv("");
    setError("");
    setExited(null);
    const term = new XTerminal({
      fontSize: 12.5,
      fontFamily:
        '"JetBrains Mono", "Cascadia Mono", SFMono-Regular, Consolas, monospace',
      cursorBlink: true,
      theme: terminalTheme,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(node.current);
    try {
      fit.fit();
    } catch {}
    const early = [];
    const unsubscribe = window.glint?.onEvent((e) => {
      if (!active || e.hostId !== host || !e.method?.startsWith("terminal."))
        return;
      if (!id) {
        if (early.length < 128) early.push(e);
        return;
      }
      if (e.params?.terminalId !== id) return;
      if (e.method === "terminal.data") term.write(e.params.data);
      if (e.method === "terminal.exit") setExited(e.params.exitCode ?? 0);
    });
    const data = term.onData((value) => {
      if (id && active)
        rpc(host, "terminal.write", { terminalId: id, data: value }).catch(
          (e) => active && setError(errText(e)),
        );
    });
    rpc(host, "terminal.open", { taskId, cols: term.cols, rows: term.rows })
      .then((result) => {
        if (!active) return;
        id = result.terminalId;
        sessionId.current = id;
        setTerminalId(id);
        setConnectedEnv(result.envKey || "");
        if (result.buffer) term.write(result.buffer);
        else
          early
            .filter(
              (e) =>
                e.params?.terminalId === id && e.method === "terminal.data",
            )
            .forEach((e) => term.write(e.params.data));
        resize = new ResizeObserver(() => {
          if (!node.current?.clientWidth) return;
          fit.fit();
          rpc(host, "terminal.resize", {
            terminalId: id,
            cols: term.cols,
            rows: term.rows,
          }).catch(() => {});
        });
        resize.observe(node.current);
        term.focus();
      })
      .catch((e) => active && setError(errText(e)));
    return () => {
      active = false;
      unsubscribe?.();
      resize?.disconnect();
      data.dispose();
      term.dispose();
    };
  }, [taskId, host, envKey, segmentId, run]);
  return (
    <div className="terminal-wrap" data-terminal-id={terminalId || undefined}>
      <div className="terminal-mount" ref={node} />
      <div className="pane-bar">
        <small>
          {connectedEnv && (
            <>
              <code>{connectedEnv}</code> ·{" "}
            </>
          )}
          {t(
            "手动终端 · 关闭面板后保留",
            "Manual terminal · retained when hidden",
          )}
        </small>
        {exited === null && (
          <button
            onClick={async () => {
              try {
                if (sessionId.current)
                  await rpc(host, "terminal.close", {
                    terminalId: sessionId.current,
                  });
                setExited(0);
              } catch (e) {
                setError(errText(e));
              }
            }}
          >
            {t("结束终端", "End terminal")}
          </button>
        )}
      </div>
      <ErrorLine>{error}</ErrorLine>
      {(error || exited !== null) && (
        <button onClick={() => setRun((x) => x + 1)}>
          {t("重新打开终端", "Reopen terminal")}
        </button>
      )}
    </div>
  );
}
