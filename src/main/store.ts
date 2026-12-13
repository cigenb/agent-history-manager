import { promises as fs, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { UiState } from '../shared/types'

export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}

interface StoreData {
  ui: UiState
  window?: WindowBounds
  /** Chromium zoom level (0 = 100%) */
  zoom?: number
}

const DEFAULTS: StoreData = {
  ui: { projectOrder: [], expanded: [], showTemp: false, sessionOrder: {}, source: 'claude' },
}

/** App-owned state (project order, window size). Lives in userData; never written into ~/.claude. */
export class Store {
  data: StoreData
  private timer: NodeJS.Timeout | null = null
  private path: string

  constructor(path: string) {
    this.path = path
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoreData>
      this.data = { ...DEFAULTS, ...raw, ui: { ...DEFAULTS.ui, ...raw.ui } }
    } catch {
      this.data = structuredClone(DEFAULTS)
    }
  }

  setUi(patch: Partial<UiState>): void {
    this.data.ui = { ...this.data.ui, ...patch }
    this.save()
  }

  getUi(systemLocale: string): UiState {
    const saved = this.data.ui.language
    return {
      ...this.data.ui,
      // Grok is no longer offered in the sidebar; a saved choice of it falls back to Claude Code.
      source: this.data.ui.source === 'grok' ? 'claude' : this.data.ui.source,
      language: saved === 'zh' || saved === 'en' ? saved : (systemLocale.toLowerCase().startsWith('zh') ? 'zh' : 'en'),
    }
  }

  setZoom(level: number): void {
    if (this.data.zoom === level) return
    this.data.zoom = level
    this.save()
  }

  setWindow(bounds: WindowBounds): void {
    this.data.window = bounds
    this.save()
  }

  private save(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      // Written beside the file and renamed over it: a crash mid-write must not leave half a file, which would
      // reset the order, expanded projects and window position.
      const temp = this.path + '.tmp'
      void fs
        .writeFile(temp, JSON.stringify(this.data, null, 2))
        .then(() => fs.rename(temp, this.path))
        .catch(() => undefined)
    }, 300)
  }

  flush(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
    try {
      writeFileSync(this.path + '.tmp', JSON.stringify(this.data, null, 2))
      renameSync(this.path + '.tmp', this.path)
    } catch {
      /* best effort on quit */
    }
  }
}
