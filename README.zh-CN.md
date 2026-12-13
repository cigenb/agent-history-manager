# Agent History Manager

[English](README.md) | 简体中文

在 Windows 上管理三种编程助手本机对话记录的桌面程序：[Claude Code](https://code.claude.com)、[Codex](https://openai.com/codex) 和 [Antigravity](https://antigravity.google)。按项目列出对话，查看和搜索对话内容，管理 Claude Code 项目记忆，删除对话时连同它留下的数据一起清理。

程序只处理本机文件。除非你主动重命名或删除，它只读取这些助手的数据，不做修改。

![主界面：对话，以及右侧栏里的 Markdown 改动预览](docs/screenshots/main.png)

## 来源

侧栏顶部的切换按钮决定列出哪一种记录。

| | Claude | Codex | Antigravity |
|---|---|---|---|
| 读取位置 | `~/.claude/projects` | `~/.codex`（线程索引、对话历史、Codex Desktop 状态） | `~/.gemini`（Antigravity Desktop 和 `agy` CLI 的对话数据库） |
| 分组 | 启动目录 | Codex Desktop 的项目；无项目对话归为一组 | Antigravity 的项目；项目之外的对话归为一组 |
| 查看对话 | 提问和回答 | 提问和回答 | 提问和回答 |
| 搜索 | 标题和正文 | 标题和正文 | 标题和正文 |
| 在终端中打开 | `claude --resume <id>` | — | — |
| 删除 | 移到回收站 | 由 Codex 永久删除，相关文件移到回收站 | 由 `agy` 永久删除，相关目录移到回收站 |
| 项目记忆 | 有 | — | — |

## 删除 Claude Code 对话

每个 Claude Code 对话会在好几个地方留下文件：对话记录、子代理和工具输出、`/rewind` 用的文件改动备份、临时工作区、输入历史（`~/.claude/history.jsonl`）里的提问，以及项目记忆。删除对话或项目时，程序会把这些都找出来，按类别列出，并显示大小：

- 每个类别都能展开，逐条查看里面的文件和目录。
- 不想删的类别取消勾选即可。
- 勾选的内容移到回收站，还能还原。
- 输入历史是所有会话共用的一个文件。被删对话的提问从里面去掉，改动前备份到程序数据目录的 `claude-backups`；只在没有任何 Claude Code 会话打开时才处理。
- 项目记忆属于项目所在的 git 仓库。删除项目时可以勾选；同一仓库还有其他项目在列表里时保留。

同一对话的多个副本（恢复、回退、分支时产生的会话文件）会一起删除。正在 Claude Code 里打开的对话不能删除或重命名。

![删除确认框：按类别列出关联数据](docs/screenshots/delete.png)

## 删除 Codex 对话

Codex 对话按 Codex Desktop 的项目分组，标题和 Codex Desktop 里显示的一致。接着聊要回到 Codex Desktop。删除对话或项目时会清理：

- **对话记录**：由 Codex 自己删除（Codex Desktop 自带的 app-server 的 `thread/delete`），对话的子代理线程和 Codex 为它开的审核线程一起删除。删除是永久的。
- **Codex Desktop 缓存条目**：Codex Desktop 在 `~/.codex/.codex-global-state.json` 里按对话保存描述、工作区、输出目录、侧栏顺序等条目，删除对话后不一定清掉。程序会从这个文件以及 `session_index.jsonl`、`history.jsonl` 里去掉被删对话的条目，改动前先把原文件备份到程序数据目录的 `codex-backups`。
- **生成的图片**（`~/.codex/generated_images/<id>`）和**无项目对话的工作目录**（Codex Desktop 为它建的文件夹，含输出）：移到回收站。只在没有其他对话在其中工作时才删；项目里的对话，工作目录就是项目本身，绝不删除。

删除前要完全退出 Codex Desktop：它把状态保存在内存里并会写回，运行时程序会拒绝删除。

**检查 Codex 残留**（见[残留检查](#残留检查)）列出已不在列表里的对话留下的东西，形式和删除确认框相同：Codex 已不再索引的对话记录文件、已删除对话在 Codex Desktop 缓存里的条目、已删除对话的审核线程、已没有对话使用的无项目工作目录，以及已删除对话的生成图片。Codex Desktop 的记录里没有任何一条能证明来源的日期目录单独列出，默认不勾选。每个类别都能展开查看具体路径并在资源管理器中打开，不想清理的取消勾选。只清理有证据表明属于已删除本地对话的条目；没有对话记录文件的对话留下的日志行不处理。

## 删除 Antigravity 对话

Antigravity 在 `~/.gemini` 下给每个程序一个数据目录：Desktop 是 `antigravity`，`agy` CLI 是 `antigravity-cli`，其他程序调用 CLI 时可以另指一个。Desktop 的对话按 Antigravity 的项目分组，和 Desktop 侧栏一致。这两个目录以外的数据目录里的对话，是调用 CLI 的程序产生的，归入「只看临时和脚本会话」。子代理的对话列在派出它的对话的右侧栏里。接着聊要回到 Antigravity。

删除对话或项目时会清理：

- **对话记录**：由 Antigravity 自己的 CLI 删除（`agy conversations clean`），对话的子代理对话和索引条目一起删除。删除是永久的。
- **产物、上传文件和工具输出**（数据目录里的 `brain/<id>`）：CLI 删掉对话之后移到回收站。
- **Desktop 界面状态条目**：Antigravity Desktop 在 `%APPDATA%\Antigravity\app_storage.json` 里按对话保存窗格布局、侧窗格状态和文档批注。被删对话的条目会去掉，改动前先把原文件备份到程序数据目录的 `agy-backups`。

对话的 `worktrees/<id>` 目录里有内容时原样保留：它是你仓库的 git worktree。

删除 Desktop 的对话前要完全退出 Antigravity Desktop：它把对话索引保存在内存里并会写回，运行时程序会拒绝删除。代理正在处理的对话不能删除。

**检查 Antigravity 残留**（见[残留检查](#残留检查)）列出父对话已不存在的子代理对话，对话已不存在的产物目录、批注和锁文件，以及 Desktop 界面状态里已不存在的对话的条目。

## 残留检查

标题栏的扫帚按钮检查当前来源里列表没有涵盖的文件，用和删除相同的确认框列出：按类别分组，每条路径都能在资源管理器中打开，每类都可以取消勾选。Claude Code 的残留包括：既没有提问也没有回答的会话、已不存在的会话留下的子代理输出、`/rewind` 文件改动备份、会话环境和临时工作区，以及没有任何会话的项目文件夹；其中的项目记忆默认不勾选。没有 Claude Code 会话打开时，还会列出输入历史里已删除会话的提问，默认不勾选。文件移到回收站。Codex 和 Antigravity 的见上文。

## 管理 Claude Code 项目记忆

Claude Code 把每个项目的记忆存成 Markdown 文件，放在 `~/.claude/projects/<项目>/memory/`，由 `MEMORY.md` 做索引。记忆面板里可以看到：

- 索引，以及按类型（用户、反馈、项目、参考）分组的全部记忆。
- 没被索引收录的记忆，以及索引里指向已不存在文件的链接。
- 每条记忆是在哪个对话里写下的，可以直接跳过去。
- **删除**：其他记忆文件里指向它的链接不会断掉，而是加删除线并注明已删除，以后 Claude 读到时能看出是有意删除的。
- **备份**：每次删除都会备份，连同被改动文件的原样，可以一键还原。如果这些文件之后又被改过，还原前会先提示会被覆盖。
- 引用更新只匹配本地记忆链接，保留网址、其他目录的链接和代码示例。删除和还原不经过符号链接或目录联接。

![记忆面板](docs/screenshots/memory.png)

## 配合终端看对话

对话随助手的写入实时刷新，正在 Claude Code 里打开的对话会有标记。可以开一个小终端窗口负责输入，在这里看对话：

- 只显示提问和回答，Markdown 正常渲染。Codex 提问里粘贴的图片，原文件还在时会显示出来。工具调用之间的过程说明默认折叠，工具调用、工具输出和思考过程不显示。助手自己接着说时（比如子代理交回报告后），每条回复分开显示。
- 对话里写的**路径**可以点击：单击在资源管理器中显示这个文件，`Ctrl`+单击打开它。回答里认行内代码：绝对路径，以及能对上本对话读写过的文件的相对路径和文件名；提问里认绝对路径。路径已不存在时打开最近的还在的上级文件夹。
- Claude Code 和 Antigravity 的 **Markdown 修改**显示为 diff 卡片。点「预览」在右侧栏查看文件当前内容，并标出改动的行。
- **子代理和 MCP 调用**列在右侧栏，带状态。点子代理可以查看它自己的对话。
- 没有正式提问、但有命令或回答的 Claude Code 记录归入「只看临时和脚本会话」，可以查看、搜索和删除。Codex 已索引的主会话即使还没有提问或回答，也会列出。
- **在终端中打开**（Claude Code）：在项目目录新开一个 Windows Terminal 标签。对会话是接着聊，对项目是开始新对话。

## 搜索

一个搜索框同时搜当前来源的会话标题和提问、回答的正文。打开结果会跳到命中的那条消息，并高亮关键词。

![搜索结果和子代理对话](docs/screenshots/search-subagent.png)

## 读取和写入

只在以下操作时写入：

- **重命名** Claude Code 对话：和 `/rename` 一样，在会话文件末尾追加一条 `custom-title` 记录。
- **删除** Claude Code 对话或项目：把你勾选的文件移到回收站。
- **删除记忆**：把记忆文件移进程序自己数据目录里的备份，并更新其他记忆文件里指向它的链接。还原时把文件放回原处。
- **删除** Codex 或 Antigravity 对话：见上文。

程序自己的设置和缓存（项目顺序、窗口大小、索引缓存、改写文件前的备份）存在它自己的数据目录里。不读取登录凭据，不调用任何模型 API。程序本身不发起网络请求；删除对话时调用的 `codex`、`agy` 命令可能会连接各自的服务。

## 安装

1. 从 [Releases](https://github.com/cigenb/agent-history-manager/releases) 下载 `Agent-History-Manager-<版本>-win-x64.zip`。
2. 解压到任意位置，运行 `Agent History Manager.exe`。

不需要安装。设置存在程序旁边的 `data` 文件夹里（该位置不可写时改用 `%APPDATA%\Agent History Manager`）。卸载时删除整个文件夹即可。

运行环境：Windows 10 或 11。对应目录存在时才会出现该来源的记录：`%USERPROFILE%\.claude\projects`、`%USERPROFILE%\.codex`、`%USERPROFILE%\.gemini`。「在终端中打开」需要 Windows Terminal（`wt.exe`）和 PowerShell 7（`pwsh`）。删除 Codex 对话需要安装 Codex Desktop，删除 Antigravity 对话需要 `agy` CLI。

## 其他

- 界面支持简体中文和英文，深浅色跟随 Windows。
- 快捷键：`Ctrl+K` 搜索，`Ctrl+F` 在当前对话中查找，`Ctrl+B` 显示或隐藏侧栏，`Ctrl+=` / `Ctrl+-` / `Ctrl+0` 缩放。
- 对话可以导出为 Markdown。

## 限制

- 只支持 Windows。
- Codex 的数据库、Codex Desktop 的状态文件和 Antigravity 的对话数据库没有公开格式，Codex 或 Antigravity 升级后可能变化。
- Codex Desktop 侧栏里的 ChatGPT 对话存在云端，不会列出。对话全是 ChatGPT 对话的 Codex Desktop 项目，以及没有对话的项目，不会出现在列表里。
- 没有 `agy` CLI 时不能删除 Antigravity 对话。Antigravity 为对话建的 git worktree 不随对话删除。
- Claude Code 已经清理掉的子代理记录无法打开，子代理本身仍会列出。
- MCP 工具只显示调用是否返回，不显示工具内部做了什么。
- 只显示 Claude Code 用 `Edit`、`MultiEdit`、`Write`，以及 Antigravity 用 `edit_file`、`write_file` 对 Markdown 文件做的修改；通过 shell 命令改的文件抓不到。
- Codex 对话里的相对路径不能点击，绝对路径可以。

## 从源码构建

需要 Node.js 和 pnpm。

```bash
pnpm install
pnpm exec install-electron   # 安装依赖时不会下载 Electron 本体
pnpm dev                     # 开发模式
pnpm dist:dir                # 免安装目录 release\win-unpacked
pnpm dist                    # release\ 下的 zip
pnpm test
```

`node scripts/make-demo-data.mjs --launch` 会在 `.demo\` 生成虚构的 Claude Code 会话，并用它打开构建好的程序。上面的截图就是这样截的。

## 许可

[MIT](LICENSE)。本项目与 Anthropic、OpenAI、Google 无关，也未获其认可。
