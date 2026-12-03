import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { readDraft, writeDraft } from "./viewState";
import { errText, rpc, useT } from "./shared";
import { historyStep, mergeHistory } from "./promptHistory";

export default function ComposerInput({
  editorKey,
  textRef,
  host,
  taskId,
  cwd,
  revision,
  menu,
  focusMenu,
  onMenu,
  onFilled,
  sendKeyDown,
  onError,
}) {
  const t = useT();
  const [value, setValue] = useState(() => readDraft(editorKey).text || "");
  const [status, setStatus] = useState("");
  const state = useRef(null),
    alive = useRef(false),
    ime = useRef(false),
    committedAt = useRef(null),
    confirmingEnter = useRef(false);
  const filled = useRef(onFilled);
  filled.current = onFilled;
  function display(text) {
    setValue(text);
    filled.current(!!text.trim());
  }
  useLayoutEffect(() => {
    state.current = null;
    ime.current = false;
    committedAt.current = null;
    confirmingEnter.current = false;
    setStatus("");
    display(readDraft(editorKey).text || "");
  }, [editorKey, revision]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      state.current = null;
    };
  }, []);
  function restore() {
    const s = state.current;
    if (!s) return;
    state.current = null;
    display(s.original);
    setStatus("");
    requestAnimationFrame(() => {
      if (alive.current) textRef.current?.setSelectionRange(s.start, s.end);
    });
  }
  async function navigate(direction, input) {
    if (direction === "restore") {
      restore();
      return;
    }
    const s = state.current || {
      rows: [],
      index: -1,
      cursor: undefined,
      original: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      busy: false,
    };
    state.current = s;
    if (direction === "newer" && s.index <= 0) {
      restore();
      return;
    }
    if (s.busy) return;
    const next = s.index + (direction === "older" ? 1 : -1);
    if (next >= s.rows.length && s.cursor !== null) {
      s.busy = true;
      setStatus(t("正在读取输入历史…", "Loading input history…"));
      try {
        const page = await rpc(host, "task.promptHistory", {
          ...(taskId ? { taskId } : { cwd }),
          cursor: s.cursor,
          limit: 30,
        });
        if (state.current !== s || !alive.current) return;
        s.rows = mergeHistory(s.rows, page.items);
        s.cursor = page.nextCursor ?? null;
      } catch (e) {
        if (state.current === s && alive.current) {
          state.current = null;
          setStatus("");
          onError(errText(e));
        }
        return;
      } finally {
        s.busy = false;
      }
    }
    if (state.current !== s) return;
    if (!s.rows[next]) {
      if (s.index < 0) state.current = null;
      setStatus(t("没有更早的输入", "No earlier input"));
      return;
    }
    s.index = next;
    display(s.rows[next].text);
    setStatus(
      t(
        "输入历史 · ↓ 返回，Esc 恢复草稿",
        "Input history · ↓ newer, Esc restores draft",
      ),
    );
  }
  return (
    <>
      <textarea
        ref={textRef}
        aria-label={t("任务消息", "Task message")}
        rows={taskId ? 2 : 3}
        value={value}
        placeholder={
          taskId
            ? t("继续这个任务…", "Continue this task…")
            : t("描述你想完成的工作…", "Describe what you want to accomplish…")
        }
        onCompositionStart={() => {
          ime.current = true;
          committedAt.current = null;
        }}
        onCompositionEnd={(e) => {
          ime.current = false;
          committedAt.current = e.timeStamp;
        }}
        onBlur={() => {
          ime.current = false;
          committedAt.current = null;
          confirmingEnter.current = false;
        }}
        onKeyUp={() => {
          committedAt.current = null;
          confirmingEnter.current = false;
        }}
        onChange={(e) => {
          const next = e.target.value;
          state.current = null;
          setStatus("");
          display(next);
          writeDraft(editorKey, { ...readDraft(editorKey), text: next });
          if (/(?:^|\s)@$/.test(next)) onMenu("files");
          else if (/(?:^|\s)\/$/.test(next)) onMenu("skills");
        }}
        onKeyDown={(e) => {
          const composing =
            ime.current ||
            e.nativeEvent.isComposing ||
            e.nativeEvent.keyCode === 229;
          if (composing) {
            if (e.key === "Escape") e.stopPropagation();
            if (e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter")
              confirmingEnter.current = true;
            return;
          }
          // macOS may commit the candidate before delivering its Enter keydown.
          // A key release or intervening key always ends that single operation.
          const elapsed = committedAt.current === null ? Infinity : e.timeStamp - committedAt.current;
          committedAt.current = null;
          if (e.key === "Enter" && (confirmingEnter.current ||
            (!e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && elapsed >= 0 && elapsed <= 50))) {
            confirmingEnter.current = true;
            e.preventDefault();
            return;
          }
          if (e.key === "Escape" && elapsed >= 0 && elapsed <= 50) {
            e.stopPropagation();
            return;
          }
          if ((menu === "files" || menu === "skills") && !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey &&
              (e.key === "ArrowDown" || e.key === "Tab" || e.key === "Enter")) {
            e.preventDefault();
            focusMenu();
            return;
          }
          const step = historyStep({
            key: e.key,
            active: !!state.current,
            text: e.currentTarget.value,
            selected:
              e.currentTarget.selectionStart !== e.currentTarget.selectionEnd,
            composing,
            modifiers: e.metaKey || e.ctrlKey || e.altKey || e.shiftKey,
            menu,
          });
          if (step && (taskId || cwd)) {
            e.preventDefault();
            void navigate(step, e.currentTarget);
            return;
          }
          if (e.key === "Escape") {
            onMenu(null);
            return;
          }
          sendKeyDown(e);
        }}
      />
      {status && (
        <small role="status" className="history-feedback">
          {status}
        </small>
      )}
    </>
  );
}
