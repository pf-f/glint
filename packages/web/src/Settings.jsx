import ProfileExport from "./ProfileExport";
import ProviderSettings from "./ProviderSettings";
import { sshMessage } from "./ssh-messages";
import React, { useEffect, useState } from "react";
import {
  Bell,
  Bot,
  Check,
  ChevronRight,
  HardDrive,
  Layers3,
  Palette,
  Plus,
  Shield,
} from "lucide-react";
import {
  ErrorLine,
  Field,
  Modal,
  Select,
  errText,
  profileName,
  rpc,
  statusName,
  useResource,
  useT,
  modifierKey,
  shortcutLabel,
} from "./shared";

function Row({ name, info, children }) {
  return (
    <div className="setting-row">
      <div>
        <strong>{name}</strong>
        {info && <small>{info}</small>}
      </div>
      {children}
    </div>
  );
}
function Toggle({ value, onChange, label, disabled = false }) {
  return (
    <button
      type="button"
      role="switch"
      disabled={disabled}
      aria-checked={!!value}
      aria-label={label}
      onClick={() => onChange(!value)}
      className={"switch " + (value ? "on" : "")}
    >
      <i />
    </button>
  );
}
function SshSignIn({ busy, authenticate }) {
  const t = useT();
  const [kind, setKind] = useState("password");
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      const { credential, deployKey } = event.currentTarget.elements;
      const value = credential.value;
      credential.value = "";
      if (value) authenticate(value, kind, deployKey.checked);
    }}>
      <Field label={t("登录方式", "Sign-in method")}>
        <Select value={kind} onChange={setKind} disabled={busy} label={t("登录方式", "Sign-in method")}>
          <option value="password">{t("服务器密码", "Server password")}</option>
          <option value="passphrase">{t("私钥口令", "Private key passphrase")}</option>
        </Select>
      </Field>
      <Field label={kind === "password" ? t("服务器密码", "Server password") : t("私钥口令", "Private key passphrase")}>
        <input key={kind} type="password" name="credential" autoComplete="off" maxLength={1023} required disabled={busy} />
      </Field>
      <p>
        <label>
          <input type="checkbox" name="deployKey" disabled={busy} />{" "}
          {t("在服务器上安装 Glint 专用公钥，用于以后自动连接", "Install a dedicated Glint public key on this host for automatic reconnection")}
        </label>
      </p>
      <button className="primary" disabled={busy}>
        {t("登录 SSH", "Sign in to SSH")}
      </button>
    </form>
  );
}
export default function Settings({
  initial,
  close,
  prefs,
  change,
  hosts,
  host,
  profiles,
  task,
  cwd,
  onReload,
  notify,
}) {
  const t = useT(),
    [section, setSection] = useState(initial || "general"),
    [target, setTarget] = useState(host),
    [tick, setTick] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [desktopInfo, setDesktopInfo] = useState(null);
  useEffect(() => {
    if (target !== "local" && !hosts.some((h) => h.id === target))
      setTarget("local");
  }, [hosts, target]);
  useEffect(() => {
    let alive = true;
    window.glint
      ?.desktopInfo?.()
      .then((info) => {
        if (alive) setDesktopInfo(info);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const sections = [
    ["general", Bell, t("通用与通知", "General & notifications")],
    ["appearance", Palette, t("外观与交互", "Appearance & chat")],
    ["hosts", HardDrive, t("主机连接", "Hosts")],
    ["providers", Bot, t("助理与模型", "Agents & models")],
    ["profiles", Layers3, t("场景包", "Profiles")],
    ["security", Shield, t("安全与权限", "Security")],
  ];
  const profileResult = useResource(
    target,
    "profile.list",
    {},
    tick,
    section === "profiles",
  );
  const [ssh, setSsh] = useState(""),
    [sshLabel, setSshLabel] = useState(""),
    [port, setPort] = useState(""),
    [probe, setProbe] = useState(null),
    [hostProgress, setHostProgress] = useState(""),
    [id, setId] = useState(null);
  const [toolPaths, setToolPaths] = useState({}),
    [removeId, setRemoveId] = useState(null),
    [hostKey, setHostKey] = useState(""),
    [edit, setEdit] = useState(null),
    [profileState, setProfileState] = useState(null);
  async function run(fn) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  const connectionArgs = () => ({
    label: sshLabel || ssh,
    sshTarget: ssh,
    port: port ? Number(port) : undefined,
    identityFile: hostKey || undefined,
  });
  async function hostAction(message, fn) {
    if (busy) return;
    await run(async () => {
      setHostProgress(message);
      try {
        await fn();
      } catch (e) {
        const code = errText(e).match(/\bERR_[A-Z0-9_]+\b/)?.[0];
        setProbe((value) => code === "ERR_SSH_AUTH_REQUIRED"
          ? { reachable: false, errorCode: code }
          : { ...value, actionError: code || "ERR_SSH_CONNECTION" });
      } finally {
        setHostProgress("");
      }
    });
  }
  function testConnection(hostId = null) {
    if (busy) return;
    setId(hostId);
    setProbe(null);
    return hostAction(t("正在测试 SSH 连接…", "Testing SSH connection…"), async () => {
      setProbe(await rpc("local", "host.testSsh", hostId ? { hostId } : connectionArgs()));
    });
  }
  async function saveProbeHost() {
    if (id) return id;
    const { host: saved } = await rpc("local", "host.save", connectionArgs());
    setId(saved.id);
    setSsh("");
    setSshLabel("");
    setPort("");
    setHostKey("");
    onReload();
    return saved.id;
  }
  const boundaryProbe = useResource(
    target,
    "system.ping",
    {},
    tick,
    section === "security",
  );
  const security = useResource(
    target,
    "settings.get",
    {},
    tick,
    section === "security",
  );
  const selectedSettings =
    target === "local" ? prefs : security.value?.settings;
  function update(key, v) {
    if (section !== "security" || target === "local") {
      change({ ...prefs, [key]: v });
      return;
    }
    return run(async () => {
      await rpc(target, "settings.update", { values: { [key]: v } });
      setTick((n) => n + 1);
      onReload();
    });
  }
  const locks = useResource(
    host,
    "fs.getProtectedPaths",
    { taskId: task?.id },
    tick,
    section === "security" && !!task && target === host,
  );
  const options = (key, items) => (
    <Select
      label={key}
      value={
        section === "security"
          ? (selectedSettings?.[key] ?? "workspace_auto")
          : prefs[key]
      }
      disabled={section === "security" && (busy || !selectedSettings)}
      onChange={(v) => update(key, v)}
    >
      {items.map(([v, label]) => (
        <option key={v} value={v}>
          {label}
        </option>
      ))}
    </Select>
  );
  const errorCode = probe?.errorCode || probe?.error;
  const authRequired = ["ERR_SSH_AUTH_REQUIRED", "ERR_SSH_AUTH_FAILED", "ERR_SSH_KEY_DEPLOY", "ERR_SSH_KEY_DEPLOY_VERIFY"].includes(errorCode);
  const probeResult = (probe || hostProgress) && (
    <div className="settings-result">
      {hostProgress && <p role="status">{hostProgress}</p>}
      {probe?.actionError && <ErrorLine>{sshMessage(probe.actionError, t)}</ErrorLine>}
      {errorCode && <ErrorLine>{sshMessage(errorCode, t)}</ErrorLine>}
      {probe?.hostKey && (
        <>
          <pre>{probe.hostKey.algorithm}{"\n"}{probe.hostKey.fingerprint}</pre>
          <button
            className="primary"
            disabled={busy}
            onClick={() => hostAction(t("正在验证服务器指纹…", "Verifying server fingerprint…"), async () => {
              const hostId = await saveProbeHost();
              setProbe(await rpc("local", "host.verifySshKey", { hostId, ...probe.hostKey }));
            })}
          >
            {t("信任此指纹并保存到 SSH", "Trust this fingerprint in SSH")}
          </button>
        </>
      )}
      {authRequired && window.glint?.authenticateSsh && (
        <SshSignIn busy={busy} authenticate={(credential, kind, deployKey) =>
          hostAction(t("正在登录 SSH…", "Signing in to SSH…"), async () => {
            const hostId = await saveProbeHost();
            const result = await window.glint.authenticateSsh(hostId, credential, kind, deployKey);
            setProbe(result.errorCode === "ERR_SSH_AUTH_REQUIRED" ? { ...result, errorCode: "ERR_SSH_AUTH_FAILED" } : result);
            onReload();
          })
        } />
      )}
      {errorCode && !probe?.hostKey && errorCode !== "ERR_SSH_HOST_KEY_CHANGED" && window.glint?.openHostLogin && (
        <button
          disabled={busy}
          onClick={() =>
            hostAction(t("正在打开系统终端…", "Opening system terminal…"), async () => {
              const r = await window.glint.openHostLogin(
                await saveProbeHost(),
              );
              if (!r?.opened) throw Error("ERR_SSH_TERMINAL");
            })
          }
        >
          {t("在原生终端登录 SSH", "Open SSH sign-in in Terminal")}
        </button>
      )}
      {probe?.reachable && (
        <>
          {probe.remoteOs && <p>{probe.remoteOs}</p>}
          {probe.keyDeployed && <p role="status">{t("已验证 Glint 专用公钥。", "The dedicated Glint key is verified.")}</p>}
          {probe.temporaryAuth && <p>{t("此次登录有效两分钟。断开后可重新输入凭据。", "This sign-in is available for two minutes. After disconnecting, sign in again.")}</p>}
          {(!probe.daemonInstalled || probe.updateRequired) && (
            <p>
              {t(`将在 ${probe.remoteRoot} 部署 Glint ${probe.localBuild}。`, `Glint ${probe.localBuild} will be installed in ${probe.remoteRoot}.`)}
              {!probe.nodePath && " " + t("Glint 会上传便携 Node。", "Glint will upload portable Node.")}
            </p>
          )}
          <button
          className="primary"
          disabled={busy}
          onClick={() =>
            hostAction(t("正在准备远端 Glint 并连接…", "Preparing and connecting to Glint on the host…"), async () => {
              await rpc("local", "host.bootstrapAndConnect", {
                hostId: await saveProbeHost(),
                confirmBootstrap: true,
              });
              setProbe(null);
              onReload();
              notify(t("主机已连接", "Host connected"));
            })
          }
        >
          {probe.updateRequired
            ? t("确认更新并连接", "Approve update and connect")
            : probe.daemonInstalled
              ? t("连接现有服务", "Connect to service")
              : t(
                  "确认部署并连接",
                  "Approve deployment and connect",
                )}
          </button>
        </>
      )}
    </div>
  );
  return (
    <Modal wide title={t("设置", "Settings")} close={close}>
      <div className="settings-layout">
        <nav className="settings-nav">
          {sections.map(([k, I, n], i) => (
            <React.Fragment key={k}>
              {i === 0 && <small>{t("此设备", "This device")}</small>}
              {i === 2 && <small>{t("主机能力", "Host capabilities")}</small>}
              <button
                className={k === section ? "selected" : ""}
                onClick={() => {
                  setSection(k);
                  setError("");
                }}
              >
                <I size={16} />
                {n}
              </button>
            </React.Fragment>
          ))}
        </nav>
        <div className="settings-main">
          <h3>{sections.find((s) => s[0] === section)?.[2]}</h3>
          {["profiles", "providers", "security"].includes(section) && (
            <Field label={t("配置主机", "Configure host")}>
              <Select
                label="Host"
                value={target}
                onChange={(v) => {
                  setTarget(v);
                  setEdit(null);
                  setProfileState(null);
                }}
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {section === "general" && (
            <>
              {desktopInfo && (
                <Row
                  name="Glint"
                  info={
                    desktopInfo.translated
                      ? t(
                          "此 Mac 使用 Intel 版，安装 Apple Silicon（arm64）版可改善启动速度。",
                          "This Mac is running the Intel build. Install the Apple Silicon (arm64) build for a faster launch.",
                        )
                      : t("桌面客户端", "Desktop app")
                  }
                >
                  <code>
                    {desktopInfo.version} · {desktopInfo.arch}
                  </code>
                </Row>
              )}
              <Row
                name={t("界面语言", "Interface language")}
                info={t(
                  "切换界面的菜单与提示语言。",
                  "Change the language of menus and controls.",
                )}
              >
                {options("language", [
                  ["zh", "简体中文"],
                  ["en", "English"],
                ])}
              </Row>
              <Row
                name={t("桌面通知", "Desktop notifications")}
                info={t(
                  "窗口在后台时提醒待办与完成。",
                  "Notify when a background task needs you or finishes.",
                )}
              >
                <Toggle
                  label="Notifications"
                  value={prefs.notify}
                  onChange={(v) => update("notify", v)}
                />
              </Row>
              <Row
                name={t("提示音", "Notification sound")}
                info={t(
                  "后台任务需要你处理时播放提示音。",
                  "Play a sound when a background task needs your attention.",
                )}
              >
                <Toggle
                  label="Sound"
                  value={prefs.sound}
                  onChange={(v) => update("sound", v)}
                />
              </Row>
              <Row
                name={t("关闭窗口时", "When closing the window")}
                info={t(
                  "保留托盘可让后台任务继续运行。",
                  "Keeping the app in the tray allows background work to continue.",
                )}
              >
                {options("closeBehavior", [
                  [
                    "active",
                    t("有活动任务时留在托盘", "Keep in tray for active tasks"),
                  ],
                  ["tray", t("始终保留托盘", "Always keep in tray")],
                  ["ask", t("询问是否退出", "Ask before quitting")],
                ])}
              </Row>
            </>
          )}
          {section === "appearance" && (
            <>
              <Row
                name={t("主题", "Theme")}
                info={t(
                  "即时切换界面与阅读配色。",
                  "Change interface and reading colors immediately.",
                )}
              >
                {options("theme", [
                  ["system", t("跟随系统", "System")],
                  ["light", t("纸感浅色", "Paper Light")],
                  ["dark", t("墨灰深色", "Ink Dark")],
                ])}
              </Row>
              <Row
                name={t("正文字号", "Reading size")}
                info={t(
                  "调整对话和 Markdown 预览的字号。",
                  "Resize conversation text and Markdown previews.",
                )}
              >
                {options("fontSize", [
                  ["14", "14 px"],
                  ["15", "15 px"],
                  ["16", "16 px"],
                ])}
              </Row>
              <Row
                name={t("发送快捷键", "Send shortcut")}
                info={t(
                  "Shift+Enter 在消息中换行。",
                  "Shift+Enter inserts a new line in your message.",
                )}
              >
                {options("sendKey", [
                  ["enter", "Enter"],
                  ["mod", shortcutLabel("Enter")],
                ])}
              </Row>
              <Row
                name={t("执行中收到消息", "Messages during a turn")}
                info={t(
                  `引导会补充正在进行的回合，排队会在回合结束后发送。按住 ${modifierKey} 点击发送可临时切换。不支持引导的助理采用排队。`,
                  `Steer the active turn or queue a message for the next turn. Hold ${modifierKey} when clicking Send to switch once. Agents without steering queue messages.`,
                )}
              >
                {options("activeBehavior", [
                  ["queue", t("排队", "Queue")],
                  ["steer", t("引导", "Steer")],
                ])}
              </Row>
            </>
          )}
          {section === "hosts" && (
            <>
              {hosts.map((h) => (
                <div key={h.id}>
                  <div className="setting-row">
                    <div>
                      <strong>{h.label}</strong>
                      <small>
                        {h.sshTarget || t("此设备", "This device")} ·{" "}
                        {h.port ? t(`端口 ${h.port}`, `Port ${h.port}`) + " · " : ""}
                        {statusName(h.status, t)}
                        {Number.isFinite(h.latencyMs) &&
                          " · " + h.latencyMs + " ms"}
                      </small>
                    </div>
                    {h.id !== "local" && (
                      <div className="actions">
                        <button
                          disabled={busy}
                          onClick={() => {
                            if (h.status !== "connected") return testConnection(h.id);
                            setId(h.id);
                            setProbe(null);
                            return hostAction(t("正在断开连接…", "Disconnecting…"), async () => {
                              await rpc("local", "host.disconnect", { hostId: h.id });
                              onReload();
                            });
                          }}
                        >
                          {h.status === "connected"
                            ? t("断开", "Disconnect")
                            : t("检查连接", "Test")}
                        </button>
                        <button
                          className="danger"
                          disabled={busy}
                          onClick={() => setRemoveId(h.id)}
                        >
                          {t("移除", "Remove")}
                        </button>
                      </div>
                    )}
                  </div>
                  {id === h.id && probeResult}
                </div>
              ))}
              {removeId && (
                <div className="settings-result">
                  <p>
                    {t(
                      "移除保存的 SSH 连接？远端数据仍留在主机。",
                      "Remove the saved SSH connection? Remote data stays on the host.",
                    )}
                  </p>
                  <div className="actions">
                    <button onClick={() => setRemoveId(null)}>
                      {t("取消", "Cancel")}
                    </button>
                    <button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await rpc("local", "host.remove", {
                            hostId: removeId,
                          });
                          if (id === removeId) {
                            setId(null);
                            setProbe(null);
                          }
                          setRemoveId(null);
                          onReload();
                        })
                      }
                    >
                      {t("确认移除", "Confirm removal")}
                    </button>
                  </div>
                </div>
              )}
              <h4>{t("添加 SSH 主机", "Add SSH host")}</h4>
              <div className="form-grid">
                <Field label={t("显示名", "Display name")}>
                  <input
                    value={sshLabel}
                    disabled={busy}
                    onChange={(e) => {
                      setSshLabel(e.target.value);
                      if (!id) setProbe(null);
                    }}
                  />
                </Field>
                <Field label={t("端口", "Port")}>
                  <input
                    type="number"
                    placeholder={t("沿用 SSH 配置", "Use SSH config")}
                    min="1"
                    max="65535"
                    value={port}
                    disabled={busy}
                    onChange={(e) => {
                      setPort(e.target.value);
                      if (!id) setProbe(null);
                    }}
                  />
                </Field>
              </div>
              <Field label="SSH">
                <input
                  value={ssh}
                  disabled={busy}
                  placeholder="user@host"
                  onChange={(e) => {
                    setSsh(e.target.value);
                    if (!id) setProbe(null);
                  }}
                />
              </Field>
              <Field label={t("可选私钥路径", "Identity file (optional)")}>
                <input
                  value={hostKey}
                  disabled={busy}
                  onChange={(e) => {
                    setHostKey(e.target.value);
                    if (!id) setProbe(null);
                  }}
                  placeholder="~/.ssh/…"
                />
              </Field>
              <button disabled={busy || !ssh.trim()} onClick={() => testConnection()}>
                {t("测试连接", "Test connection")}
              </button>
              {(!id || !hosts.some((h) => h.id === id)) && probeResult}
            </>
          )}
          {section === "providers" && <>
            <ProviderSettings
              key={target}
              host={target}
              hostLabel={hosts.find((h) => h.id === target)?.label || target}
              language={prefs.language}
              onReload={onReload}
            />
          </>}
          {section === "profiles" && (
            <>
              {(profileResult.value?.profiles || []).map((p) => (
                <button
                  className="profile-row"
                  key={p.id}
                  onClick={() =>
                    run(async () => {
                      const data = await rpc(target, "profile.getDetail", {
                        profileId: p.id,
                      });
                      setProfileState(data);
                      setEdit(null);
                    })
                  }
                >
                  <Layers3 size={16} />
                  <span>{profileName(p, t)}</span>
                  {["general", "software-dev", "data-analysis"].includes(
                    p.id,
                  ) && <small className="tag">{t("内置", "Built in")}</small>}
                  <ChevronRight size={14} />
                </button>
              ))}
              <button
                onClick={() => {
                  setEdit({
                    id: "",
                    name: "",
                    instructions: "",
                    env: false,
                    icon: "layers",
                    panels: ["files", "preview"],
                  });
                  setProfileState(null);
                }}
              >
                <Plus size={14} />
                {t("新建场景包", "New profile")}
              </button>
              {profileState && (
                <div className="settings-result">
                  <pre>
                    {profileState.instructionsMarkdown ||
                      profileState.manifest?.instructions ||
                      ""}
                  </pre>
                  {profileState.skillFiles?.map((skill) => (
                    <details key={skill.id}>
                      <summary>{skill.title}</summary>
                      <pre>{skill.content}</pre>
                    </details>
                  ))}
                  <ProfileExport
                    key={target + profileState.manifest.id}
                    host={target}
                    initialCwd={target === host ? cwd : ""}
                    profileId={profileState.manifest.id}
                    envKey={target === host ? task?.envKey : undefined}
                    readOnly={target === host && !!task?.readOnly}
                  />
                  {(profileState.manifest?.mcpServers || []).map((tool) => (
                    <section className="setting-card" key={tool.name}>
                      <strong>{tool.label || tool.name}</strong>
                      <p>
                        {tool.available
                          ? t("可执行文件已发现", "Executable available")
                          : t(
                              "请指定此主机上可用的程序",
                              "Select an installed executable on this host",
                            )}
                      </p>
                      <input
                        aria-label={t("工具程序路径", "Tool executable path")}
                        value={toolPaths[tool.name] ?? tool.customPath ?? ""}
                        onChange={(e) =>
                          setToolPaths({
                            ...toolPaths,
                            [tool.name]: e.target.value,
                          })
                        }
                      />
                      <button
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            await rpc(target, "profile.setToolEnabled", {
                              profileId: profileState.manifest.id,
                              name: tool.name,
                              enabled: !tool.enabled,
                              customPath: toolPaths[tool.name] || undefined,
                            });
                            setProfileState(
                              await rpc(target, "profile.getDetail", {
                                profileId: profileState.manifest.id,
                              }),
                            );
                            onReload();
                          })
                        }
                      >
                        {tool.enabled
                          ? t("关闭工具", "Disable tool")
                          : t("启用工具", "Enable tool")}
                      </button>
                    </section>
                  ))}
                  <button
                    onClick={() => {
                      setEdit({
                        id: "",
                        name: (profileState.manifest?.name || "") + " copy",
                        instructions: profileState.instructionsMarkdown || "",
                        env: !!profileState.manifest?.environment?.showPicker,
                        icon: profileState.manifest?.icon || "layers",
                        panels: profileState.manifest?.workspaceDefaults
                          ?.defaultPanels || ["files", "preview"],
                      });
                      setProfileState(null);
                    }}
                  >
                    {t("复制为自定义", "Duplicate profile")}
                  </button>
                </div>
              )}
              {edit && (
                <div className="form-stack">
                  <div className="form-grid">
                    <Field label="ID">
                      <input
                        value={edit.id}
                        onChange={(e) =>
                          setEdit({ ...edit, id: e.target.value })
                        }
                      />
                    </Field>
                    <Field label={t("名称", "Name")}>
                      <input
                        value={edit.name}
                        onChange={(e) =>
                          setEdit({ ...edit, name: e.target.value })
                        }
                      />
                    </Field>
                  </div>
                  <Field label={t("工作说明", "Instructions")}>
                    <textarea
                      rows="4"
                      value={edit.instructions}
                      onChange={(e) =>
                        setEdit({ ...edit, instructions: e.target.value })
                      }
                    />
                  </Field>
                  <label className="small-check">
                    <input
                      type="checkbox"
                      checked={edit.env}
                      onChange={(e) =>
                        setEdit({ ...edit, env: e.target.checked })
                      }
                    />
                    {t("环境选择器", "Environment picker")}
                  </label>
                  <Field label={t("图标", "Icon")}>
                    <input
                      value={edit.icon}
                      onChange={(e) =>
                        setEdit({ ...edit, icon: e.target.value })
                      }
                    />
                  </Field>
                  <Field label={t("默认面板", "Default panels")}>
                    <span className="actions">
                      {["files", "preview", "diff", "terminal"].map((k) => (
                        <label className="small-check" key={k}>
                          <input
                            type="checkbox"
                            checked={edit.panels.includes(k)}
                            onChange={(e) =>
                              setEdit({
                                ...edit,
                                panels: e.target.checked
                                  ? [...edit.panels, k]
                                  : edit.panels.filter((x) => x !== k),
                              })
                            }
                          />
                          {k}
                        </label>
                      ))}
                    </span>
                  </Field>
                  <button
                    disabled={busy || !edit.id || !edit.name}
                    onClick={() =>
                      run(async () => {
                        await rpc(target, "profile.saveCustom", {
                          id: edit.id,
                          manifest: {
                            id: edit.id,
                            name: edit.name,
                            version: "1.0.0",
                            description: "",
                            icon: edit.icon,
                            workspaceDefaults: { defaultPanels: edit.panels },
                            environment: { showPicker: edit.env },
                          },
                          instructionsMarkdown: edit.instructions,
                        });
                        setEdit(null);
                        setTick((x) => x + 1);
                        onReload();
                      })
                    }
                  >
                    {t("保存场景", "Save profile")}
                  </button>
                </div>
              )}
              <ErrorLine>{profileResult.error}</ErrorLine>
            </>
          )}
          {section === "security" && (
            <>
              <Row
                name={t("新任务默认权限", "Default task permissions")}
                info={t(
                  "只读仅允许查看。工作区权限允许项目内修改。完全权限可改动项目外文件。单次批准仅授权当次操作。",
                  "Read only allows inspection. Workspace access allows project edits. Full access can change files outside the project. One-time approval applies to that action.",
                )}
              >
                {options("permissionMode", [
                  ["read_only", t("只读", "Read only")],
                  ["workspace_auto", t("工作区内执行", "Workspace access")],
                  ["full_access", t("完全权限", "Full access")],
                ])}
              </Row>
              <Row
                name={t("安装和删除保护", "Install and deletion protection")}
                info={t(
                  "开启后会请求批准依赖安装和删除。关闭后助理仍可能要求确认安装、提权或目录不明的命令。",
                  "Request approval for installs and deletions. With this off, the provider can still require approval for installation, elevation or ambiguous directories.",
                )}
              >
                <Toggle
                  label="Install/delete protection"
                  value={selectedSettings?.protectInstallDelete ?? true}
                  disabled={busy || !selectedSettings}
                  onChange={(v) => update("protectInstallDelete", v)}
                />
              </Row>
              <Row
                name={t("保护目录", "Protected folders")}
                info={t(
                  "在任务文件面板中设置助理的写入限制。手动终端使用你的系统权限。",
                  "Manage agent write protection in the task file panel. The manual terminal uses your system permissions.",
                )}
              />
              <section className="route-summary">
                <strong>
                  {t("执行边界", "Execution boundaries")} ·{" "}
                  {hosts.find((h) => h.id === target)?.label || target}
                </strong>
                <span>
                  {t("并行工作副本", "Parallel working copies")} ·{" "}
                  {boundaryProbe.value?.capabilities?.parallelGroups === true
                    ? t(
                        "支持任务组；实际卷与执行工具将在启动成员时验证",
                        "Groups supported; actual volume and provider are checked at member startup",
                      )
                    : t(
                        "待验证或此执行机不可用",
                        "Unverified or unavailable on this host",
                      )}
                </span>
                <span>
                  {t(
                    "网络与系统权限取决于执行机和助理工具，手工终端使用系统账户权限。",
                    "Network access and system permissions depend on the host and native provider. The manual terminal uses your system account.",
                  )}
                </span>
                <ErrorLine>{boundaryProbe.error}</ErrorLine>
              </section>
              <ErrorLine>{security.error}</ErrorLine>
              {task && target === host && (
                <>
                  <code>{task.cwd}</code>
                  {locks.value?.protectedPaths.map((p) => (
                    <div className="setting-row" key={p}>
                      <code>{p}</code>
                      <button
                        disabled={busy || task.readOnly}
                        onClick={() =>
                          run(async () => {
                            await rpc(host, "fs.setProtectedPaths", {
                              taskId: task.id,
                              protectedPaths: locks.value.protectedPaths.filter(
                                (x) => x !== p,
                              ),
                            });
                            setTick((v) => v + 1);
                          })
                        }
                      >
                        {t("解除保护", "Remove lock")}
                      </button>
                    </div>
                  ))}
                  <ErrorLine>{locks.error}</ErrorLine>
                </>
              )}
            </>
          )}
          <ErrorLine>{error}</ErrorLine>
        </div>
      </div>
    </Modal>
  );
}
