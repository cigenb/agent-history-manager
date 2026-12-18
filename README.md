# Agent History Manager

English | [简体中文](README.zh-CN.md)

A Windows desktop app for the local conversation history of three coding agents: [Claude Code](https://code.claude.com), [Codex](https://openai.com/codex), and [Antigravity](https://antigravity.google). It lists conversations by project, shows and searches them, manages Claude Code project memories, and deletes conversations together with the data they leave behind.

Browsing and searching use local conversation data. See [What it reads and writes](#what-it-reads-and-writes) for details on changes to files and backups.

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
| Delete | Files to the Recycle Bin, shared input history updated after backup | Permanently, through Codex; files to the Recycle Bin | Permanently, through `agy`; folders to the Recycle Bin |
| Project memories | Yes | — | — |

## Delete Claude Code conversations

The delete dialog groups the transcript, subagent and tool output, `/rewind` backups, temporary workspaces and eligible input history entries by category and shows their sizes.

- Expand any category to see every file and folder it contains.
- Uncheck the categories you want to keep.
- Selected files and folders go to the Recycle Bin. Entries in the shared input history are handled separately.
- When no Claude Code session is open, you can also remove the conversation’s prompts from `~/.claude/history.jsonl`. The app backs up the original to `claude-backups` in its data folder, then rewrites the file in place. Cached pastes used only by the removed entries go to the Recycle Bin.
- Project memories are offered only when deleting a project. Projects in the same Git repository can share a memory folder. The app keeps it if another listed project uses it.

Deleting a conversation covers all its versions, including copies created on resume or rewind. A conversation split off with `/branch` is listed separately, and deleting it or the original leaves the other in place. Deleting a project covers its conversations even if the sidebar filter hides some of them. Conversations open in Claude Code cannot be deleted or renamed.

![Delete dialog listing related data by category](docs/screenshots/delete.png)

## Delete Codex conversations

Codex conversations are grouped by Desktop project. To continue a conversation, open it in Codex Desktop. The delete dialog lets you select conversation records, generated images and projectless working folders separately.

- **Conversation records** are permanently deleted by the Codex app-server using `thread/delete`. This includes subagent threads. The app requests deletion of review threads separately once the first batch succeeds.
- **Desktop state and history**. The app reads `~/.codex/.codex-global-state.sqlite`, falling back to `.codex-global-state.json` when the database is absent. When you delete conversation records, it removes entries for deleted threads from the SQLite state, any existing `.codex-global-state.json` and `.codex-global-state.json.bak` files, `session_index.jsonl` and `history.jsonl`. It backs up each file it changes to `codex-backups` in the app’s data folder before replacing it.
- **Generated images** (`~/.codex/generated_images/<id>`) and **projectless working folders** go to the Recycle Bin when selected. A folder is eligible only if no indexed thread outside this operation uses it or a subfolder. Selecting only working folders keeps the conversations and moves the entire folders, including their outputs, to the Recycle Bin. Project folders are never removed.

Quit Codex Desktop completely before deleting: it keeps its state in memory and writes it back, so deletion is refused while it is running.

**Check Codex leftovers** (see [Leftover check](#leftover-check)) lists unindexed rollout files, orphaned review threads, obsolete Desktop entries for local conversations, unused projectless working folders and leftover generated images. Working folders without an output mapping under dated directories appear separately and start unchecked. You can inspect the listed paths and uncheck categories. Log entries without a rollout file are left in place.

## Delete Antigravity conversations

Antigravity keeps one data folder per app under `~/.gemini`: `antigravity` for Desktop, `antigravity-cli` for the `agy` CLI, and any other name a program passes to the CLI. Desktop conversations are grouped by Antigravity project, as in Desktop's sidebar. Conversations in a data folder other than those two were started by a program that scripts the CLI; they are listed under **Temporary & scripted only**. Subagent conversations are listed in the right panel of the conversation that started them. Conversations are continued in Antigravity, not from here.

Deleting a conversation or project requires deleting the conversation records. You can keep the artifact folders or Desktop UI state by unchecking those categories.

- **Conversation records**: deleted by Antigravity's own CLI (`agy conversations clean`), including the conversation's subagent conversations and its index entries. This is permanent.
- **Artifacts, uploads and tool output** (`brain/<id>` in the data folder): moved to the Recycle Bin, once the CLI has removed the conversation.
- **Desktop UI state entries**: Antigravity Desktop keeps the pane layout, side-pane state and document comments per conversation in `%APPDATA%\Antigravity\app_storage.json`. The entries of the deleted conversations are removed; the file is backed up first to `agy-backups` in the app's data folder.

A conversation's `worktrees/<id>` folder is left in place when it has content: it is a git worktree of your repository.

Quit Antigravity Desktop completely before deleting Desktop conversations: it keeps the conversation index in memory and writes it back, so deletion is refused while it is running. A conversation the agent is working on cannot be deleted.

**Check Antigravity leftovers** (see [Leftover check](#leftover-check)) lists subagent conversations whose parent is gone, artifact folders, annotations, chapter titles and lock files whose conversation no longer exists, and obsolete Desktop UI state entries.

## Leftover check

The broom button in the title bar checks the selected source. Expand a category to review its paths and open their folders in File Explorer. Uncheck categories you want to keep.

For Claude Code, the check includes empty session files and orphaned subagent output, `/rewind` backups, session environments, task lists, debug logs and temporary workspaces. In project folders without session files, only orphaned entries named with a session UUID and eligible `memory/` folders are considered. Other files stay in place. Project memories start unchecked.

When no Claude Code session is open, the check also offers to remove prompts from deleted sessions, unchecked by default. The [input history backup rules](#delete-claude-code-conversations) apply. See [Codex](#delete-codex-conversations) and [Antigravity](#delete-antigravity-conversations) for their cleanup rules.

## Manage Claude Code project memories

Claude Code keeps per-project memories as Markdown files in `~/.claude/projects/<project>/memory/`, indexed by `MEMORY.md`. The memory panel shows them:

- The index, plus every memory grouped by type (user, feedback, project, reference).
- Memories missing from the index, and index links pointing to files that no longer exist.
- A link to the source conversation when the memory records its ID and the conversation is still listed.
- **Delete** removes an index list entry that links only to the deleted memory. Elsewhere, matching references are struck through and marked as deleted.
- **Backups**: every deletion is backed up, with the original versions of every file it changed, and can be restored in one click. If those files changed again afterwards, you are asked before they are overwritten.
- Reference updates match local memory links; links to websites or other folders and code examples are kept. Deletion and restoration do not follow symbolic links or junctions.

![Memory panel](docs/screenshots/memory.png)

## Read conversations next to your terminal

Conversations refresh as the agents write them, and Claude Code conversations that are open are marked. You can keep a small terminal window for typing and read the conversation here:

- The conversation shows prompts, Markdown replies, supported commands and context compaction markers. Codex can display pasted PNG, JPEG, GIF and WebP images up to 8 MiB if the file still exists. Commentary between tool calls is folded. Tool output and thinking are hidden. When the agent continues on its own, each reply stays separate.
- **File paths** open in File Explorer. `Ctrl`+click opens a file in its default app, except for executable types such as scripts and shortcuts. A missing path opens its nearest existing parent folder. Prompts recognize absolute drive paths. In replies, explicit Markdown links can resolve relative to the conversation’s working folder. Relative paths and file names in inline code need a match in the conversation’s file activity.
- **Markdown edits** made by Claude Code or Antigravity appear as diff cards. **Preview** opens the file's current content in the right panel with the changed lines highlighted.
- **Subagents and MCP calls** are listed in the right panel with their status. Click a subagent to read its own conversation.
- Claude Code records with commands or replies but no prompt appear under **Temporary & scripted only**, where they can be viewed, searched, and deleted. Indexed Codex conversations remain listed even before their first prompt or reply.
- **Open in terminal** (Claude Code) opens a Windows Terminal tab in the project folder: on a conversation it resumes it, on a project it starts a new conversation.

## Search

Search covers titles, prompts and replies in the selected source and follows the sidebar filter. A content match opens at the matching message and highlights the search terms. A title-only match opens the conversation at its usual reading position.

![Search results and a subagent conversation](docs/screenshots/search-subagent.png)

## What it reads and writes

These actions write files on your computer.

- **Renaming** a Claude Code conversation appends a `custom-title` record to its primary session file and updates `<id>/custom-title.json`.
- **Deleting conversations or projects** and **cleaning up leftovers** follow the rules for [Claude Code](#delete-claude-code-conversations), [Codex](#delete-codex-conversations) and [Antigravity](#delete-antigravity-conversations).
- **Deleting a memory** moves it into an app backup and updates references. **Restoring a backup** copies the memory and affected files back to their original locations, then removes that backup.
- **Exporting** writes a Markdown file to the location you choose. It includes the project path, session ID, prompts and final answers. Images are represented by placeholders.

Its own settings and caches (project order, window size, index caches, backups of the files it rewrites) stay in its data folder. It does not read login credentials and does not call any model API. The app itself makes no network requests; the `codex` and `agy` commands it runs to delete conversations may contact their services.

## Install

1. Download `Agent-History-Manager-<version>-win-x64.zip` from [Releases](https://github.com/cigenb/agent-history-manager/releases).
2. Extract it anywhere and run `Agent History Manager.exe`.

No installer is required. The app uses `data` next to the executable. If it cannot create or set that folder at startup, it uses `%APPDATA%\Agent History Manager`. Before removing the app folder, keep any backups you need. Data stored under `%APPDATA%` remains there.

Requires Windows 10 or 11. Default data folders are `%USERPROFILE%\.claude\projects`, `%USERPROFILE%\.codex` and `%USERPROFILE%\.gemini`. `CODEX_HOME` overrides the Codex folder. **Open in terminal** requires Windows Terminal (`wt.exe`), PowerShell 7 (`pwsh`) and `claude`. For Codex deletion, the app prefers the CLI bundled with Codex Desktop, then looks for an older Desktop CLI or `codex` on PATH. Antigravity deletion requires the `agy` CLI.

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
- Codex conversations do not track file activity for inline code, so only absolute paths in inline code are clickable. Explicit Markdown links such as `[guide](docs/guide.md)` can still use relative paths.

## Build from source

Use Node.js and pnpm from the repository root. Electron requires Node.js 22.12.0 or later. To run the tests, use a Node.js version with built-in TypeScript support, `module.registerHooks`, SQLite and Zstandard support.

```bash
pnpm install
pnpm exec install-electron   # Electron's binary is not downloaded during install
pnpm typecheck
pnpm test
pnpm dev                     # development mode
pnpm dist:dir                # unpacked build in release\win-unpacked
pnpm dist                    # zip in release\
```

After `pnpm dist:dir`, run `node scripts/make-demo-data.mjs --launch` to generate fictional Claude Code and Antigravity conversations and open the unpacked app with an isolated profile. The script recreates `.demo/` if it contains the `.demo-root` marker. Keep personal files out of that folder.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Anthropic, OpenAI, or Google.
