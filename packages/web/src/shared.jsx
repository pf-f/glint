import React, {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AlertCircle, X } from "lucide-react";

import glintMark from "./assets/glint-mark.png";
import { translatedError } from "./i18n/errors.js";
export const isMac = /Mac/i.test(navigator.platform);
export const modifierKey = isMac ? "⌘" : "Ctrl";
export function shortcutLabel(key) {
  return isMac ? `${modifierKey} ${key}` : `${modifierKey}+${key}`;
}

export const Locale = createContext("zh");
export const useT = () => {
  const lang = useContext(Locale);
  return (zh, en) => (lang === "en" ? en : zh);
};
export function rpc(hostId, method, params = {}) {
  if (!window.glint?.rpc)
    return Promise.reject(new Error("Glint desktop connection unavailable"));
  return Promise.resolve().then(() => window.glint.rpc(hostId, method, params));
}
export function errText(error) {
  const message = error?.message || String(error || "");
  return message.replace(/^Error invoking remote method 'glint:[^']+':\s*(?:Error:\s*)?/, "");
}
export function useResource(
  host,
  method,
  params = {},
  tick = 0,
  enabled = true,
) {
  const [state, set] = useState({ value: null, error: "", loading: true });
  const json = JSON.stringify(params);
  const identity = JSON.stringify([host, method, json]);
  useEffect(() => {
    if (!enabled) {
      set({ identity, value: null, error: "", loading: false });
      return;
    }
    let alive = true;
    set((old) => ({
      identity,
      value: old.identity === identity ? old.value : null,
      error: "",
      loading: true,
    }));
    rpc(host, method, JSON.parse(json)).then(
      (value) => {
        if (alive) set({ identity, value, error: "", loading: false });
      },
      (e) => {
        if (alive)
          set((old) => ({
            identity,
            value: old.identity === identity ? old.value : null,
            error: errText(e),
            loading: false,
          }));
      },
    );
    return () => {
      alive = false;
    };
  }, [identity, tick, enabled]);
  return state.identity === identity
    ? state
    : { value: null, error: "", loading: enabled };
}
export function GlintMark() {
  return <img className="brand-mark" src={glintMark} alt="" aria-hidden />;
}
export function IconButton({
  label,
  icon: Icon,
  onClick,
  active = false,
  ...rest
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={"icon-button " + (active ? "active" : "")}
      {...rest}
    >
      <Icon size={17} strokeWidth={1.7} />
    </button>
  );
}
export function ErrorLine({ children }) {
  const t = useT();
  return children ? (
    <div role="alert" className="error-line">
      <AlertCircle size={15} />
      <span>{translatedError(children, t)}</span>
    </div>
  ) : null;
}
export function Modal({ title, children, close, wide = false }) {
  const ref = useRef(null),
    previousFocus = useRef(typeof document !== "undefined" ? document.activeElement : null),
    id = useId();
  const t = useT();
  // Disabling or replacing the focused action (for example after adoption)
  // sends keyboard focus to body in Chromium. Keep Esc and Tab in the dialog.
  useLayoutEffect(() => {
    if (document.activeElement === document.body && ref.current &&
        Array.from(document.querySelectorAll('[role="dialog"]')).at(-1) === ref.current)
      ref.current.focus({ preventScroll: true });
  });
  useEffect(() => {
    const previous = previousFocus.current, dialog = ref.current;
    if (ref.current && !ref.current.contains(document.activeElement))
      ref.current.focus();
    return () => {
      // An action may explicitly move focus to its destination before cleanup.
      if ((document.activeElement === document.body || dialog?.contains(document.activeElement)) &&
          previous?.isConnected && typeof previous.focus === "function")
        previous.focus();
    };
  }, []);
  return (
    <div
      className="scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
        ref={ref}
        className={"modal " + (wide ? "wide" : "")}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.stopPropagation();
            close();
          }
          if (e.key === "Tab") {
            const nodes = Array.from(
              ref.current.querySelectorAll(
                'a[href], summary, button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]',
              ),
            ).filter((node) => node.offsetParent);
            if (!nodes.length) {
              e.preventDefault();
              return;
            }
            if (
              e.shiftKey &&
              [ref.current, nodes[0]].includes(document.activeElement)
            ) {
              e.preventDefault();
              nodes.at(-1).focus();
            } else if (!e.shiftKey && nodes.at(-1) === document.activeElement) {
              e.preventDefault();
              nodes[0].focus();
            }
          }
        }}
      >
        <header className="modal-head">
          <h2 id={id}>{title}</h2>
          <IconButton icon={X} label={t("关闭", "Close")} onClick={close} />
        </header>
        {children}
      </section>
    </div>
  );
}
export const baseName = (path) =>
  (path || "")
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() ||
  path ||
  "";
export function Select({ label, value, onChange, children, ...rest }) {
  return (
    <select
      aria-label={label}
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value)}
      {...rest}
    >
      {children}
    </select>
  );
}
export function Field({ label, help, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {help && <small>{help}</small>}
    </label>
  );
}
export const providerName = (id) =>
  ({ codex: "Codex CLI", antigravity: "Antigravity", opencode: "OpenCode" })[
    id
  ] ||
  id ||
  "—";
export function profileName(profile, t) {
  const names = {
    general: ["通用工作台", "General"],
    "software-dev": ["软件开发", "Development"],
    "data-analysis": ["数据与生信分析", "Data analysis"],
  };
  return names[profile?.id]
    ? t(...names[profile.id])
    : profile?.name || profile?.id || "—";
}
export function permissionName(value, t) {
  return (
    {
      read_only: t("只读规划", "Read only"),
      workspace_auto: t("工作区内执行", "Workspace access"),
      full_access: t("完全权限", "Full access"),
    }[value] || value
  );
}
export function statusName(s, t) {
  return (
    {
      needs_you: t("需要你处理", "Needs attention"),
      working: t("运行中", "Running"),
      running: t("运行中", "Running"),
      done_unread: t("完成未读", "Completed · unread"),
      completed: t("已完成", "Completed"),
      done: t("已完成", "Done"),
      idle: t("就绪", "Ready"),
      ready: t("就绪", "Ready"),
      starting: t("正在启动", "Starting"),
      paused_approval: t("等待批准", "Awaiting approval"),
      needs_approval: t("等待批准", "Awaiting approval"),
      waiting_approval: t("等待批准", "Awaiting approval"),
      stopping: t("正在停止", "Stopping"),
      interrupted: t("已中断", "Interrupted"),
      stopped: t("已停止", "Stopped"),
      failed: t("失败", "Failed"),
      error: t("出错", "Error"),
      uncertain: t("待核实", "Uncertain"),
      status_uncertain: t("待核实", "Uncertain"),
      delivery_uncertain: t("送达待核实", "Delivery uncertain"),
      draft: t("待确认","Draft"), active:t("进行中","Active"), awaiting_manual:t("等本人发起","Awaiting manual input"),
      partial:t("部分交付","Partial results"), sealed:t("已人工封存","Manually recorded"), no_output:t("无答复","No reply"),
      closed:t("已关闭","Closed"), preparing:t("正在准备","Preparing"),
      connected: t("已连接", "Connected"),
      disconnected: t("已断开", "Disconnected"),
      connecting: t("连接中", "Connecting"),
      reconnecting: t("正在重连", "Reconnecting"),
      needs_bootstrap: t("待部署或更新", "Setup or update required"),
      unknown: t("待验证", "Unverified"),
      needs_login: t("需登录", "Sign-in required"),
    }[s] ||
    s ||
    "—"
  );
}
export function safeRead(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
export function safeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage is optional. */
  }
}
export function niceSize(n) {
  return n >= 1048576
    ? (n / 1048576).toFixed(1) + " MB"
    : n >= 1024
      ? (n / 1024).toFixed(1) + " KB"
      : n + " B";
}

export const defaults = {
  language: "zh",
  theme: "system",
  fontSize: "15",
  sendKey: "enter",
  notify: true,
  sound: true,
  closeBehavior: isMac ? "tray" : "active",
  activeBehavior: "steer",
  permissionMode: "workspace_auto",
  protectInstallDelete: true,
};
