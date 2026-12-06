<p align="center"><img src="./build/mark.svg" width="80" height="80" alt="Glint logo"></p>

# Glint

**A desktop workspace for handing one task across coding agents without losing its files or decisions.**

English · [简体中文](./README.zh-CN.md)

[Download](https://github.com/pf-f/glint/releases/latest) · [Try the offline demo](#try-the-offline-demo) · [Develop Glint](./CONTRIBUTING.md)

![Glint workspace with the folder picker and task composer](./docs/images/workspace.png)

Ask one agent to inspect the inputs, another to make a change, and the first to review the result. Glint keeps the conversation, handoff notes, and files together. Preview what the next agent will receive; when you switch back, Glint resumes that agent's last compatible session by default.

## Get started

1. Download the desktop app from [GitHub Releases](https://github.com/pf-f/glint/releases/latest). Use the DMG for an Apple Silicon Mac or the preview installer for Windows x64. Consult the release notes for the exact build and known issues.
2. For real work, install and sign in to Codex, Antigravity, or OpenCode on the machine that will run the task. Check the CLI and model in **Settings → Assistants & Models**. The offline demo needs none of these.
3. Select a working folder or Git repository and send a message. If you enter a path by hand, check the resolved folder before confirming. You can also start a chat without a project; each such chat has a separate folder.

## Try the offline demo

Open **Glint → Open handoff example** and select the duplicate-order task. It's a read-only example that works offline, with no account or model call.

| Step | What to check |
| --- | --- |
| Read the input | `input.csv` has four rows: S01, S02, S02, S03. |
| Hand off the count | `counts.tsv` shows counts of 1, 2, and 1. |
| Review the result | `report.md` identifies the duplicate in rows 2 and 3. |

To repeat it with your own agents, put a small CSV in an empty folder, ask the first agent to inspect it, and wait for a reply. Switch agents and check the handoff preview before sending. Switch back to review the result in the first agent's session. To change only the model, use the selector next to the composer; it applies to the next message.

## Ways to work

- **Handoff and resume:** Work in one folder, reference files, review changes, approve actions, or explicitly start a fresh agent session.
- **Parallel review:** Give agents the same fixed materials and bring selected feedback back to the main task.
- **Independent edits:** Give each agent a working copy so you can compare, adopt, or revert changes. For Git projects you can also create separate worktrees for longer-running tasks.
- **SSH execution:** Select an SSH host to run commands and file operations there. Linux can be used as an execution host; that does not imply a packaged Linux desktop app.

## Data and permissions

Task records are stored on the execution machine. The selected agent receives the prompt and relevant context as you send it. Your provider manages accounts, models, and usage. Review referenced files and conversation excerpts before a handoff.

Protected runs rely on the execution machine's operating-system controls. Glint blocks the run when its protection checks fail. A working copy or Git worktree is useful for organizing trusted work, but it does not prevent a process from accessing other folders. Strict mode may fail to start an agent on some setups, including Windows with certain proxy and provider configurations.

## Build from source

Install Git, Node.js 24, and pnpm 11.25.0. The first dependency and desktop runtime downloads require internet access.

```sh
git clone https://github.com/pf-f/glint.git
cd glint
pnpm install --frozen-lockfile
pnpm dev
```

See the [contribution guide](./CONTRIBUTING.md) for development and tests. Glint is licensed under [Apache License 2.0](./LICENSE).
