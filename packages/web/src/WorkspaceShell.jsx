import { QuotaStrip } from "./QuotaStrip";
import React, { lazy, memo, Suspense, useEffect, useId, useRef } from "react";
import {
  Archive, ChevronDown, ChevronRight, FolderPlus, MessageSquare,
  Monitor, MoreHorizontal, PanelLeft, PanelRight, Plus, Search, Settings2, SquareTerminal, X,
} from "lucide-react";
import { GlintMark, IconButton, providerName, Select, shortcutLabel, statusName, useT } from "./shared";

const Terminal = lazy(() => import("./Terminal"));
export const agentIds = ["codex", "antigravity", "opencode"];

export function agentLabel(id) {
  return id === "opencode" ? "OpenCode Free" : providerName(id);
}

export function taskState(row) {
  if (!row) return "";
  if (["needs_you", "failed", "working", "done_unread"].includes(row.attentionState))
    return row.attentionState;
  if (["paused_approval", "waiting_approval", "needs_approval", "needs_input", "waiting_input"].includes(row.status))
    return "needs_you";
  if (["failed", "delivery_uncertain", "status_uncertain"].includes(row.status)) return "failed";
  if (["working", "running", "starting", "stopping"].includes(row.status)) return "working";
  return "";
}

function projectState(rows) {
  return ["needs_you", "failed", "working", "done_unread"].find((state) =>
    rows.some((row) => taskState(row) === state));
}

function ProjectRow({ project, open, toggle, create, onArchive, children }) {
  const t = useT();
  const state = projectState(project.statusTasks || project.tasks);
  return (
    <div className="project-group" data-scratch-group={project.scratch || undefined}>
      <div className="project-line">
        <button aria-expanded={open} aria-label={project.label}
          aria-description={state ? statusName(state, t) : undefined}
          title={project.path || project.label} onClick={toggle}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className="project-glyph" data-color={project.color} aria-hidden="true">
            {project.scratch ? <MessageSquare size={12} /> : Array.from(project.label)[0]?.toUpperCase()}
          </span>
          <span className="project-label">{project.label}</span>
          {state && <i aria-hidden="true" className={"state-dot " + state} title={statusName(state, t)} />}
        </button>
        {create && <IconButton icon={Plus} label={t("新建会话", "New chat") + " · " + project.label} onClick={create} />}
        {onArchive && <IconButton icon={Archive} label={t("归档项目", "Archive project") + " · " + project.label} onClick={onArchive} />}
      </div>
      {open && <div className="project-tasks">{children}</div>}
    </div>
  );
}

export const Sidebar = memo(function Sidebar({ collapse, create, search, projectRows, scratch, openProjects, toggleProject,
  newInProject, renderRows, archiveProject, more, addProject, archive, settings, providers, hosts = [], host, onSwitchHost, hostLabel, connected, replay, resize }) {
  const t = useT();
  const renderProject = (project) => (
    <ProjectRow key={project.key} project={project} open={openProjects.has(project.key)}
      toggle={() => toggleProject(project.key)}
      create={!replay ? () => newInProject(project.hostId, project.path) : null}
      onArchive={!replay && project.info ? () => archiveProject(project) : null}>
      {renderRows(project.tasks, true)}
      {!project.tasks.length && <small>{t("暂无会话", "No chats yet")}</small>}
    </ProjectRow>
  );
  return (
    <aside className="sidebar">
      <div className="brand">
        <GlintMark /><span>Glint</span>
        <IconButton label={t("收起侧栏", "Hide sidebar")} icon={PanelLeft} onClick={collapse} />
      </div>
      <div className="sidebar-commands">
        <button className="new-task" aria-label={t("新建会话", "New chat")} disabled={!!replay} onClick={create}>
          <Plus size={16} />{t("新建会话", "New chat")}<kbd>{shortcutLabel("N")}</kbd>
        </button>
        <button className="search-link" aria-label={t("搜索", "Search")} onClick={search}>
          <Search size={15} />{t("搜索", "Search")}<kbd>{shortcutLabel("K")}</kbd>
        </button>
      </div>
      <div className="inbox-body">
        {renderProject(scratch)}
        {projectRows.length > 0 && <section className="projects-group">
          <h4 className="group-label">{t("项目", "Projects")}</h4>
          {projectRows.map(renderProject)}
          {more && <button className="link more-projects" onClick={more}>{t("更多项目", "More projects")}</button>}
        </section>}
      </div>
      <div className="sidebar-foot">
        <QuotaStrip key={host} host={host} providers={providers} connected={connected} replay={replay}
          onSettings={() => settings("providers")} />
        <div className="sidebar-tools">
          <IconButton icon={FolderPlus} disabled={!!replay} label={t("添加项目", "Add project")} onClick={addProject} />
          <IconButton icon={Monitor} label={t("工作主机", "Hosts")} onClick={() => settings("hosts")} />
          <IconButton icon={Archive} label={t("已归档任务", "Archived tasks")} onClick={archive} />
          <IconButton icon={Settings2} label={t("设置", "Settings") + " · " + shortcutLabel(",")} onClick={() => settings("general")} />
          {!replay && hosts.length > 1 && onSwitchHost ? (
            <label className="sidebar-host sidebar-host-select" title={t("切换执行主机", "Switch host") + " · " + hostLabel}>
              <i className={"state-dot " + (connected ? "connected" : "")} />
              <span className="sidebar-host-name">{hostLabel}</span>
              <ChevronDown size={11} aria-hidden />
              <Select label={t("切换执行主机", "Switch host")} value={host} onChange={onSwitchHost}>
                {hosts.map((item) => (
                  <option key={item.id} value={item.id}>{item.label || item.id}</option>
                ))}
              </Select>
            </label>
          ) : (
            <button type="button" className="sidebar-host sidebar-host-btn" title={hostLabel} onClick={() => settings("hosts")}>
              <i className={"state-dot " + (connected ? "connected" : "")} />
              <span className="sidebar-host-name">{hostLabel}</span>
            </button>
          )}
        </div>
      </div>
      <div className="side-grip" role="separator" aria-orientation="vertical" aria-label={t("调整侧栏宽度", "Resize sidebar")} onPointerDown={resize} />
    </aside>
  );
});

export const WorkspaceBar = memo(function WorkspaceBar({ hostLabel, projectLabel, path, hostControl, before, tabs, activeTab,
  selectTab, closeTab, panelOpen, togglePanel, terminalOpen, toggleTerminal, canCreate, canTerminal, newChat, newWorktree, terminalTab,
  actions, onRename }) {
  const t = useT();
  const addId = useId(), actionsId = useId(), addMenu = useRef(null), actionsMenu = useRef(null);
  const tabRail = useRef(null);
  useEffect(() => {
    tabRail.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);
  function selectAction(action, element = addMenu) {
    return () => {
      element.current?.hidePopover();
      action();
    };
  }
  const singleEmptyDraft = tabs.length === 1 && !tabs[0].taskId && !tabs[0].terminal;
  return <header className="topbar workspace-bar">
    {before}
    <div className="breadcrumbs" title={path}>
      {hostControl || <span className="workspace-host">{hostLabel}</span>}
      <ChevronRight size={12} aria-hidden />
      <b>{projectLabel}</b>
    </div>
    <div ref={tabRail} className="workspace-tabs" aria-label={t("工作区标签页", "Workspace tabs")}>
      {tabs.map((item) => {
        const closable = !singleEmptyDraft;
        return (
          <div
            className="workspace-tab"
            data-active={activeTab === item.id}
            key={item.id}
            onAuxClick={(e) => {
              if (e.button === 1 && closable) {
                e.preventDefault();
                closeTab(item);
              }
            }}
          >
            <button type="button" aria-current={activeTab === item.id ? "page" : undefined}
              onClick={() => selectTab(item)} title={item.label} className="workspace-tab-title">
              {item.terminal ? <SquareTerminal size={14} /> : item.state ? <span className={"state-dot " + item.state} /> : null}
              <span>{item.label}</span>
            </button>
            {closable && <IconButton icon={X} label={t("关闭标签页", "Close tab") + " · " + item.label}
              onClick={() => closeTab(item)} />}
          </div>
        );
      })}
    </div>
    {(canCreate || canTerminal) && <>
      <IconButton icon={Plus} label={t("添加标签页", "Add tab")} popoverTarget={addId} style={{ anchorName: "--glint-add-tab" }} />
      <div ref={addMenu} id={addId} className="workspace-menu workspace-menu-add" popover="auto" aria-label={t("添加标签页", "Add tab")}>
        {canCreate && <button onClick={selectAction(newChat)}><MessageSquare size={14} />{t("新建会话", "New chat")}</button>}
        {newWorktree && <button onClick={selectAction(newWorktree)}><FolderPlus size={14} />{t("新建独立 Git 工作树", "New Git worktree")}</button>}
        {canTerminal && <button onClick={selectAction(terminalTab)}><SquareTerminal size={14} />{t("打开终端标签页", "Open terminal tab")}</button>}
      </div>
    </>}
    <div className="workspace-tools">
      {canTerminal && toggleTerminal && (
        <IconButton active={terminalOpen} icon={SquareTerminal} label={t("终端", "Terminal") + " · " + shortcutLabel("J")}
          onClick={toggleTerminal} />
      )}
      <IconButton active={panelOpen} icon={PanelRight} label={t("文件与改动", "Files and changes") + " · " + shortcutLabel("E")}
        onClick={togglePanel} />
      <IconButton icon={MoreHorizontal} label={t("更多会话操作", "More chat actions")} popoverTarget={actionsId} style={{ anchorName: "--glint-more-actions" }} />
      <div ref={actionsMenu} id={actionsId} className="workspace-menu workspace-menu-actions" popover="auto" aria-label={t("更多会话操作", "More chat actions")}>
        {onRename && <button onClick={selectAction(onRename, actionsMenu)}>{t("重命名会话", "Rename chat")}</button>}
        {actions?.((action) => selectAction(action, actionsMenu))}
      </div>
    </div>
  </header>;
});

export function TerminalArea({ context, drawer, height, onResize, onClose }) {
  const t = useT();
  const sectionRef = useRef(null);
  if (!context) return null;
  function resize(event) {
    const target = event.currentTarget;
    const start = event.clientY;
    let latest = height;
    target.setPointerCapture(event.pointerId);
    const move = (e) => {
      latest = Math.round(Math.max(130, Math.min(window.innerHeight * 0.62, height + start - e.clientY)));
      if (sectionRef.current) sectionRef.current.style.height = latest + "px";
    };
    const end = () => {
      target.onpointermove = null;
      target.onpointerup = null;
      target.onpointercancel = null;
      target.onlostpointercapture = null;
      onResize(latest);
    };
    target.onpointermove = move;
    target.onpointerup = end;
    target.onpointercancel = end;
    target.onlostpointercapture = end;
  }
  return <section ref={sectionRef} className={"terminal-area " + (drawer ? "terminal-drawer" : "terminal-tab")}
    style={drawer ? { height } : undefined} aria-label={t("终端", "Terminal")}>
    {drawer && <div className="terminal-grip" role="separator" aria-orientation="horizontal" aria-label={t("调整终端高度", "Resize terminal")} onPointerDown={resize} />}
    <header><SquareTerminal size={14} /><span>{t("终端", "Terminal")}</span>
      {context.cwd && <code title={context.cwd}>{context.cwd}</code>}
      {drawer && <IconButton icon={X} label={t("隐藏终端", "Hide terminal")} onClick={onClose} />}
    </header>
    <SurfaceBoundary key={JSON.stringify([context.host, context.taskId, context.cwd])}>
      <Suspense fallback={null}>
        <Terminal {...context} />
      </Suspense>
    </SurfaceBoundary>
  </section>;
}

class SectionBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="section-error" role="alert">
      <span>{this.props.message}</span>
      <button onClick={() => { this.setState({ failed: false }); this.props.retry?.(); }}>{this.props.retryLabel}</button>
    </div>;
  }
}

export function SurfaceBoundary({ children, retry }) {
  const t = useT();
  return <SectionBoundary retry={retry} retryLabel={t("重试", "Try again")}
    message={t("无法显示此区域。", "This area could not be displayed.")}>{children}</SectionBoundary>;
}
