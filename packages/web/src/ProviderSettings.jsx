import React, { useEffect, useRef, useState } from "react";
import { Bot, RefreshCw } from "lucide-react";
import { CodexGroupingSetting } from "./CodexGrouping";
import { ErrorLine, errText, providerName, rpc, statusName, useResource, useT } from "./shared";

function formatTime(value, language) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  return new Date(value).toLocaleString(language === "en" ? "en" : "zh-CN", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

function SignIn({ host, hostLabel, id, busy, run, refreshCatalog }) {
  const t = useT();
  const route = useResource(host, "provider.loginEnvironment", { providerId: id });
  const [receipt, setReceipt] = useState(null);
  return (
    <div className="settings-result">
      <p>{t(`使用 ${hostLabel} 上已有的 ${providerName(id)} 账号。需要登录时，在终端完成即可。`,
            `Glint uses your existing ${providerName(id)} account on ${hostLabel}. Sign in through the terminal if needed.`)}</p>
      {route.value?.binaryPath && <div><code>{route.value.binaryPath}</code></div>}
      <ErrorLine>{route.error}</ErrorLine>
      {window.glint?.openProviderLogin && (
        <button disabled={busy} onClick={() => run(id + "-login", async () => {
          setReceipt(null);
          setReceipt(await window.glint.openProviderLogin(host, id));
        })}>{t("在终端登录", "Sign in in terminal")}</button>
      )}
      <button disabled={busy} onClick={refreshCatalog}>{t("完成登录后重新检查", "Recheck after sign-in")}</button>
      {receipt?.opened && <p role="status">{t("登录终端已打开。完成登录后回到这里重新检查。", "Sign-in terminal opened. Return here to recheck after sign-in.")}</p>}
      {receipt && !receipt.opened && <p role="status">{t("终端未能打开，可在本机终端运行下方命令。", "Could not open the terminal. Run the command below in your local terminal.")}</p>}
      {receipt && !receipt.opened && receipt.command && <pre>{receipt.command}</pre>}
    </div>
  );
}

function ProviderCard({ host, hostLabel, provider: p, language, active, run, reload }) {
  const t = useT();
  const [path, setPath] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [login, setLogin] = useState(false);
  const id = p.id;
  const billing = {
    official_free_only: t("仅官方免费", "Official free models only"),
    native_chatgpt: "ChatGPT",
    native_acp_gemini: "Antigravity",
    unknown: t("计费路径待核", "Billing route unverified"),
  };
  const refreshCatalog = () => run(id + "-catalog", async () => {
    setCatalog(null);
    try {
      setCatalog(await rpc(host, "provider.listModels", { providerId: id, forceRefresh: true }));
    } finally {
      reload();
    }
  });
  return (
    <section className="setting-card">
      <div className="section-title">
        <Bot size={17} />
        <strong>{p.displayName || providerName(id)}</strong>
        <span className="tag">{p.scanIssue === "discovery_failed" ? t("检查失败", "Check failed") :
          p.installed ? p.version || t("已安装", "Installed") : t("未安装", "Missing")}</span>
      </div>
      {p.installed && <p>{statusName(p.authState, t)} · {billing[p.billingRoute] || p.billingRoute}
        {p.authCheckedAt && <small> · {t("账户检查 ", "Account checked ")}{formatTime(p.authCheckedAt, language)}</small>}
        {p.quotaSummary && " · " + p.quotaSummary}</p>}
      {p.binaryCheckedAt && <small>{t("程序检查 ", "Executable checked ")}{formatTime(p.binaryCheckedAt, language)}</small>}
      {p.scanIssue === "version_unavailable" && <p>{t("已找到程序，但无法读取版本。请核对可执行文件路径。", "Executable found, but its version could not be read. Check its path.")}</p>}
      {p.scanIssue === "discovery_failed" && <ErrorLine>{p.scanMessage || t("无法检查程序路径。", "Could not inspect the executable path.")}</ErrorLine>}
      {id === "codex" && <CodexGroupingSetting key={host} host={host} />}
      <label>
        {t("可执行文件", "Executable")}
        <input value={path ?? p.binaryPath ?? ""} onChange={(e) => setPath(e.target.value)} />
      </label>
      <button disabled={!!active || path === null} onClick={() => run(id + "-path", async () => {
        await rpc(host, "provider.setBinaryPath", { providerId: id, customPath: path || null });
        setCatalog(null);
        setLogin(false);
        setPath(null);
        reload();
      })}>{t("保存路径", "Save path")}</button>{" "}
      <button disabled={!!active || !p.installed} onClick={refreshCatalog}>
        {active === id + "-catalog" ? t("正在刷新模型…", "Refreshing models…") : t("刷新模型列表", "Refresh host model catalog")}
      </button>{" "}
      {p.installed && p.authState === "needs_login" && <button disabled={!!active} aria-expanded={login} onClick={() => setLogin(!login)}>{t(`登录 ${providerName(id)}`, `Sign in to ${providerName(id)}`)}</button>}
      {login && p.authState === "needs_login" && <SignIn {...{ host, hostLabel, id, run, refreshCatalog }} busy={!!active} />}
      {catalog && <div className="settings-result">
        <p role="status">{t(`目录已检查，共 ${catalog.models.length} 个模型`, `Catalog checked · ${catalog.models.length} models`)}
          {catalog.checkedAt && " · " + formatTime(catalog.checkedAt, language)}</p>
        <pre>{catalog.models.map((m) => {
          const priceTime = id === "opencode" && m.verifiedFree && formatTime(m.priceCheckedAt, language);
          return (m.label || m.id) + (priceTime ? " · " + t("官方零价核对 ", "Zero price checked ") + priceTime : "");
        }).join("\n")}</pre>
      </div>}
    </section>
  );
}

export default function ProviderSettings({ host, hostLabel, language, onReload }) {
  const t = useT();
  const [tick, setTick] = useState(0);
  const listed = useResource(host, "provider.list", {}, tick);
  useEffect(() => window.glint?.onEvent(({ hostId, method }) => {
    if (hostId === host && method === "provider.catalogChanged") setTick(value => value + 1);
  }), [host]);
  const [scan, setScan] = useState(null);
  const [error, setError] = useState("");
  const [active, setActive] = useState("");
  const pending = useRef(false);
  async function run(action, fn) {
    if (pending.current) return;
    pending.current = true;
    setActive(action);
    setError("");
    try { await fn(); }
    catch (e) { setError(errText(e)); }
    finally {
      pending.current = false;
      setActive("");
    }
  }
  function reload() {
    setTick((n) => n + 1);
    onReload();
  }
  function rescan() {
    return run("scan", async () => {
      setScan(null);
      const { providers } = await rpc(host, "provider.list", { forceRefresh: true });
      setScan(providers);
      reload();
    });
  }
  const needsAttention = scan?.filter((p) => !p.installed || p.scanIssue).map((p) => p.displayName || providerName(p.id));
  return <>
    <button disabled={!!active} onClick={rescan}>
      <RefreshCw size={14} /> {t("重新扫描", "Rescan")}
    </button>
    <p role="status" aria-live="polite">
      {active === "scan" && t(`正在检查 ${hostLabel} 的 CLI 路径和版本…`, `Checking CLI paths and versions on ${hostLabel}…`)}
      {scan && t(`${hostLabel} 已扫描 ${scan.length} 个助理，找到 ${scan.filter((p) => p.installed).length} 个。`,
        `Scanned ${scan.length} providers on ${hostLabel}; found ${scan.filter((p) => p.installed).length}.`)}
      {!!needsAttention?.length && t(` 请核对 ${needsAttention.join("、")}。`, ` Check ${needsAttention.join(", ")}.`)}
    </p>
    <ErrorLine>{error || listed.error}</ErrorLine>
    {(listed.value?.providers ?? []).map((p) => (
      <ProviderCard key={p.id} provider={p} {...{ host, hostLabel, language, active, run, reload }} />
    ))}
  </>;
}
