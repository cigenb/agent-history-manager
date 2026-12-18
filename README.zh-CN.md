# Agent History Manager

[English](README.md) | 简体中文

在 Windows 上管理三种编程助手本机对话记录的桌面程序：[Claude Code](https://code.claude.com)、[Codex](https://openai.com/codex) 和 [Antigravity](https://antigravity.google)。按项目列出对话，查看和搜索对话内容，管理 Claude Code 项目记忆，删除对话时连同它留下的数据一起清理。

浏览和搜索使用本机的对话数据。文件改动和备份范围见[读取和写入](#读取和写入)。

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
| 删除 | 文件移到回收站，共享输入历史备份后改写 | 由 Codex 永久删除，相关文件移到回收站 | 由 `agy` 永久删除，相关目录移到回收站 |
| 项目记忆 | 有 | — | — |

## 删除 Claude Code 对话

删除确认框按类别列出对话记录、子代理和工具输出、`/rewind` 用的文件改动备份、临时工作区，以及符合清理条件的输入历史条目，并显示大小。

- 每个类别都能展开，逐条查看里面的文件和目录。
- 不想删的类别取消勾选即可。
- 勾选的独立文件和目录移到回收站。共享输入历史中的条目单独处理。
- 没有任何 Claude Code 会话打开时，可以勾选清理 `~/.claude/history.jsonl` 中属于这些对话的提问。程序先将原文件备份到程序数据目录的 `claude-backups`，再原地改写输入历史。如果某份粘贴缓存只被移除的条目引用，程序会把它移到回收站。
- 只有删除项目时才会列出项目记忆。同一 Git 仓库下的项目可以共用记忆目录。列表里还有其他项目使用该目录时，程序会保留它。

删除对话会涵盖它的所有版本，包括恢复或回退产生的副本。用 `/branch` 分出的对话单独列出，删除它或原对话都不影响另一个。删除项目会涵盖该项目下的所有对话，包括侧栏筛选隐藏的对话。正在 Claude Code 里打开的对话不能删除或重命名。

![删除确认框：按类别列出关联数据](docs/screenshots/delete.png)

## 删除 Codex 对话

Codex 对话按 Desktop 项目分组。接着聊要回到 Codex Desktop。删除对话或项目时，对话记录、生成的图片和无项目对话的工作目录可以分别勾选。

- **对话记录**由 Codex 的 app-server 通过 `thread/delete` 永久删除，包括子代理线程。首批请求成功后，程序再单独请求删除审核线程。
- **Desktop 状态和历史**。程序优先读取 `~/.codex/.codex-global-state.sqlite`，该库不存在时读取 `.codex-global-state.json`。勾选删除对话记录后，程序会从 SQLite 状态库、仍存在的旧版 JSON 及其 `.codex-global-state.json.bak` 备份、`session_index.jsonl` 和 `history.jsonl` 中清理已删除线程的条目。每个需改写的文件都会先备份到程序数据目录的 `codex-backups`，再用修改后的副本替换。
- 勾选的**生成图片**（`~/.codex/generated_images/<id>`）和**无项目对话的工作目录**会移到回收站。只有工作目录及其子目录未被本次操作范围外的已索引线程占用时，才可回收。仅勾选工作目录时，会保留对话，将整个目录连同输出移到回收站。项目目录绝不删除。

删除前要完全退出 Codex Desktop：它把状态保存在内存里并会写回，运行时程序会拒绝删除。

**检查 Codex 残留**（见[残留检查](#残留检查)）列出已无索引的对话记录文件、孤立的审核线程、已删除本地对话的 Desktop 缓存条目、无人使用的无项目工作目录和遗留的生成图片。日期目录下缺少输出路径记录的工作目录单独列出，默认不勾选。可以查看列出的路径并取消勾选要保留的类别。没有对话记录文件的日志行不处理。

## 删除 Antigravity 对话

Antigravity 在 `~/.gemini` 下给每个程序一个数据目录：Desktop 是 `antigravity`，`agy` CLI 是 `antigravity-cli`，其他程序调用 CLI 时可以另指一个。Desktop 的对话按 Antigravity 的项目分组，和 Desktop 侧栏一致。这两个目录以外的数据目录里的对话，是调用 CLI 的程序产生的，归入「只看临时和脚本会话」。子代理的对话列在派出它的对话的右侧栏里。接着聊要回到 Antigravity。

删除对话或项目时，对话记录为必选项。可以取消勾选产物目录或 Desktop 界面状态，保留相应数据。

- **对话记录**：由 Antigravity 自己的 CLI 删除（`agy conversations clean`），对话的子代理对话和索引条目一起删除。删除是永久的。
- **产物、上传文件和工具输出**（数据目录里的 `brain/<id>`）：CLI 删掉对话之后移到回收站。
- **Desktop 界面状态条目**：Antigravity Desktop 在 `%APPDATA%\Antigravity\app_storage.json` 里按对话保存窗格布局、侧窗格状态和文档批注。被删对话的条目会去掉，改动前先把原文件备份到程序数据目录的 `agy-backups`。

对话的 `worktrees/<id>` 目录里有内容时原样保留：它是你仓库的 git worktree。

删除 Desktop 的对话前要完全退出 Antigravity Desktop：它把对话索引保存在内存里并会写回，运行时程序会拒绝删除。代理正在处理的对话不能删除。

**检查 Antigravity 残留**（见[残留检查](#残留检查)）列出父对话已不存在的子代理对话，对话已不存在的产物目录、批注、章节标题和锁文件，以及 Desktop 界面状态里已不存在的对话条目。

## 残留检查

标题栏的扫帚按钮检查当前来源的残留。可以展开各类别查看路径，在资源管理器中打开所在目录，取消勾选要保留的类别。

Claude Code 的检查范围包括空会话文件，以及会话已不存在的子代理输出、`/rewind` 备份、会话环境、任务列表、调试日志和临时工作区。在没有会话文件的项目目录里，只检查以会话 UUID 命名的孤立条目和符合条件的 `memory/` 目录，保留其他文件。项目记忆默认不勾选。

没有任何 Claude Code 会话打开时，还会列出输入历史里已删除会话的提问，默认不勾选。清理时遵循[输入历史备份规则](#删除-claude-code-对话)。其他来源见 [Codex](#删除-codex-对话) 和 [Antigravity](#删除-antigravity-对话)。

## 管理 Claude Code 项目记忆

Claude Code 把每个项目的记忆存成 Markdown 文件，放在 `~/.claude/projects/<项目>/memory/`，由 `MEMORY.md` 做索引。记忆面板里可以看到：

- 索引，以及按类型（用户、反馈、项目、参考）分组的全部记忆。
- 没被索引收录的记忆，以及索引里指向已不存在文件的链接。
- 如果记忆中记录了来源会话 ID，且列表中仍能找到该会话，可以直接跳转。
- **删除**时，如果索引中的列表行只链接到这条记忆，程序会移除整行。其他匹配的引用加删除线并注明已删除。
- **备份**：每次删除都会备份，连同被改动文件的原样，可以一键还原。如果这些文件之后又被改过，还原前会先提示会被覆盖。
- 引用更新只匹配本地记忆链接，保留网址、其他目录的链接和代码示例。删除和还原不经过符号链接或目录联接。

![记忆面板](docs/screenshots/memory.png)

## 配合终端看对话

对话随助手的写入实时刷新，正在 Claude Code 里打开的对话会有标记。可以开一个小终端窗口负责输入，在这里看对话：

- 对话区显示提问、回答、支持的命令和上下文压缩标记，回答按 Markdown 渲染。Codex 提问中粘贴的 PNG、JPEG、GIF 和 WebP 图片在原文件仍存在且不超过 8 MiB 时可以显示。工具调用之间的过程说明默认折叠，工具输出和思考过程不显示。助手自己接着说时，每条回复分开显示。
- 单击**路径**在资源管理器中显示，`Ctrl`+单击用默认程序打开。脚本、快捷方式等可执行类型只在资源管理器中显示。路径不存在时打开最近的现存上级目录。提问里识别盘符绝对路径。回答里的 Markdown 链接可按会话工作目录解析相对路径，行内代码里的相对路径和文件名则需匹配本次对话读写过的文件。
- Claude Code 和 Antigravity 的 **Markdown 修改**显示为 diff 卡片。点「预览」在右侧栏查看文件当前内容，并标出改动的行。
- **子代理和 MCP 调用**列在右侧栏，带状态。点子代理可以查看它自己的对话。
- 没有正式提问、但有命令或回答的 Claude Code 记录归入「只看临时和脚本会话」，可以查看、搜索和删除。Codex 已索引的主会话即使还没有提问或回答，也会列出。
- **在终端中打开**（Claude Code）：在项目目录新开一个 Windows Terminal 标签。对会话是接着聊，对项目是开始新对话。

## 搜索

搜索范围为当前来源的会话标题、提问和回答，并跟随侧栏筛选。打开正文命中结果时会跳到对应消息并高亮关键词。只命中标题时，按通常的阅读位置打开对话。

![搜索结果和子代理对话](docs/screenshots/search-subagent.png)

## 读取和写入

以下操作会写入本机文件。

- **重命名** Claude Code 对话会在主版本的会话文件末尾追加 `custom-title` 记录，并更新 `<id>/custom-title.json`。
- **删除对话或项目**、**清理残留**按 [Claude Code](#删除-claude-code-对话)、[Codex](#删除-codex-对话) 和 [Antigravity](#删除-antigravity-对话) 各自的规则处理。
- **删除记忆**会将记忆文件移入程序备份并更新引用。**还原备份**会把记忆和受影响的文件拷回原位，成功后移除该份备份。
- **导出**会在所选位置写入 Markdown 文件，包含项目路径、会话 ID、提问和最终回答。图片用占位文字表示。

程序自己的设置和缓存（项目顺序、窗口大小、索引缓存、改写文件前的备份）存在它自己的数据目录里。不读取登录凭据，不调用任何模型 API。程序本身不发起网络请求；删除对话时调用的 `codex`、`agy` 命令可能会连接各自的服务。

## 安装

1. 从 [Releases](https://github.com/cigenb/agent-history-manager/releases) 下载 `Agent-History-Manager-<版本>-win-x64.zip`。
2. 解压到任意位置，运行 `Agent History Manager.exe`。

程序免安装，默认使用可执行文件旁的 `data` 文件夹。启动时若无法创建或设置该目录，则使用 `%APPDATA%\Agent History Manager`。移除程序文件夹前请先保留需要的备份，存放在 `%APPDATA%` 下的数据会留在原处。

运行环境为 Windows 10 或 11。默认数据目录为 `%USERPROFILE%\.claude\projects`、`%USERPROFILE%\.codex` 和 `%USERPROFILE%\.gemini`。`CODEX_HOME` 可指定其他 Codex 目录。「在终端中打开」需要 Windows Terminal（`wt.exe`）、PowerShell 7（`pwsh`）和 `claude`。删除 Codex 对话时优先使用 Codex Desktop 自带的 CLI，再查找旧版 Desktop 安装的 CLI 或 PATH 中的 `codex`。删除 Antigravity 对话需要 `agy` CLI。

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
- Codex 对话不收集用于匹配行内代码的文件记录，行内代码只支持点击绝对路径。显式 Markdown 链接（如 `[说明](docs/guide.md)`）仍可使用相对路径。

## 从源码构建

在仓库根目录使用 Node.js 和 pnpm 构建。Electron 要求 Node.js 22.12.0 或更高版本。运行测试还需 Node.js 原生支持 TypeScript、`module.registerHooks`、SQLite 和 Zstandard。

```bash
pnpm install
pnpm exec install-electron   # 安装依赖时不会下载 Electron 本体
pnpm typecheck
pnpm test
pnpm dev                     # 开发模式
pnpm dist:dir                # 免安装目录 release\win-unpacked
pnpm dist                    # release\ 下的 zip
```

执行 `pnpm dist:dir` 后，运行 `node scripts/make-demo-data.mjs --launch` 可生成虚构的 Claude Code 和 Antigravity 对话，并用隔离的演示环境启动免安装版程序。脚本会清空并重建带 `.demo-root` 标记的 `.demo/`，请勿将个人文件放入其中。

## 许可

[MIT](LICENSE)。本项目与 Anthropic、OpenAI、Google 无关，也未获其认可。
