import { app, BrowserWindow, ipcMain, nativeTheme, shell, screen, dialog } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve, win32 } from 'node:path'
import { DELETED_NOTES } from '../shared/types'
import type {
  DeleteKind,
  DeleteTarget,
  DocFile,
  LiveSessions,
  PathOpenResult,
  ProjectSummary,
  SaveMarkdownResult,
  SessionSource,
  UiState,
} from '../shared/types'
import { agyHomeDir, agyHomes, agyRunning, isAgyKey, loadAgyAgent, loadAgySession, scanAgy } from './antigravity'
import { CODEX_HOME, isCodexKey, loadCodexAgent, loadCodexSession, scanCodex } from './codex'
import { GROK_SESSIONS_DIR, GrokIndex, isGrokKey, loadGrokAgent, loadGrokSession } from './grok'
import {
  LIVE_SESSIONS_DIR,
  liveSessionIds,
  liveSessions,
  onDeleteProgress,
  openInTerminal,
  openProjectInTerminal,
  planDelete,
  renameSession,
  runDelete,
} from './manage'
import { getProjectMemory, listMemoryBackups, planMemoryDelete, restoreMemoryBackup, runMemoryDelete } from './memory'
import { SearchIndex } from './search'
import { findSession, loadAgent, loadSession, PROJECTS_DIR, SessionIndex } from './sessions'
import { Store } from './store'

const TITLEBAR_HEIGHT = 40
const MARKDOWN_EXT = new Set(['.md', '.mdx', '.markdown'])
const MAX_DOC_BYTES = 8 * 1024 * 1024
/** Opening these with their default app would run them (scripts, installers, shortcuts, registry files). */
const RUNNABLE_EXT = new Set([
  '.exe', '.com', '.scr', '.pif', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.hta', '.msi', '.msp', '.msc', '.cpl', '.reg', '.lnk', '.url', '.jar', '.py', '.pyw', '.appref-ms', '.application',
])

// bg must match --bg in styles.css (window background before the page paints).
const theme = (): { bg: string; symbol: string } =>
  nativeTheme.shouldUseDarkColors ? { bg: '#262624', symbol: '#c3c0b6' } : { bg: '#faf9f5', symbol: '#3d3d3a' }

/**
 * The window controls are drawn by Windows over the page. A transparent overlay lets the page show through, so
 * modal backdrops dim the area under them too; re-coloring the overlay instead makes the controls flash.
 */
const OVERLAY_COLOR = '#00000000'

/** Window controls follow the theme and the zoom level (the HTML title bar scales with zoom). */
function applyTitleBarOverlay(): void {
  if (!win) return
  win.setTitleBarOverlay({
    color: OVERLAY_COLOR,
    symbolColor: theme().symbol,
    height: Math.round(TITLEBAR_HEIGHT * win.webContents.getZoomFactor()),
  })
}

const ZOOM_MIN = -3
const ZOOM_MAX = 4

/** Narrowest window while a side panel shows, and while both are hidden and only the conversation is left */
const MIN_WIDTH = 860
const MIN_WIDTH_COMPACT = 600
const MIN_HEIGHT = 520
/** Both side panels are hidden; the page reports it. Assumed until then, so a narrow saved window opens as it was. */
let compact = true

/** Sets the narrowest width for what the page shows, and widens a window that is now below it. */
function applyMinWidth(): void {
  if (!win) return
  // The compact width is what the title bar's buttons need, and they scale with the zoom.
  const min = compact ? Math.min(MIN_WIDTH, Math.round(MIN_WIDTH_COMPACT * win.webContents.getZoomFactor())) : MIN_WIDTH
  win.setMinimumSize(min, MIN_HEIGHT)
  if (win.isMaximized() || win.isMinimized() || win.isFullScreen()) return
  const b = win.getBounds()
  if (b.width >= min) return
  // Grows to the right; moved left when that would leave the screen.
  const area = screen.getDisplayMatching(b).workArea
  win.setBounds({ ...b, width: min, x: Math.max(area.x, Math.min(b.x, area.x + area.width - min)) })
}

function setZoom(level: number): void {
  if (!win) return
  const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, level))
  win.webContents.setZoomLevel(z)
  store.setZoom(z)
  applyTitleBarOverlay()
  applyMinWidth()
}

let win: BrowserWindow | null = null
let store: Store
let index: SessionIndex
let grokIndex: GrokIndex
const searchIndex = new SearchIndex()
let lastProjects: ProjectSummary[] = []
let watcher: FSWatcher | null = null
let grokWatcher: FSWatcher | null = null
let codexWatcher: FSWatcher | null = null
const agyWatchers: FSWatcher[] = []
let liveWatcher: FSWatcher | null = null
let liveInterval: NodeJS.Timeout | null = null

function projectByKey(key: string): ProjectSummary | undefined {
  return lastProjects.find((p) => p.key === key)
}

function boundsVisible(b: { x?: number; y?: number; width: number; height: number }): boolean {
  if (b.x === undefined || b.y === undefined) return false
  return screen.getAllDisplays().some(({ workArea: a }) => {
    return b.x! < a.x + a.width - 100 && b.x! + b.width > a.x + 100 && b.y! >= a.y - 10 && b.y! < a.y + a.height - 100
  })
}

function createWindow(): void {
  const saved = store.data.window
  const t = theme()
  win = new BrowserWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 820,
    ...(saved && boundsVisible(saved) ? { x: saved.x, y: saved.y } : {}),
    minWidth: MIN_WIDTH_COMPACT,
    minHeight: MIN_HEIGHT,
    show: false,
    backgroundColor: t.bg,
    title: 'Agent History Manager',
    icon: join(__dirname, '../../build/icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: OVERLAY_COLOR, symbolColor: t.symbol, height: TITLEBAR_HEIGHT },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
    },
  })
  if (saved?.maximized) win.maximize()

  win.once('ready-to-show', () => win?.show())

  const saveBounds = (): void => {
    if (!win || win.isMinimized()) return
    const maximized = win.isMaximized()
    const b = maximized ? (store.data.window ?? win.getNormalBounds()) : win.getBounds()
    store.setWindow({ x: b.x, y: b.y, width: b.width, height: b.height, maximized })
  }
  win.on('resize', saveBounds)
  win.on('move', saveBounds)
  // A window maximized while narrow may have to be wider than it was once it is restored.
  win.on('unmaximize', applyMinWidth)
  win.on('closed', () => {
    win = null
  })

  // Links inside messages open in the system browser; the app window never navigates away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win?.webContents.getURL()) {
      e.preventDefault()
      if (/^https?:/i.test(url)) void shell.openExternal(url)
    }
  })
  win.webContents.on('found-in-page', (_e, r) => {
    win?.webContents.send('find:result', { active: r.activeMatchOrdinal, total: r.matches })
  })

  // Electron's built-in zoom-in accelerator is Ctrl+Shift+=, so plain Ctrl+= did nothing. Handle zoom here.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return
    const current = win?.webContents.getZoomLevel() ?? 0
    if (input.key === '=' || input.key === '+' || input.code === 'NumpadAdd') setZoom(current + 0.5)
    else if (input.key === '-' || input.key === '_' || input.code === 'NumpadSubtract') setZoom(current - 0.5)
    else if (input.key === '0' || input.code === 'Numpad0') setZoom(0)
    else return
    e.preventDefault()
  })
  win.webContents.on('did-finish-load', () => setZoom(store.data.zoom ?? 0))

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

function startWatching(): void {
  let timer: NodeJS.Timeout | null = null
  let agentTimer: NodeJS.Timeout | null = null
  const agentSessions = new Set<string>()
  try {
    watcher = watch(PROJECTS_DIR, { recursive: true }, (_event, filename) => {
      const name = String(filename ?? '')
      // <dir>\<session>\subagents\agent-*: progress of a subagent, shown in its parent session only.
      const agent = /^[^\\/]+[\\/]([^\\/]+)[\\/]subagents[\\/]agent-[^\\/]+$/.exec(name)
      if (agent) {
        agentSessions.add(agent[1])
        if (agentTimer) clearTimeout(agentTimer)
        agentTimer = setTimeout(() => {
          agentTimer = null
          for (const id of agentSessions) win?.webContents.send('session:agentsChanged', id)
          agentSessions.clear()
        }, 800)
        return
      }
      if (filename && !/^[^\\/]+[\\/][^\\/]+\.jsonl$/.test(name)) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        win?.webContents.send('projects:changed')
      }, 1500)
    })
    watcher.on('error', () => {
      watcher?.close()
      watcher = null
    })
  } catch {
    /* projects dir missing: nothing to watch */
  }
  let grokTimer: NodeJS.Timeout | null = null
  try {
    // <cwd folder>\<session>\updates.jsonl or summary.json; other files in a session folder change constantly.
    grokWatcher = watch(GROK_SESSIONS_DIR, { recursive: true }, (_event, filename) => {
      if (filename && !/^[^\\/]+[\\/][^\\/]+[\\/](updates\.jsonl|summary\.json)$/.test(String(filename))) return
      if (grokTimer) clearTimeout(grokTimer)
      grokTimer = setTimeout(() => {
        grokTimer = null
        win?.webContents.send('projects:changed')
      }, 1500)
    })
    grokWatcher.on('error', () => {
      grokWatcher?.close()
      grokWatcher = null
    })
  } catch {
    /* Grok not installed */
  }
  let codexTimer: NodeJS.Timeout | null = null
  try {
    // Thread index, history projection and Desktop's state file; Codex's log database here changes constantly.
    codexWatcher = watch(CODEX_HOME, (_event, filename) => {
      if (filename && !/^((state|thread_history)_\d+\.sqlite(-wal)?|\.codex-global-state\.(json|sqlite(-wal)?)|session_index\.jsonl)$/.test(String(filename))) return
      if (codexTimer) clearTimeout(codexTimer)
      codexTimer = setTimeout(() => {
        codexTimer = null
        win?.webContents.send('projects:changed')
      }, 1500)
    })
    codexWatcher.on('error', () => {
      codexWatcher?.close()
      codexWatcher = null
    })
  } catch {
    /* Codex not installed */
  }
  let agyTimer: NodeJS.Timeout | null = null
  void agyHomes().then((homes) => {
    for (const home of homes) {
      try {
        // Each data folder's conversation index; the folder's other files change constantly while an agent works.
        const w = watch(agyHomeDir(home), (_event, filename) => {
          if (filename && !/^conversation_summaries\.db(-wal)?$/.test(String(filename))) return
          if (agyTimer) clearTimeout(agyTimer)
          agyTimer = setTimeout(() => {
            agyTimer = null
            win?.webContents.send('projects:changed')
          }, 1500)
        })
        w.on('error', () => w.close())
        agyWatchers.push(w)
      } catch {
        /* folder went away */
      }
    }
  })
}

/**
 * A path written in a conversation, as a drive path: `~` and a leading `%VAR%` expanded, a relative path resolved
 * against `base`. Null for anything else. UNC and device paths are refused: touching one makes Windows
 * authenticate to that host.
 */
function conversationPath(raw: unknown, base: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2000) return null
  const expanded = /^[~%]/.test(raw)
  let p = raw.replace(/^~(?=[\\/]|$)/, () => homedir()).replace(/^%([A-Za-z_][A-Za-z0-9_()]*)%/, (m, name: string) => process.env[name] ?? m)
  if (!/^[A-Za-z]:[\\/]/.test(p)) {
    // What `~` or a variable did not turn into a drive path is not a path below the conversation's folder
    // either; nor is anything with a colon in it (`D:name` is relative to that drive's current folder).
    if (expanded || p.includes(':') || /^[\\/]/.test(p)) return null
    if (typeof base !== 'string' || !/^[A-Za-z]:[\\/]/.test(base)) return null
    p = win32.resolve(base, p)
  }
  p = win32.normalize(p)
  // A further colon names an NTFS stream (`tool.exe::$DATA`), which would get past the check on the extension.
  return /^[A-Za-z]:\\/.test(p) && !p.includes(':', 2) ? p : null
}

/** Live state the sidebar shows: sessions open in Claude Code, and Antigravity conversations being worked on. */
async function allLiveSessions(): Promise<LiveSessions> {
  const live = await liveSessions()
  for (const id of await agyRunning()) live[id] = 'busy'
  return live
}

/** Last pushed live state, so the renderer only hears about real changes (status files are rewritten often). */
let liveJson = '{}'

function serializeLive(live: LiveSessions): string {
  return JSON.stringify(live, Object.keys(live).sort())
}

async function pushLiveIfChanged(): Promise<void> {
  const live = await allLiveSessions()
  const json = serializeLive(live)
  if (json === liveJson) return
  liveJson = json
  win?.webContents.send('live:changed', live)
}

function startLiveWatching(): void {
  let timer: NodeJS.Timeout | null = null
  const schedule = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void pushLiveIfChanged()
    }, 500)
  }
  try {
    liveWatcher = watch(LIVE_SESSIONS_DIR, schedule)
    liveWatcher.on('error', () => {
      liveWatcher?.close()
      liveWatcher = null
    })
  } catch {
    /* no Claude Code process has run yet */
  }
  // A crashed or force-closed process leaves its status file behind; only the pid check notices it is gone.
  liveInterval = setInterval(schedule, 15_000)
}

const memoryBackupRoot = () => join(app.getPath('userData'), 'memory-backups')
const deletedNote = () => DELETED_NOTES[store.getUi(app.getLocale()).language ?? 'en']

function registerIpc(): void {
  onDeleteProgress((done, total) => win?.webContents.send('delete:progress', done, total))
  ipcMain.handle('projects:list', async () => {
    const [claude, codex, agy, grok] = await Promise.all([index.scan(), scanCodex(), scanAgy(), grokIndex.scan()])
    lastProjects = [...claude, ...codex, ...agy, ...grok]
    void searchIndex.update(lastProjects)
    return lastProjects
  })
  ipcMain.handle('session:load', async (_e, projectKey: string, id: string) => {
    const hit = findSession(lastProjects, projectKey, id)
    if (!hit) return null
    if (isCodexKey(projectKey)) return loadCodexSession(hit.project, hit.family)
    if (isAgyKey(projectKey)) return loadAgySession(hit.project, hit.family)
    if (isGrokKey(projectKey)) return loadGrokSession(hit.project, hit.family, hit.version)
    return loadSession(hit.project, hit.family, hit.version)
  })
  ipcMain.handle('session:loadAgent', async (_e, projectKey: string, fileId: string, agentId: string) => {
    const hit = findSession(lastProjects, projectKey, fileId)
    if (!hit) return null
    if (isCodexKey(projectKey)) return loadCodexAgent(hit.version.id, agentId)
    if (isAgyKey(projectKey)) return loadAgyAgent(hit.version, agentId)
    return isGrokKey(projectKey) ? loadGrokAgent(hit.version, agentId) : loadAgent(hit.version, agentId)
  })
  ipcMain.handle('sessions:search', (_e, query: string, temp: boolean, source: SessionSource) =>
    searchIndex.search(lastProjects, query, temp, source),
  )
  ipcMain.handle('session:rename', (_e, projectKey: string, id: string, title: string) =>
    renameSession(lastProjects, projectKey, id, title),
  )
  ipcMain.handle('memory:get', async (_e, projectKey: string) => {
    const project = projectByKey(projectKey)
    return project ? getProjectMemory(project) : { dir: null, index: null, files: [], missing: [] }
  })
  ipcMain.handle('memory:planDelete', async (_e, projectKey: string, file: string) => {
    const project = projectByKey(projectKey)
    return project ? planMemoryDelete(project, file, await liveSessionIds(), deletedNote()) : null
  })
  ipcMain.handle('memory:runDelete', async (_e, projectKey: string, file: string) => {
    const project = projectByKey(projectKey)
    if (!project) return { ok: false, error: { code: 'project-missing' } }
    return runMemoryDelete(project, file, await liveSessionIds(), memoryBackupRoot(), deletedNote())
  })
  ipcMain.handle('shell:openRecycleBin', () => {
    spawn('explorer.exe', ['shell:RecycleBinFolder'], { detached: true, stdio: 'ignore' }).unref()
  })
  ipcMain.handle('memory:listBackups', async (_e, projectKey: string) => {
    const project = projectByKey(projectKey)
    return project ? listMemoryBackups(project, memoryBackupRoot()) : []
  })
  ipcMain.handle('memory:restoreBackup', async (_e, projectKey: string, id: string, overwrite: string[]) => {
    const project = projectByKey(projectKey)
    return project ? restoreMemoryBackup(project, id, overwrite, memoryBackupRoot()) : { ok: false, error: { code: 'project-missing' } }
  })
  ipcMain.handle('shell:openMemoryBackups', async () => {
    const dir = memoryBackupRoot()
    await mkdir(dir, { recursive: true })
    await shell.openPath(dir)
  })
  ipcMain.handle('project:openTerminal', (_e, projectKey: string) => openProjectInTerminal(lastProjects, projectKey))
  ipcMain.handle('session:openTerminal', (_e, projectKey: string, id: string) =>
    openInTerminal(lastProjects, projectKey, id),
  )
  ipcMain.handle('delete:plan', (_e, target: DeleteTarget) => planDelete(lastProjects, target))
  ipcMain.handle('delete:run', (_e, target: DeleteTarget, kinds: DeleteKind[], confirmed?: string[]) =>
    runDelete(lastProjects, target, kinds, Array.isArray(confirmed) ? confirmed : undefined),
  )
  ipcMain.handle('live:get', async () => {
    const live = await allLiveSessions()
    liveJson = serializeLive(live)
    return live
  })
  ipcMain.handle('markdown:save', async (_e, defaultName: string, content: string): Promise<SaveMarkdownResult> => {
    if (!win || typeof defaultName !== 'string' || typeof content !== 'string') {
      return { ok: false, error: { code: 'export-failed' } }
    }
    try {
      const name = defaultName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 120) || 'conversation.md'
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        defaultPath: join(app.getPath('downloads'), name),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (canceled || !filePath) return { ok: false, canceled: true }
      await writeFile(filePath, content, 'utf8')
      return { ok: true }
    } catch {
      return { ok: false, error: { code: 'export-failed' } }
    }
  })
  ipcMain.handle('ui:get', () => store.getUi(app.getLocale()))
  ipcMain.handle('ui:set', (_e, patch: Partial<UiState>) => store.setUi(patch))
  ipcMain.handle('shell:openPath', async (_e, p: string) => {
    await shell.openPath(p)
  })
  ipcMain.handle('shell:showInFolder', (_e, p: string) => shell.showItemInFolder(p))
  // A path written in a conversation: shown in File Explorer, or opened in its default app when asked to. Files
  // that would run when opened are only ever shown. A path that is gone leads to the nearest folder still there.
  ipcMain.handle('path:open', async (_e, raw: string, open: boolean, base?: string): Promise<PathOpenResult> => {
    const p = conversationPath(raw, base)
    if (!p) return 'missing'
    try {
      const st = await stat(p)
      if (st.isDirectory()) return (await shell.openPath(p)) === '' ? 'exact' : 'missing'
      if (open && !RUNNABLE_EXT.has(extname(p).toLowerCase())) return (await shell.openPath(p)) === '' ? 'exact' : 'missing'
      shell.showItemInFolder(p)
      return 'exact'
    } catch {
      for (let dir = dirname(p); dir !== dirname(dir); dir = dirname(dir)) {
        try {
          if ((await stat(dir)).isDirectory()) return (await shell.openPath(dir)) === '' ? 'parent' : 'missing'
        } catch {
          /* keep going up */
        }
      }
      return 'missing'
    }
  })
  // Current content of a Markdown file Claude edited; only Markdown files, the only edits the viewer shows.
  ipcMain.handle('doc:read', async (_e, path: string, base: string): Promise<DocFile | null> => {
    const full = resolve(base, path)
    // Local drives only, as for paths opened from a conversation.
    if (!/^[A-Za-z]:\\/.test(full) || !MARKDOWN_EXT.has(extname(full).toLowerCase())) return null
    try {
      if ((await stat(full)).size > MAX_DOC_BYTES) return null
      return { path: full, content: await readFile(full, 'utf8') }
    } catch {
      return null
    }
  })
  ipcMain.on('find:start', (_e, text: string, forward: boolean, findNext: boolean) => {
    if (text) win?.webContents.findInPage(text, { forward, findNext })
  })
  ipcMain.on('find:stop', () => win?.webContents.stopFindInPage('clearSelection'))
  ipcMain.on('window:compact', (_e, on: boolean) => {
    compact = on === true
    applyMinWidth()
  })
}

// Where settings, the index cache and Chromium caches live. Must be set before the single-instance lock and
// `ready`, which both fix the userData location.
// - `--data-dir=<path>`: a relative path resolves against the exe's folder, not the working directory, so a
//   shortcut keeps working after the whole folder is moved (Windows re-targets a moved shortcut's exe but
//   leaves its arguments unchanged).
// - Otherwise a packaged build is portable and keeps `data\` beside the exe, or uses %APPDATA% when that
//   folder is not writable. Dev runs keep Electron's default.
const exeDir = dirname(process.execPath)
const dataDirArg = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length)
let staleDataDir: string | undefined
if (dataDirArg) {
  const dir = resolve(exeDir, dataDirArg)
  // Electron creates userData with all missing parents, which would silently recreate a moved folder tree.
  if (existsSync(dirname(dir))) app.setPath('userData', dir)
  else staleDataDir = dir
} else if (app.isPackaged) {
  const dir = join(exeDir, 'data')
  try {
    mkdirSync(dir, { recursive: true })
    app.setPath('userData', dir)
  } catch {
    // Read-only install location: keep the %APPDATA% default.
  }
}

if (staleDataDir) {
  // No window or locale yet, so the message is bilingual.
  dialog.showErrorBox(
    'Agent History Manager',
    `数据目录的上级文件夹不存在，请检查快捷方式里的 --data-dir 参数。\n` +
      `The parent folder of the data folder doesn't exist. Check the --data-dir argument in the shortcut.\n\n${staleDataDir}`,
  )
  app.exit(1)
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  app.whenReady().then(() => {
    app.setAppUserModelId('io.github.cigenb.agent-history-manager')
    const userData = app.getPath('userData')
    store = new Store(join(userData, 'state.json'))
    index = new SessionIndex(join(userData, 'index-cache.json'))
    grokIndex = new GrokIndex(join(userData, 'grok-index-cache.json'))
    registerIpc()
    createWindow()
    startWatching()
    startLiveWatching()

    nativeTheme.on('updated', () => {
      applyTitleBarOverlay()
      win?.setBackgroundColor(theme().bg)
    })
  })

  app.on('before-quit', () => {
    watcher?.close()
    grokWatcher?.close()
    codexWatcher?.close()
    for (const w of agyWatchers) w.close()
    liveWatcher?.close()
    if (liveInterval) clearInterval(liveInterval)
    store?.flush()
  })
  app.on('window-all-closed', () => app.quit())
}
