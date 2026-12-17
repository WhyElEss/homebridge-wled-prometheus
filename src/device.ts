import { EventEmitter } from 'node:events'
import type { Logging } from 'homebridge'
import { briToHk, hkToBri, hsToRgb, kelvinToRgb, miredToKelvin, rgbDistance, rgbToHs, type Rgb } from './color.js'
import { activeInputFor, isSolid, type ModeInput, type StickyInput } from './logic.js'
import { PRESET_CONFIRM_MS, SOLID_INPUT_ID } from './settings.js'
import { mainSegment, primaryColor, type Patch, type WledClient, type WledState } from './wled.js'

/**
 * normal: Solid in the colour temperature (Adaptive Lighting's when it is on);
 * rgb: Solid in a colour; effect: any other effect, or a preset picked on the Modes TV.
 */
export type Mode = 'normal' | 'rgb' | 'effect'
export type PowerSource = 'lamp' | 'tv'

/** What HomeKit is shown. Both accessories read it; neither keeps state of its own. */
export interface DeviceState {
  on: boolean
  /** HomeKit 0..100. */
  brightness: number
  mode: Mode
  mireds: number
  hue: number
  sat: number
  /** Modes input: SOLID_INPUT_ID or a preset ID. */
  input: number
}

/** Writes of one scene arrive as a near-simultaneous batch in no fixed order. */
const SCENE_BATCH_GRACE_MS = 2000
/** A controller write within this window after iOS (re)wrote the AL transition re-enables normal light. */
const AL_ACTIVATION_WINDOW_MS = 5000
/** After power-on, wait this long for a preset, colour or brightness of the same gesture. */
export const POWER_ON_DELAY_MS = 400
const COLOR_DEBOUNCE_MS = 150
/** A colour that differs from the one we sent by more than this was set outside HomeKit. */
const FOREIGN_COLOR_THRESHOLD = 8
/**
 * Brightness writes closer together than this are one burst from the home hub, not a finger
 * (homebridge-govee-direct, govee-device.ts: measured 2026-10-12 on the same hub, the Home app
 * streams a drag at one write every 210-270 ms, a held-back burst comes 2-52 ms apart).
 */
export const HUB_BURST_GAP_MS = 100
/** Quiet time after which a hub burst is over and HomeKit is told the value kept. */
export const HUB_BURST_END_MS = 300

/**
 * The value a hub burst lands on: the furthest one in the direction the values went from where the
 * lamp stood when the burst began (0 for a lamp that was off), or the last one when they went both ways.
 * Ported unchanged from homebridge-govee-direct (govee-device.ts hubBurstChoice).
 */
export function hubBurstChoice(base: number, values: readonly number[]): number {
  if (values.every(v => v >= base)) return Math.max(...values)
  if (values.every(v => v <= base)) return Math.min(...values)
  return values[values.length - 1]
}

/**
 * One WLED screen as HomeKit sees it, the way GoveeDevice is in homebridge-govee-direct: HomeKit
 * writes come in as commands, the device's states come in as reports, and every change is emitted
 * once as 'change' for the lamp and the Modes TV to show.
 *
 * Reports. WLED's state is the truth and is taken property by property (accepts), except while
 * the plugin itself holds a newer wish for that property that has not gone out yet: a colour being
 * debounced, a power-on waiting for its gesture, a hub burst. Once a command is out, WledClient drops
 * the states that predate it and reads again when its queue is empty, so what arrives here is current.
 * A preset picked in Home is loaded by WLED asynchronously; states without it are the old state for
 * PRESET_CONFIRM_MS.
 *
 * Rules (owner's, from homebridge-govee-direct; README "Правила"):
 * - power-on, the Solid input and a redundant lamp ON go to normal light; brightness changes only
 *   when the screen was off (powerOnBrightness unless the same gesture brought one);
 * - a colour picked on a screen that is off is not sent; the screen comes on in it;
 * - Adaptive Lighting's steps are sent only while the screen is on in normal light, except right
 *   after iOS (re)wrote the transition (a scene switching back to AL);
 * - a screen that is off shows Solid on the Modes TV: switching it on brings normal light.
 */
export class WledDevice extends EventEmitter {
  private s: DeviceState
  private inputs: ModeInput[] = [{ id: SOLID_INPUT_ID, name: 'Solid' }]
  /** Last preset input the device confirmed (state.ps) and its effect, for when WLED forgets the ID. */
  private sticky?: StickyInput
  /** A preset picked in Home that the device has not confirmed yet. */
  private requested?: { id: number, at: number }
  private lastSent?: Rgb
  private lastSentMireds?: number
  private colorChosenWhileOff = false
  private lastChoiceAt = 0
  private lastAlConfiguredAt = 0
  private lastHeardAt = 0
  private powerOnTimer?: NodeJS.Timeout
  private colorTimer?: NodeJS.Timeout
  /** Brightness of the current gesture, for a power-on that waits for it. */
  private lastBrightness?: number
  private lastBrightnessWriteAt = Number.NEGATIVE_INFINITY
  private lastLevelWriteAt = Number.NEGATIVE_INFINITY
  private levelBeforeWrites = 0
  private burstBase = 0
  private burstValues: number[] = []
  private burstKept = 0
  private burstTimer?: NodeJS.Timeout
  private droppedAlMireds: number | null = null

  constructor(
    private readonly client: WledClient,
    private readonly log: Logging,
    readonly label: string,
    /** Brightness (%) for a power-on that brought no brightness of its own. */
    private readonly powerOnBrightness: number,
    /** Values HomeKit holds from the accessory cache, so nothing jumps before the first report. */
    cached: { brightness: number, mireds: number, hue: number, sat: number },
  ) {
    super()
    this.s = { on: false, mode: 'normal', input: SOLID_INPUT_ID, ...cached }
    client.on('state', (state: WledState) => this.applyReport(state))
  }

  get state(): DeviceState {
    return { ...this.s }
  }

  /** false while the screen does not answer; HomeKit then shows "No Response". */
  get online(): boolean {
    return this.client.online !== false
  }

  get inputList(): ModeInput[] {
    return this.inputs
  }

  setInputs(inputs: ModeInput[]): void {
    this.inputs = inputs
    if (!inputs.some(i => i.id === this.s.input)) this.s.input = SOLID_INPUT_ID
    this.emit('inputs', inputs)
    this.emit('change', this.state)
  }

  /** One line per HomeKit write, in arrival order, with the time since the previous one. */
  heard(name: string, value: unknown): void {
    const now = Date.now()
    const gap = this.lastHeardAt ? now - this.lastHeardAt : 0
    this.lastHeardAt = now
    this.log.info('[%s] HomeKit set %s=%s (+%d ms)', this.label, name, String(value), gap)
  }

  /** A HomeKit write that met an unreachable screen: nothing is sent, the state is read at once. */
  refusedWhileOffline(what: string): void {
    this.log.info('[%s] not answering; %s not sent', this.label, what)
    void this.client.refresh()
  }

  noteAdaptiveLightingConfigured(): void {
    this.lastAlConfiguredAt = Date.now()
  }

  // ---- commands from HomeKit -------------------------------------------------------------------

  setOn(on: boolean, source: PowerSource): void {
    const sinceLastWrite = this.noteLevelWrite()
    if (!on) {
      // A hub burst toward 0 carries On=false with every Brightness write
      if (!this.s.on && sinceLastWrite < HUB_BURST_GAP_MS) return
      this.powerOff()
      return
    }
    if (this.s.on) {
      const recentChoice = Date.now() - this.lastChoiceAt < SCENE_BATCH_GRACE_MS
      if (source === 'lamp' && this.s.mode !== 'normal' && !recentChoice) {
        // A scene that includes this lamp always writes On=true: that is how it pulls the lamp back to normal light
        this.normalLight('lamp ON while in ' + this.s.mode)
      } else if (source === 'lamp' && this.s.mode === 'normal' && sinceLastWrite >= HUB_BURST_GAP_MS) {
        // "On" for a screen believed lit: a bare ON changes neither brightness nor colour
        this.send({ on: true })
      }
      // A redundant Active from the TV must never undo a just-selected preset
      return
    }
    if (this.powerOnTimer) return
    this.s.on = true
    this.powerOnTimer = setTimeout(() => {
      this.powerOnTimer = undefined
      if (this.colorChosenWhileOff) {
        this.colorChosenWhileOff = false
        const bri = this.powerOnBri()
        this.s.brightness = briToHk(bri)
        this.log.info('[%s] on in the colour chosen while off', this.label)
        this.send({ on: true, bri, ...this.solidPatch(hsToRgb(this.s.hue, this.s.sat)) })
        this.emitChange()
        return
      }
      this.normalLight('power on')
    }, POWER_ON_DELAY_MS)
    this.emitChange()
  }

  private powerOff(): void {
    this.cancelPowerOn()
    clearTimeout(this.colorTimer)
    this.colorTimer = undefined
    this.requested = undefined
    this.s.on = false
    this.toNormalMode()
    this.send({ on: false })
    this.emitChange()
  }

  /**
   * Normal light: Solid in the current colour temperature, on. Brightness changes only when the
   * screen was off (power-on brightness); otherwise it is kept.
   */
  normalLight(reason: string): void {
    this.cancelPowerOn()
    clearTimeout(this.colorTimer)
    this.colorTimer = undefined
    this.requested = undefined
    this.toNormalMode()
    this.lastSentMireds = this.s.mireds
    const wasOn = this.client.state?.on ?? false
    const patch: Patch = { on: true, ...this.solidPatch(this.kelvinRgb(this.s.mireds)) }
    if (!wasOn) {
      patch.bri = this.powerOnBri()
      this.s.brightness = briToHk(patch.bri as number)
    }
    this.s.on = true
    this.log.info('[%s] normal light (%s), %s K', this.label, reason, miredToKelvin(this.s.mireds))
    this.send(patch)
    this.emitChange()
  }

  /**
   * A Brightness write. The first write of a hub burst goes through at once; each later one is
   * folded into the burst, and when that moves the value kept, the new one is sent. When the burst
   * is over, 'brightnessSettled' tells HomeKit the value kept (homebridge-govee-direct, setBrightness).
   */
  setBrightness(value: number): void {
    const rounded = Math.round(value)
    this.noteLevelWrite()
    const now = Date.now()
    const gap = now - this.lastBrightnessWriteAt
    this.lastBrightnessWriteAt = now
    if (gap >= HUB_BURST_GAP_MS) {
      this.burstBase = this.levelBeforeWrites
      this.burstValues = [rounded]
      this.burstKept = rounded
      this.droppedAlMireds = null
      this.applyBrightness(rounded)
      return
    }
    this.burstValues.push(rounded)
    const kept = hubBurstChoice(this.burstBase, this.burstValues)
    this.log.info('[%s] Brightness=%d came %d ms after the last one - part of a burst from %d, keeping %d',
      this.label, rounded, gap, this.burstBase, kept)
    if (kept !== this.burstKept) {
      this.burstKept = kept
      this.applyBrightness(kept)
    }
    clearTimeout(this.burstTimer)
    this.burstTimer = setTimeout(() => {
      this.burstTimer = undefined
      this.emit('brightnessSettled', this.burstKept)
    }, HUB_BURST_END_MS)
  }

  /** The lit level before a new gesture's first write; returns the time since the previous On or Brightness write. */
  private noteLevelWrite(): number {
    const now = Date.now()
    const gap = now - this.lastLevelWriteAt
    if (gap >= HUB_BURST_GAP_MS) this.levelBeforeWrites = this.s.on ? this.s.brightness : 0
    this.lastLevelWriteAt = now
    return gap
  }

  private applyBrightness(value: number): void {
    this.lastBrightness = value
    this.s.brightness = value
    // Goes out with the power-on; on a screen that is off, WLED would light up from bri alone
    if (!this.powerOnTimer && this.s.on) this.send({ bri: hkToBri(value) })
    this.emitChange()
  }

  /** Called when HomeKit was told the kept value and it was the one HAP already held: no AL step follows by itself. */
  applyDroppedAdaptiveLighting(): void {
    const mireds = this.droppedAlMireds
    this.droppedAlMireds = null
    if (mireds !== null) this.setColorTemperature(mireds, true)
  }

  setHue(hue: number): void {
    this.s.hue = hue
    this.chooseColor()
  }

  setSaturation(sat: number): void {
    this.s.sat = sat
    this.chooseColor()
  }

  /** Hue and saturation arrive as two writes; one command goes out for both. */
  private chooseColor(): void {
    this.lastChoiceAt = Date.now()
    this.requested = undefined
    this.s.mode = 'rgb'
    this.s.input = SOLID_INPUT_ID
    clearTimeout(this.colorTimer)
    this.colorTimer = setTimeout(() => {
      this.colorTimer = undefined
      if (!this.s.on || this.powerOnTimer) {
        // Do not wake a screen that is off; it comes on in this colour
        this.colorChosenWhileOff = true
        return
      }
      this.send(this.solidPatch(hsToRgb(this.s.hue, this.s.sat)))
      this.emitChange()
    }, COLOR_DEBOUNCE_MS)
    this.emitChange()
  }

  setColorTemperature(mireds: number, fromAl: boolean): void {
    if (fromAl && this.burstTimer) {
      // HAP answers every Brightness write with a temperature; inside a burst only the kept one counts
      this.droppedAlMireds = Math.round(mireds)
      return
    }
    this.s.mireds = Math.round(mireds)
    if (!fromAl) {
      // Deliberate (slider, scene, Siri): normal light from now on, even out of a preset
      this.lastChoiceAt = Date.now()
      this.requested = undefined
      this.toNormalMode()
      if (this.s.on && !this.powerOnTimer) {
        this.lastSentMireds = this.s.mireds
        this.send(this.solidPatch(this.kelvinRgb(this.s.mireds)))
      }
      this.emitChange()
      return
    }
    // Off, unreachable, or a power-on still waiting (it sends normal light itself)
    if (!this.s.on || !this.online || this.powerOnTimer) return
    const state = this.client.state
    if (this.s.mode !== 'normal' || (state && !isSolid(state))) {
      if (Date.now() - this.lastAlConfiguredAt < AL_ACTIVATION_WINDOW_MS) {
        this.normalLight('Adaptive Lighting switched on')
      } else {
        this.log.debug('[%s] ignoring an Adaptive Lighting step while in %s', this.label, this.s.mode)
      }
      return
    }
    if (this.s.mireds === this.lastSentMireds) return
    this.lastSentMireds = this.s.mireds
    this.log.debug('[%s] Adaptive Lighting %s K', this.label, miredToKelvin(this.s.mireds))
    this.send(this.solidPatch(this.kelvinRgb(this.s.mireds)))
    this.emitChange()
  }

  /** An input was picked on the Modes TV. */
  setInput(id: number): void {
    const input = this.inputs.find(i => i.id === id)
    if (!input) {
      this.log.warn('[%s] Home asked for unknown input %s (known: %s)', this.label, id, this.inputs.map(i => i.id).join(', '))
      return
    }
    this.log.info('[%s] mode: %s', this.label, input.name)
    if (id === SOLID_INPUT_ID) {
      this.normalLight('Solid input')
      return
    }
    this.cancelPowerOn()
    clearTimeout(this.colorTimer)
    this.colorTimer = undefined
    this.colorChosenWhileOff = false
    this.lastChoiceAt = Date.now()
    this.requested = { id, at: Date.now() }
    // Marked on so that a TV Active arriving after ActiveIdentifier sees it lit and changes nothing
    this.s.on = true
    this.s.mode = 'effect'
    this.s.input = id
    this.send({ on: true, ps: id })
    this.emitChange()
  }

  // ---- reports from WLED -----------------------------------------------------------------------

  /**
   * Whether a reported value for a property is taken, or the plugin holds a newer wish for it that
   * has not gone out yet (homebridge-govee-direct, accepts).
   */
  private accepts(prop: 'on' | 'brightness' | 'look'): boolean {
    if (this.powerOnTimer) return false
    if (prop === 'brightness') return !this.burstTimer
    if (prop === 'look') return !this.colorTimer
    return true
  }

  private applyReport(state: WledState): void {
    if (this.requested) {
      // Until WLED has loaded the picked preset, its states show what ran before it
      if (state.ps === this.requested.id || Date.now() - this.requested.at >= PRESET_CONFIRM_MS) this.requested = undefined
      else return
    }
    if (this.accepts('on')) this.s.on = state.on
    // WLED reports bri = briLast, the level it comes on at, also while off (json.cpp serializeState)
    if (state.bri > 0 && this.accepts('brightness')) this.s.brightness = briToHk(state.bri)

    const ids = this.inputs.map(i => i.id)
    const fx = mainSegment(state)?.fx
    if (state.ps > 0 && ids.includes(state.ps) && fx !== undefined) this.sticky = { id: state.ps, fx }

    if (!this.accepts('look')) {
      this.emitChange()
      return
    }
    if (!state.on) {
      // Switching on brings normal light, so an off screen shows Solid (govee-direct: an off report
      // resets to Normal Light). A colour chosen while off stays: it is what switching on brings.
      if (!this.colorChosenWhileOff) this.toNormalMode()
      this.emitChange()
      return
    }
    // On (also by its own button or the WLED page): a colour chosen while off has had its chance
    this.colorChosenWhileOff = false
    // An effect that has no input shows as Solid ("Normal Light" in govee-direct)
    this.s.input = activeInputFor(state, this.inputs, this.sticky) ?? SOLID_INPUT_ID
    if (this.s.input === SOLID_INPUT_ID) this.sticky = undefined
    if (fx !== 0) {
      this.s.mode = 'effect'
    } else {
      const color = primaryColor(state)
      const ours = color && this.lastSent && rgbDistance(color, this.lastSent) <= FOREIGN_COLOR_THRESHOLD
      if (color && !ours) {
        // Solid set outside HomeKit (WLED page, a WLED preset with effect 0)
        const { hue, sat } = rgbToHs(color)
        this.s.hue = hue
        this.s.sat = sat
        this.lastSent = color
        this.s.mode = 'rgb'
      } else if (this.s.mode === 'effect') {
        this.s.mode = 'rgb'
      }
    }
    this.emitChange()
  }

  // ---- helpers ---------------------------------------------------------------------------------

  private toNormalMode(): void {
    this.colorChosenWhileOff = false
    this.s.mode = 'normal'
    this.s.input = SOLID_INPUT_ID
  }

  private cancelPowerOn(): void {
    clearTimeout(this.powerOnTimer)
    this.powerOnTimer = undefined
  }

  /** Brightness for a power-on: the one given in the same gesture, else powerOnBrightness. */
  private powerOnBri(): number {
    const given = this.lastBrightness !== undefined && Date.now() - this.lastBrightnessWriteAt < POWER_ON_DELAY_MS * 2
    return hkToBri(given ? this.lastBrightness! : this.powerOnBrightness)
  }

  private kelvinRgb(mireds: number): Rgb {
    return kelvinToRgb(miredToKelvin(mireds))
  }

  private solidPatch(rgb: Rgb): Patch {
    this.lastSent = rgb
    return { seg: [{ id: this.client.state?.mainseg ?? 0, fx: 0, col: [rgb] }] }
  }

  private send(patch: Patch): void {
    this.client.send(patch)
  }

  private emitChange(): void {
    this.emit('change', this.state)
  }
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface WledDevice {
  on(event: 'change', listener: (state: DeviceState) => void): this
  on(event: 'inputs', listener: (inputs: ModeInput[]) => void): this
  /** A hub burst is over; HomeKit must be told the brightness it kept. */
  on(event: 'brightnessSettled', listener: (kept: number) => void): this
}
