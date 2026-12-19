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
  /** Effect of the preset's main segment; undefined for playlists and presets without segments. */
  fx?: number
  /** Set when that effect reacts to sound. */
  music?: boolean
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
  return Object.entries(raw as Record<string, { n?: unknown, mainseg?: unknown, seg?: unknown }>)
    .map(([k, v]) => {
      const preset: WledPreset = { id: Number(k), name: typeof v?.n === 'string' ? v.n : '' }
      if (Array.isArray(v?.seg)) {
        const segs = v.seg.filter((x): x is { id?: unknown, fx?: unknown } => !!x && typeof x === 'object')
        const main = typeof v.mainseg === 'number' ? v.mainseg : 0
        const seg = segs.find(x => x.id === main) ?? segs[0]
        if (typeof seg?.fx === 'number') preset.fx = seg.fx
      }
      return preset
    })
    .filter(p => Number.isInteger(p.id) && p.id > 0)
}

/**
 * True when an effect's /json/fxdata entry ("sliders;colours;palette;flags;defaults") carries the
 * flag v (volume) or f (frequency): WLED's own page marks sound-reactive effects by the same flags.
 */
const reactsToSound = (fxdata: unknown): boolean =>
  typeof fxdata === 'string' && /[vf]/.test(fxdata.split(';')[3] ?? '')

/** A partial WLED /json/state body. */
export type Patch = Record<string, unknown>

/**
 * Folds a newer command into one still waiting to be sent, so only the latest wish goes out:
 * later keys win; segments are merged by id; a preset (`ps`) drops a waiting segment change
 * and a segment change drops a waiting preset, because each replaces what the other shows.
 */
export function mergePatch(older: Patch, newer: Patch): Patch {
  const out: Patch = { ...older, ...newer }
  if ('ps' in newer) delete out.seg
  if ('seg' in newer) {
    delete out.ps
    const merged = new Map<unknown, Record<string, unknown>>()
    const add = (list: unknown): void => {
      if (!Array.isArray(list)) return
      for (const s of list as Record<string, unknown>[]) merged.set(s.id ?? 0, { ...merged.get(s.id ?? 0), ...s })
    }
    if (!('ps' in newer)) add(older.seg)
    add(newer.seg)
    out.seg = [...merged.values()]
  }
  return out
}

/** The state WLED will show once `patch` is applied, as far as it can be told without asking (not for presets). */
export function predictState(state: WledState, patch: Patch): WledState {
  const next: WledState = { ...state, seg: state.seg.map(s => ({ ...s })) }
  if (typeof patch.on === 'boolean') next.on = patch.on
  if (typeof patch.bri === 'number') next.bri = patch.bri
  if (Array.isArray(patch.seg)) {
    next.ps = -1
    for (const p of patch.seg as Record<string, unknown>[]) {
      const seg = next.seg.find(s => s.id === (p.id ?? 0))
      if (!seg) continue
      if (typeof p.fx === 'number') seg.fx = p.fx
      if (Array.isArray(p.col)) seg.col = p.col as number[][]
    }
  }
  return next
}

const HTTP_TIMEOUT_MS = 4000
/** Reads of /json/fxdata before giving up on cut-off replies, and the pause between them. */
const FXDATA_ATTEMPTS = 8
const FXDATA_RETRY_MS = 200
const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 60000
/** WLED loads a preset asynchronously after answering; read the state again this long after. */
const PRESET_SETTLE_MS = 500
/** While the WebSocket is up, check this often that the device still answers (WLED sends nothing when idle). */
const HEALTH_CHECK_MS = 60_000

/**
 * Talks to one WLED device: JSON API over HTTP for commands and a WebSocket (/ws) for live state.
 * While the WebSocket is down the state is polled over HTTP.
 *
 * Commands go through a queue with one request in flight: a command issued while another is on its
 * way is merged into the next one (see mergePatch), so WLED gets them in order and a slider drag
 * ends on its last value. States that arrive while commands are queued are dropped (they predate
 * the commands) and the state is read again once the queue is empty.
 *
 * Emits 'state' (WledState) on every change, 'connected' when the WebSocket (re)opens.
 */
export class WledClient extends EventEmitter {
  state?: WledState
  /** false after a failed request, true after a successful one or an open WebSocket; undefined before the first contact. */
  online?: boolean
  private ws?: WebSocket
  private reconnectDelay = RECONNECT_MIN_MS
  private reconnectTimer?: NodeJS.Timeout
  private pollTimer?: NodeJS.Timeout
  private healthTimer?: NodeJS.Timeout
  private settleTimer?: NodeJS.Timeout
  private stopped = false
  private pending?: Patch
  private inFlight = false
  private readAgain = false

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

  /** True while a command is waiting or on its way. */
  get busy(): boolean {
    return this.inFlight || this.pending !== undefined
  }

  start(): void {
    this.stopped = false
    void this.refresh()
    this.connect()
    this.healthTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) void this.checkHealth()
    }, HEALTH_CHECK_MS)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.settleTimer)
    clearInterval(this.pollTimer)
    clearInterval(this.healthTimer)
    this.pollTimer = undefined
    this.ws?.close()
  }

  /**
   * Queues a partial state and returns at once. The expected state (on, bri, Solid colour; a preset
   * only once the device reports it) is emitted right away; failures are logged and followed by a fresh read.
   */
  send(patch: Patch): void {
    this.pending = this.pending ? mergePatch(this.pending, patch) : { ...patch }
    if (this.state) this.setState(predictState(this.state, patch))
    void this.drain()
  }

  private async drain(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    try {
      while (this.pending && !this.stopped) {
        const patch = this.pending
        this.pending = undefined
        this.log.debug('[%s] -> %s', this.label, JSON.stringify(patch))
        try {
          const res = await fetch(`${this.base}/json/state`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...patch, v: true }),
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const reply: unknown = await res.json()
          this.setOnline(true)
          if ('ps' in patch) {
            // The reply shows the state before the preset was loaded
            this.readAgain = true
          } else if (!this.pending) {
            const state = parseState(reply)
            if (state) this.setState(state)
          }
        } catch (err) {
          this.setOnline(false)
          this.readAgain = true
          this.log.warn('[%s] could not send %s: %s', this.label, JSON.stringify(patch), (err as Error).message)
        }
      }
    } finally {
      this.inFlight = false
    }
    if (this.readAgain && !this.stopped) {
      this.readAgain = false
      clearTimeout(this.settleTimer)
      this.settleTimer = setTimeout(() => void this.refresh(), PRESET_SETTLE_MS)
    }
  }

  async getPresets(): Promise<WledPreset[]> {
    const presets = parsePresets(await this.getJson('/presets.json'))
    const fxdata = await this.getFxdata()
    if (Array.isArray(fxdata)) {
      for (const p of presets) if (p.fx !== undefined && reactsToSound(fxdata[p.fx])) p.music = true
    }
    return presets
  }

  /**
   * WLED sometimes ends this chunked reply early (measured on v18: 13 of 50, up to 3 in a row),
   * which leaves JSON that does not parse: ask again.
   */
  private async getFxdata(): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.getJson('/json/fxdata')
      } catch (err) {
        if (!(err instanceof SyntaxError) || attempt >= FXDATA_ATTEMPTS) throw err
        await new Promise(r => setTimeout(r, FXDATA_RETRY_MS))
      }
    }
  }

  private async getJson(path: string): Promise<unknown> {
    const res = await fetch(`${this.base}${path}`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }

  /** Reads the state over HTTP; returns false when the device did not answer. */
  async refresh(): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}/json/state`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const raw: unknown = await res.json()
      this.setOnline(true)
      this.receive(raw)
      return true
    } catch (err) {
      this.setOnline(false)
      this.log.debug('[%s] state poll failed: %s', this.label, (err as Error).message)
      return false
    }
  }

  /** The WebSocket can stay "open" after the device vanished; an HTTP read tells. */
  private async checkHealth(): Promise<void> {
    if (await this.refresh()) return
    this.log.warn('[%s] not answering; reconnecting', this.label)
    this.ws?.close()
  }

  /** A state from the device (WebSocket or poll). Dropped while commands are queued: it predates them. */
  private receive(raw: unknown): void {
    if (this.busy) {
      this.readAgain = true
      return
    }
    const state = parseState(raw)
    if (state) this.setState(state)
  }

  /** Going unreachable and coming back is logged once each, at info (as homebridge-govee-direct does). */
  private setOnline(online: boolean): void {
    if (online === this.online) return
    if (this.online !== undefined || !online) this.log.info('[%s] %s', this.label, online ? 'answering again' : 'not answering')
    this.online = online
  }

  private setState(state: WledState): void {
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
      this.startPolling()
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.addEventListener('open', () => {
      this.log.debug('[%s] WebSocket connected', this.label)
      this.setOnline(true)
      this.reconnectDelay = RECONNECT_MIN_MS
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
      this.emit('connected')
    })
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return
      try {
        const msg = JSON.parse(ev.data) as { state?: unknown }
        if (msg.state) this.receive(msg.state)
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
