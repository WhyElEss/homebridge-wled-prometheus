import { EventEmitter } from 'node:events'
import type { Logging } from 'homebridge'
import type { Rgb } from './color.js'

export interface WledSegment {
  id: number
  fx: number
  col?: number[][]
}

export interface WledState {
  on: boolean
  bri: number
  /** Current preset ID, -1 or 0 when none. */
  ps: number
  mainseg: number
  seg: WledSegment[]
}

export interface WledPreset {
  id: number
  name: string
}

/** Main segment of a state (falls back to the first one). */
export function mainSegment(state: WledState): WledSegment | undefined {
  return state.seg.find(s => s.id === state.mainseg) ?? state.seg[0]
}

/** Primary colour of the main segment. */
export function primaryColor(state: WledState): Rgb | undefined {
  const c = mainSegment(state)?.col?.[0]
  return c && c.length >= 3 ? [c[0], c[1], c[2]] : undefined
}

/** Picks the fields we use out of a WLED /json/state payload; undefined if it does not look like one. */
export function parseState(raw: unknown): WledState | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const s = raw as Record<string, unknown>
  if (typeof s.on !== 'boolean' || typeof s.bri !== 'number' || !Array.isArray(s.seg)) return undefined
  const seg: WledSegment[] = s.seg
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .map((x, i) => ({
      id: typeof x.id === 'number' ? x.id : i,
      fx: typeof x.fx === 'number' ? x.fx : 0,
      col: Array.isArray(x.col) ? (x.col as number[][]) : undefined,
    }))
  return {
    on: s.on,
    bri: s.bri,
    ps: typeof s.ps === 'number' ? s.ps : -1,
    mainseg: typeof s.mainseg === 'number' ? s.mainseg : 0,
    seg,
  }
}

/** /presets.json -> list of named presets (slot 0 is WLED's empty placeholder). */
export function parsePresets(raw: unknown): WledPreset[] {
  if (!raw || typeof raw !== 'object') return []
  return Object.entries(raw as Record<string, { n?: unknown }>)
    .map(([k, v]) => ({ id: Number(k), name: typeof v?.n === 'string' ? v.n : '' }))
    .filter(p => Number.isInteger(p.id) && p.id > 0)
}

const HTTP_TIMEOUT_MS = 4000
const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 60000

/**
 * Talks to one WLED device: JSON API over HTTP for commands and a WebSocket (/ws) for live state.
 * While the WebSocket is down the state is polled over HTTP.
 * Emits 'state' (WledState) on every change.
 */
export class WledClient extends EventEmitter {
  state?: WledState
  private ws?: WebSocket
  private reconnectDelay = RECONNECT_MIN_MS
  private reconnectTimer?: NodeJS.Timeout
  private pollTimer?: NodeJS.Timeout
  private stopped = false

  constructor(
    readonly host: string,
    private readonly log: Logging,
    private readonly label: string,
    private readonly pollSeconds = 10,
  ) {
    super()
  }

  private get base(): string {
    return `http://${this.host}`
  }

  start(): void {
    this.stopped = false
    void this.refresh()
    this.connect()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
    this.ws?.close()
  }

  /** Sends a partial state; WLED answers with the full new state ("v": true). */
  async setState(patch: Record<string, unknown>): Promise<void> {
    this.log.debug('[%s] -> %s', this.label, JSON.stringify(patch))
    const res = await fetch(`${this.base}/json/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...patch, v: true }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    this.applyState(await res.json())
  }

  async getPresets(): Promise<WledPreset[]> {
    const res = await fetch(`${this.base}/presets.json`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return parsePresets(await res.json())
  }

  async refresh(): Promise<void> {
    try {
      const res = await fetch(`${this.base}/json/state`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      this.applyState(await res.json())
    } catch (err) {
      this.log.debug('[%s] state poll failed: %s', this.label, (err as Error).message)
    }
  }

  private applyState(raw: unknown): void {
    const state = parseState(raw)
    if (!state) return
    const changed = JSON.stringify(state) !== JSON.stringify(this.state)
    this.state = state
    if (changed) this.emit('state', state)
  }

  private connect(): void {
    if (this.stopped) return
    let ws: WebSocket
    try {
      ws = new WebSocket(`ws://${this.host}/ws`)
    } catch (err) {
      this.log.debug('[%s] WebSocket error: %s', this.label, (err as Error).message)
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.addEventListener('open', () => {
      this.log.debug('[%s] WebSocket connected', this.label)
      this.reconnectDelay = RECONNECT_MIN_MS
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    })
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return
      try {
        const msg = JSON.parse(ev.data) as { state?: unknown }
        if (msg.state) this.applyState(msg.state)
      } catch {
        // WLED also sends non-JSON frames (e.g. live LED data); ignore them
      }
    })
    ws.addEventListener('close', () => {
      if (this.ws === ws) this.ws = undefined
      if (this.stopped) return
      this.log.debug('[%s] WebSocket closed, polling every %ss until it reconnects', this.label, this.pollSeconds)
      this.startPolling()
      this.scheduleReconnect()
    })
    ws.addEventListener('error', () => {
      // 'close' follows and handles reconnecting
    })
  }

  private startPolling(): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => void this.refresh(), this.pollSeconds * 1000)
  }

  private scheduleReconnect(): void {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay)
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS)
  }
}
