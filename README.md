<p align="center"><img src="./build/mark.svg" width="80" height="80" alt="Glint logo"></p>

# Glint

**A desktop workspace for handing one task across coding agents without losing its files or decisions.**

English · [简体中文](./README.zh-CN.md)

[Download](https://github.com/pf-f/glint/releases/latest) · [Try the offline demo](#try-the-offline-demo) · [Develop Glint](./CONTRIBUTING.md)

![Glint workspace with the folder picker and task composer](./docs/images/workspace.png)

Ask Codex to inspect the inputs, switch to Antigravity to make a change, and ask OpenCode for a second opinion. Glint keeps the conversation, files, and changes in one task. When you switch back, it resumes the previous compatible native session when available.

## Get started

1. On an Apple Silicon Mac, download the [v1.7.3 DMG](https://github.com/pf-f/glint/releases/tag/v1.7.3). The app uses an ad hoc signature and has not been notarized by Apple. Windows testing is still pending for this version. The previous Windows x64 installer is available in [v1.7.2](https://github.com/pf-f/glint/releases/tag/v1.7.2).
2. Install the agents you need on the execution host. In **Settings → Agents & models**, check the CLI and models. Glint uses existing native sign-ins. OpenCode runs only on verified free upstreams. The offline demo needs no account.
3. Select a working folder or Git repository and send a message. If you enter a path by hand, check the resolved folder before confirming. You can also start a chat without a project; each such chat has a separate folder.

## Try the offline demo

Open **Glint → Open handoff example** and select the duplicate-order task. It's a read-only example that works offline, with no account or model call.

| Step | What to check |
| --- | --- |
| Read the input | `input.csv` has four rows: S01, S02, S02, S03. |
| Hand off the count | `counts.tsv` shows counts of 1, 2, and 1. |
| Review the result | `report.md` identifies the duplicate in rows 2 and 3. |

To repeat the example, drop a small CSV into the composer. After the first reply, choose another agent and model below the input, check which files will go with the conversation, and send your question. Switch back to the first agent to check the result.

## Ways to work

- **Analyze a table in chat.** Type `/research` to try sample data or paste a CSV or TSV. When an agent returns a supported chart or table, you can ask for changes and check group summaries against the original data.
- **Switch agents** in the composer. The next message carries a bounded history that prioritizes the initial request, important answers, and recent progress. Use `/handoff` to edit the material yourself.
- **Resume reading.** When you return to a chat tab in the same window, Glint tries to restore the message you were reading. If you close an unsent new chat by mistake, select Undo before the notification disappears to recover your draft.
- **Get a second opinion** by clicking Review under a reply or typing `/review`. The default selection includes the question and reply as text. You can add one short text file or image before previewing. If the first request never reached the reviewer, select **Choose another reviewer** when available. Preview the original material and instructions again before confirming the new request. If the reviewer overlooks something, check the original and ask one follow-up. Adopting a review saves it in the original chat. Quoting it fills an editable draft. For conversation reviews, expand Review source to check the model, event ID and material digest. Select Insert full source to replace the short attribution with the model, round, event ID and first 12 characters of the digest.
- **Fork or work in parallel.** Fork a message into another tab to explore a different direction in the same project folder. For concurrent edits, use a separate Git worktree or working copies where you can compare, adopt, and undo changes.
- **Continue in a native client** when supported, then return to Glint after the native turn ends. When using SSH, commands and file operations run on the selected host. Linux is supported as an execution host.

## Data and permissions

Task records stay on the execution machine. When switching agents or forking, uploads from the most recent delivered message are selected by default. Earlier uploads are opt-in. Deselecting a file stops its original bytes from being forwarded this time. Related information may remain in quoted messages, native sessions, or shared folders.

Regular messages accept up to 32 files, 50 MiB each and 100 MiB combined. Documents and larger text files are stored on the execution machine for the agent to read with its existing tools and permissions. Uploads expire after 30 days of inactivity. Inline content in sent messages remains in the task record. For a selected-message review, you can manually attach one UTF-8 text file up to 128 KiB or one PNG, JPEG, WebP, or GIF up to 6 MiB.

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
