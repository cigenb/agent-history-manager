# Agent History Manager

English | [简体中文](README.zh-CN.md)

A Windows desktop app for the local conversation history of three coding agents: [Claude Code](https://code.claude.com), [Codex](https://openai.com/codex), and [Antigravity](https://antigravity.google). It lists conversations by project, shows and searches them, manages Claude Code project memories, and deletes conversations together with the data they leave behind.

It runs entirely on local files. The agents' data is only read, except when you rename or delete something yourself.

![Main window: a conversation with a Markdown edit previewed in the right panel](docs/screenshots/main.png)

## Sources

The switch at the top of the sidebar selects which history is listed.

| | Claude | Codex | Antigravity |
|---|---|---|---|
| Read from | `~/.claude/projects` | `~/.codex` (thread index, conversation history, Codex Desktop state) | `~/.gemini` (conversation databases of Antigravity Desktop and the `agy` CLI) |
| Grouped by | Start folder | Codex Desktop projects; projectless chats in one group | Antigravity projects; conversations outside projects in one group |
| Conversation view | Prompts and replies | Prompts and replies | Prompts and replies |
| Search | Titles and content | Titles and content | Titles and content |
| Open in terminal | `claude --resume <id>` | — | — |
| Delete | To the Recycle Bin | Permanently, through Codex; files to the Recycle Bin | Permanently, through `agy`; folders to the Recycle Bin |
| Project memories | Yes | — | — |

## Delete Claude Code conversations

Each Claude Code conversation leaves files in several places: the transcript, subagent and tool output, file backups for `/rewind`, a temporary workspace, its prompts in the input history (`~/.claude/history.jsonl`), and the project's memories. When you delete a conversation or a project, the app collects all of them and shows them grouped by category, with sizes:

- Expand any category to see every file and folder it contains.
- Uncheck the categories you want to keep.
- Everything checked goes to the Recycle Bin, so it can be restored.
- The input history is one file shared by all sessions. The deleted conversation's prompts are removed from it, after a backup to `claude-backups` in the app's data folder, and only while no Claude Code session is open.
- A project's memories belong to its git repository. They are offered when you delete a project, and kept while another listed project of the same repository uses them.

Copies of one conversation (created when a session is resumed, rewound, or forked) are deleted together. Conversations that are currently open in Claude Code cannot be deleted or renamed.

![Delete dialog listing related data by category](docs/screenshots/delete.png)

## Delete Codex conversations

Codex conversations are grouped by Codex Desktop project, with the titles Codex Desktop shows. They are continued in Codex Desktop, not from here. Deleting a conversation or a project removes:

- **Conversation records**: deleted by Codex itself (`thread/delete` of the Codex app-server bundled with Codex Desktop), including the conversation's subagent threads and the review threads Codex started for it. This is permanent.
- **Codex Desktop cache entries**: Codex Desktop keeps per-conversation entries (descriptions, workspace hints, output folders, sidebar order) in `~/.codex/.codex-global-state.json` and does not remove them for every deleted conversation. The app removes the entries of the deleted conversations from that file and from `session_index.jsonl` and `history.jsonl`. Each changed file is backed up first to `codex-backups` in the app's data folder.
- **Generated images** (`~/.codex/generated_images/<id>`) and the **working folder of a projectless chat** (the folder Codex Desktop created for it, outputs included): moved to the Recycle Bin. A working folder is only removed when no other conversation works in it. The working folder of a conversation in a project is never removed.

Quit Codex Desktop completely before deleting: it keeps its state in memory and writes it back, so deletion is refused while it is running.

**Check Codex leftovers** (see [Leftover check](#leftover-check)) lists what conversations no longer in the list left behind, grouped like the delete dialog: rollout files Codex no longer indexes, Codex Desktop cache entries of deleted conversations, review threads of deleted conversations, working folders of projectless chats that no conversation uses any more, and generated images of deleted conversations. A dated folder that no Codex Desktop record ties to a conversation is listed separately and starts unchecked. Expand a category to see each path and open it in File Explorer; uncheck what you want to keep. Only entries with evidence of a deleted local conversation are cleaned. Log rows of conversations that have no rollout file are not touched.

## Delete Antigravity conversations

Antigravity keeps one data folder per app under `~/.gemini`: `antigravity` for Desktop, `antigravity-cli` for the `agy` CLI, and any other name a program passes to the CLI. Desktop conversations are grouped by Antigravity project, as in Desktop's sidebar. Conversations in a data folder other than those two were started by a program that scripts the CLI; they are listed under **Temporary & scripted only**. Subagent conversations are listed in the right panel of the conversation that started them. Conversations are continued in Antigravity, not from here.

Deleting a conversation or a project removes:

- **Conversation records**: deleted by Antigravity's own CLI (`agy conversations clean`), including the conversation's subagent conversations and its index entries. This is permanent.
- **Artifacts, uploads and tool output** (`brain/<id>` in the data folder): moved to the Recycle Bin, once the CLI has removed the conversation.
- **Desktop UI state entries**: Antigravity Desktop keeps the pane layout, side-pane state and document comments per conversation in `%APPDATA%\Antigravity\app_storage.json`. The entries of the deleted conversations are removed; the file is backed up first to `agy-backups` in the app's data folder.

A conversation's `worktrees/<id>` folder is left in place when it has content: it is a git worktree of your repository.

Quit Antigravity Desktop completely before deleting Desktop conversations: it keeps the conversation index in memory and writes it back, so deletion is refused while it is running. A conversation the agent is working on cannot be deleted.

**Check Antigravity leftovers** (see [Leftover check](#leftover-check)) lists subagent conversations whose parent is gone, artifact folders, annotations and lock files whose conversation no longer exists, and Desktop UI state entries of conversations that no longer exist.

## Leftover check

The broom button in the title bar checks the selected history for files the list doesn't account for, and shows them in the same dialog as deletion: grouped by category, each path openable in File Explorer, each category optional. For Claude Code these are sessions without a prompt or a reply, subagent output, `/rewind` backups, session environments and temporary workspaces of sessions that no longer exist, and project folders without sessions; memories found there start unchecked. While no Claude Code session is open, prompts of deleted sessions in the input history are listed too, unchecked at first. Files go to the Recycle Bin. Codex and Antigravity are described above.

## Manage Claude Code project memories

Claude Code keeps per-project memories as Markdown files in `~/.claude/projects/<project>/memory/`, indexed by `MEMORY.md`. The memory panel shows them:

- The index, plus every memory grouped by type (user, feedback, project, reference).
- Memories missing from the index, and index links pointing to files that no longer exist.
- A link to the conversation that wrote each memory.
- **Delete**: links to the memory in other memory files are struck through and marked as deleted rather than left broken, so Claude can tell it was removed on purpose.
- **Backups**: every deletion is backed up, with the original versions of every file it changed, and can be restored in one click. If those files changed again afterwards, you are asked before they are overwritten.
- Reference updates match local memory links; links to websites or other folders and code examples are kept. Deletion and restoration do not follow symbolic links or junctions.

![Memory panel](docs/screenshots/memory.png)

## Read conversations next to your terminal

Conversations refresh as the agents write them, and Claude Code conversations that are open are marked. You can keep a small terminal window for typing and read the conversation here:

- Only prompts and replies are shown, with Markdown rendered. Codex attachments are shown as images when the pasted file still exists. Commentary written between tool calls is folded; tool calls, tool output, and thinking are left out. When the agent continues on its own (for example after a subagent reports back), each reply stays separate.
- **Paths** written in a conversation can be clicked: a click shows the file in File Explorer, `Ctrl`+click opens it. In replies this covers inline code: absolute paths, and relative paths or file names that match a file the conversation read or wrote. In prompts it covers absolute paths. A path that no longer exists opens its nearest existing parent folder.
- **Markdown edits** made by Claude Code or Antigravity appear as diff cards. **Preview** opens the file's current content in the right panel with the changed lines highlighted.
- **Subagents and MCP calls** are listed in the right panel with their status. Click a subagent to read its own conversation.
- Claude Code records with commands or replies but no prompt appear under **Temporary & scripted only**, where they can be viewed, searched, and deleted. Indexed Codex conversations remain listed even before their first prompt or reply.
- **Open in terminal** (Claude Code) opens a Windows Terminal tab in the project folder: on a conversation it resumes it, on a project it starts a new conversation.

## Search

One search box covers conversation titles and the text of prompts and replies in the selected history. Results open at the matching message with the search terms highlighted.

![Search results and a subagent conversation](docs/screenshots/search-subagent.png)

## What it reads and writes

It writes only when you:

- **Rename** a Claude Code conversation: appends a `custom-title` record to the session file, as `/rename` does.
- **Delete** a Claude Code conversation or project: moves the files you selected to the Recycle Bin.
- **Delete a memory**: moves the file into a backup in the app's own data folder and updates links to it in the other memory files. Restoring puts the files back.
- **Delete** Codex or Antigravity conversations: as described above.

Its own settings and caches (project order, window size, index caches, backups of the files it rewrites) stay in its data folder. It does not read login credentials and does not call any model API. The app itself makes no network requests; the `codex` and `agy` commands it runs to delete conversations may contact their services.

## Install

1. Download `Agent-History-Manager-<version>-win-x64.zip` from [Releases](https://github.com/cigenb/agent-history-manager/releases).
2. Extract it anywhere and run `Agent History Manager.exe`.

There is no installer. Settings are stored in a `data` folder next to the exe (or in `%APPDATA%\Agent History Manager` if that folder is not writable). To uninstall, delete the folder.

Requirements: Windows 10 or 11. Each history appears when its folder exists: `%USERPROFILE%\.claude\projects`, `%USERPROFILE%\.codex`, `%USERPROFILE%\.gemini`. Open in terminal needs Windows Terminal (`wt.exe`) and PowerShell 7 (`pwsh`). Deleting Codex conversations needs Codex Desktop installed; deleting Antigravity conversations needs the `agy` CLI.

## Other details

- English and Simplified Chinese UI; light and dark themes follow Windows.
- Shortcuts: `Ctrl+K` search, `Ctrl+F` find in the open conversation, `Ctrl+B` toggle the sidebar, `Ctrl+=` / `Ctrl+-` / `Ctrl+0` zoom.
- Conversations can be exported as Markdown.

## Limitations

- Windows only.
- Codex's databases, Codex Desktop's state file and Antigravity's conversation databases have no published format; a new Codex or Antigravity version can change them.
- ChatGPT conversations that Codex Desktop shows in its sidebar are stored in the cloud and are not listed. A Codex Desktop project whose conversations are all ChatGPT conversations, or that has none, does not appear.
- Antigravity conversations cannot be deleted without the `agy` CLI. A git worktree Antigravity created for a conversation is not removed with it.
- Subagent transcripts that Claude Code has already cleaned up cannot be opened; the subagent is still listed.
- For MCP tools, only whether a call returned is shown, not what the tool did.
- Only Markdown edits made with Claude Code's `Edit`, `MultiEdit`, or `Write`, or Antigravity's `edit_file` or `write_file`, are shown; changes made through shell commands are not captured.
- Relative paths in Codex conversations are not clickable; absolute ones are.

## Build from source

Requires Node.js and pnpm.

```bash
pnpm install
pnpm exec install-electron   # Electron's binary is not downloaded during install
pnpm dev                     # development mode
pnpm dist:dir                # unpacked build in release\win-unpacked
pnpm dist                    # zip in release\
pnpm test
```

`node scripts/make-demo-data.mjs --launch` generates fictional Claude Code sessions in `.demo\` and opens the built app on them. The screenshots above were taken this way.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Anthropic, OpenAI, or Google.
