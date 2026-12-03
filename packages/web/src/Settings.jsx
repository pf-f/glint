import ProfileExport from "./ProfileExport";
import ProviderSettings from "./ProviderSettings";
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
  async function testConnection() {
    await run(async () => {
      setId(null);
      setProbe(await rpc("local", "host.testSsh", connectionArgs()));
    });
  }
  async function saveProbeHost() {
    if (id) return id;
    const { host: saved } = await rpc("local", "host.save", connectionArgs());
    setId(saved.id);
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
                <div className="setting-row" key={h.id}>
                  <div>
                    <strong>{h.label}</strong>
                    <small>
                      {h.sshTarget || t("此设备", "This device")} ·{" "}
                      {statusName(h.status, t)}
                      {Number.isFinite(h.latencyMs) &&
                        " · " + h.latencyMs + " ms"}
                    </small>
                  </div>
                  {h.id !== "local" && (
                    <div className="actions">
                      <button
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            if (h.status === "connected")
                              await rpc("local", "host.disconnect", {
                                hostId: h.id,
                              });
                            else {
                              setId(h.id);
                              setProbe(
                                await rpc("local", "host.testSsh", {
                                  hostId: h.id,
                                }),
                              );
                            }
                            onReload();
                          })
                        }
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
                    onChange={(e) => {
                      setSshLabel(e.target.value);
                      setProbe(null);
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
                    onChange={(e) => {
                      setPort(e.target.value);
                      setProbe(null);
                    }}
                  />
                </Field>
              </div>
              <Field label="SSH">
                <input
                  value={ssh}
                  placeholder="user@host"
                  onChange={(e) => {
                    setSsh(e.target.value);
                    setProbe(null);
                  }}
                />
              </Field>
              <Field label={t("可选私钥路径", "Identity file (optional)")}>
                <input
                  value={hostKey}
                  onChange={(e) => {
                    setHostKey(e.target.value);
                    setProbe(null);
                  }}
                  placeholder="~/.ssh/…"
                />
              </Field>
              <button disabled={busy || !ssh.trim()} onClick={testConnection}>
                {t("测试连接", "Test connection")}
              </button>
              {probe && (
                <div className="settings-result">
                  {probe.remoteInfo && (
                    <pre>
                      {typeof probe.remoteInfo === "string"
                        ? probe.remoteInfo
                        : JSON.stringify(probe.remoteInfo, null, 2)}
                    </pre>
                  )}
                  {probe.bootstrapCommandPreview && (
                    <pre>{probe.bootstrapCommandPreview}</pre>
                  )}
                  <ErrorLine>{probe.error}</ErrorLine>
                  {!probe.reachable && window.glint?.openHostLogin && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          const r = await window.glint.openHostLogin(
                            await saveProbeHost(),
                          );
                          if (r?.command && !r.opened)
                            setProbe({ ...probe, error: r.command });
                        })
                      }
                    >
                      {t("在原生终端登录 SSH", "Open SSH sign-in in Terminal")}
                    </button>
                  )}
                  {probe.reachable && (
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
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
                  )}
                </div>
              )}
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
                    readOnly={task?.readOnly}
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
                    onClick={() =>
                      setEdit({
                        id: "",
                        name: (profileState.manifest?.name || "") + " copy",
                        instructions: profileState.instructionsMarkdown || "",
                        env: !!profileState.manifest?.environment?.showPicker,
                        icon: profileState.manifest?.icon || "layers",
                        panels: profileState.manifest?.workspaceDefaults
                          ?.defaultPanels || ["files", "preview"],
                      })
                    }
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
