import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { readDraft, writeDraft } from "./viewState";
import { errText, rpc, useT } from "./shared";
import { historyStep, mergeHistory } from "./promptHistory";

function ReviewSources({ sources, value, taskId, scrolled, onChange }) {
  const t = useT();
  const visible = sources?.filter(item => item.taskId === taskId &&
    (value.includes(item.short) || value.includes(item.full)));
  if (!visible?.length) return null;
  return <div className="quote-sources">
    {visible.map(item => {
      const compact = value.includes(item.short);
      const from = compact ? item.short : item.full;
      const to = compact ? item.full : item.short;
      return <details key={item.id}>
        <summary>
          <span>{t("复核来源", "Review source")} #{item.seq}</span>
          <span title={scrolled ? item.excerpt : item.modelId}>{scrolled ? item.excerpt : item.modelId}</span>
        </summary>
        <div className="quote-proof">
          {scrolled && <blockquote>{item.excerpt}</blockquote>}
          <div>{item.full}</div>
          <code>SHA-256 · {item.digest}</code>
          <button type="button" className="link" onClick={event => {
            event.currentTarget.closest("details").open = false;
            onChange(value.replaceAll(from, () => to));
          }}>{compact ? t("插入完整来源", "Insert full source") : t("只保留简短署名", "Use short attribution")}</button>
        </div>
      </details>;
    })}
  </div>;
}

export default function ComposerInput({
  editorKey,
  research,
  textRef,
  host,
  taskId,
  cwd,
  revision,
  menu,
  focusMenu,
  onMenu,
  onMenuQuery,
  onFilled,
  onFiles,
  sendKeyDown,
  onError,
}) {
  const t = useT();
  const [value, setValue] = useState(() => readDraft(editorKey).text || "");
  const [status, setStatus] = useState("");
  const [sources, setSources] = useState(() => readDraft(editorKey).reviewSources);
  const [scrolled, setScrolled] = useState(false);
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
    const draft = readDraft(editorKey);
    setSources(draft.reviewSources);
    display(draft.text || "");
  }, [editorKey, revision]);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    // Re-wrap drafts when the inspector, sidebar or window changes width.
    if (CSS.supports("field-sizing", "content")) return;
    let width = el.clientWidth;
    const resize = () => {
      const top = el.scrollTop;
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, Math.round(innerHeight * 0.32)) + "px";
      if (top) el.scrollTop = top;
    };
    resize();
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      resize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [value, editorKey, revision, taskId]);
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
      {!state.current && <ReviewSources sources={sources} value={value} taskId={taskId} scrolled={scrolled}
        onChange={next => {
          const draft = readDraft(editorKey);
          if (draft.text !== value) return;
          writeDraft(editorKey, { ...draft, text: next });
          display(next);
          textRef.current?.focus();
        }} />}
      <textarea
        ref={textRef}
        onScroll={event => setScrolled(event.currentTarget.scrollTop > 2)}
        aria-label={t("任务消息", "Task message")}
        rows={taskId ? 2 : 3}
        value={value}
        placeholder={
          research?.sourceSeq
            ? t("想怎样调整这份结果？", "How should this result change?")
            : research ? t("描述研究问题，或粘贴数据…", "Describe your question or paste data…")
            : taskId
            ? t("继续这个任务…", "Continue this task…")
            : t("描述你想完成的工作…", "Describe what you want to accomplish…")
        }
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          if (onFiles && files.length) {
            event.preventDefault();
            onFiles(files);
          }
        }}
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
          const caret = e.target.selectionStart ?? next.length;
          const beforeCaret = next.slice(0, caret);
          state.current = null;
          setStatus("");
          display(next);
          writeDraft(editorKey, { ...readDraft(editorKey), text: next });
          if (sources) setSources(readDraft(editorKey).reviewSources);
          const fileMatch = beforeCaret.match(/(?:^|\s)@([^\s]*)$/);
          const skillMatch = !fileMatch ? beforeCaret.match(/(?:^|\s)\/([^\s]*)$/) : null;
          if (fileMatch) {
            onMenuQuery?.(fileMatch[1]);
            if (menu !== "files") onMenu("files");
          } else if (skillMatch) {
            onMenuQuery?.(skillMatch[1]);
            if (menu !== "skills") onMenu("skills");
          } else if (menu === "skills" || menu === "files") {
            onMenuQuery?.("");
            onMenu(null);
          }
        }}
        onKeyDown={(e) => {
          const composing =
            ime.current ||
            e.nativeEvent.isComposing ||
            e.nativeEvent.keyCode === 229;
          if (composing) {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
            }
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
            e.preventDefault();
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
