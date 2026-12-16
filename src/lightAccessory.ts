import type { API, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge'
import { briToHk, hkToBri, hsToRgb, kelvinToRgb, miredToKelvin, rgbDistance, rgbToHs, type Rgb } from './color.js'
import { isSolid } from './logic.js'
import { MIRED_MAX, MIRED_MIN, PRESET_CONFIRM_MS } from './settings.js'
import { primaryColor, type Patch, type WledClient, type WledState } from './wled.js'

/**
 * Behaviour follows the owner's rules from homebridge-govee-direct (govee-device.ts):
 * - "Normal light" is Solid in the colour temperature (Adaptive Lighting's when it is on);
 * - power-on, the Modes "Solid" input and a redundant lamp ON go to normal light at
 *   powerOnBrightness, unless the same gesture brought a brightness, a colour or a preset;
 * - a colour picked on a lamp that is off is not sent; the lamp comes on in it;
 * - Adaptive Lighting's background steps are sent only while the lamp is on in normal light,
 *   except right after iOS (re)wrote the transition (a scene switching back to AL).
 *
 * Every SET handler answers HomeKit at once: commands go to the device's queue (WledClient.send).
 * Only a device known to be unreachable makes a write fail.
 */
type Mode = 'normal' | 'rgb' | 'effect'

/** Writes of one scene arrive as a near-simultaneous batch in no fixed order. */
const SCENE_BATCH_GRACE_MS = 2000
/** A controller write within this window after iOS (re)wrote the AL transition re-enables normal light. */
const AL_ACTIVATION_WINDOW_MS = 5000
/** After power-on, wait this long for a preset, colour or brightness from the same gesture. */
export const POWER_ON_DELAY_MS = 400
const COLOR_DEBOUNCE_MS = 150
/** A colour that differs from the one we sent by more than this was set outside HomeKit. */
const FOREIGN_COLOR_THRESHOLD = 8

export type PowerSource = 'lamp' | 'tv'

export class LightAccessory {
  readonly service: Service
  private mode: Mode = 'normal'
  private mireds: number
  private hue = 0
  private sat = 0
  private lastSent?: Rgb
  private lastSentMireds?: number
  private colorChosenWhileOff = false
  private lastChoiceAt = 0
  private lastBrightnessAt = 0
  private lastBrightness?: number
  private lastAlConfiguredAt = 0
  private lastHeardAt = 0
  private powerOnTimer?: NodeJS.Timeout
  private colorTimer?: NodeJS.Timeout

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    readonly accessory: PlatformAccessory,
    private readonly client: WledClient,
    private readonly label: string,
    adaptiveLighting: boolean,
    /** Brightness (%) for a power-on that brought no brightness of its own. */
    private readonly powerOnBrightness = 50,
  ) {
    const { Service: S, Characteristic: C } = api.hap

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'WLED')
      .setCharacteristic(C.Model, 'WLED Prometheus Light')
      .setCharacteristic(C.SerialNumber, `${client.host}-light`)

    this.service = accessory.getService(S.Lightbulb) ?? accessory.addService(S.Lightbulb, label)
    this.service.setCharacteristic(C.Name, label)

    this.service.getCharacteristic(C.On).onSet((v) => {
      this.heard('On', v)
      this.ensureReachable()
      if (v) this.powerOn('lamp')
      else this.powerOff()
    })
    this.service.getCharacteristic(C.Brightness).onSet((v) => {
      this.heard('Brightness', v)
      this.ensureReachable()
      this.setBrightness(v as number)
    })
    this.service.getCharacteristic(C.Hue).onSet((v) => {
      this.heard('Hue', v)
      this.ensureReachable()
      this.hue = v as number
      this.chooseColor()
    })
    this.service.getCharacteristic(C.Saturation).onSet((v) => {
      this.heard('Saturation', v)
      this.ensureReachable()
      this.sat = v as number
      this.chooseColor()
    })
    // The AdaptiveLightingController calls this handler itself, with a `controller` context;
    // writes from HomeKit come without it.
    this.service.getCharacteristic(C.ColorTemperature)
      .setProps({ minValue: MIRED_MIN, maxValue: MIRED_MAX })
      .onSet((v, context) => {
        const fromAl = typeof context === 'object' && context !== null && 'controller' in context
        if (!fromAl) {
          this.heard('ColorTemperature', v)
          this.ensureReachable()
        }
        this.setColorTemperature(v as number, fromAl)
      })

    this.hue = this.service.getCharacteristic(C.Hue).value as number
    this.sat = this.service.getCharacteristic(C.Saturation).value as number
    this.mireds = this.service.getCharacteristic(C.ColorTemperature).value as number

    if (adaptiveLighting) {
      const al = new api.hap.AdaptiveLightingController(this.service)
      accessory.configureController(al)
      // AUTOMATIC mode emits no event when iOS (re)writes the transition, but the
      // ActiveTransitionCount characteristic changes to 1: the signal that a scene
      // or automation deliberately switched the lamp (back) to Adaptive Lighting.
      this.service.getCharacteristic(C.CharacteristicValueActiveTransitionCount)
        .on('change', (change) => {
          if (change.newValue) this.lastAlConfiguredAt = Date.now()
        })
    }
  }

  private get C() {
    return this.api.hap.Characteristic
  }

  private heard(name: string, value: CharacteristicValue): void {
    const now = Date.now()
    const gap = this.lastHeardAt ? now - this.lastHeardAt : 0
    this.lastHeardAt = now
    this.log.info('[%s] HomeKit set %s=%s (+%d ms)', this.label, name, String(value), gap)
  }

  /** A write to a device that stopped answering fails at once, so Home shows "No Response". */
  private ensureReachable(): void {
    if (this.client.online === false) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
  }

  get currentMode(): Mode {
    return this.mode
  }

  private send(patch: Patch): void {
    this.client.send(patch)
  }

  private solidPatch(rgb: Rgb): Patch {
    this.lastSent = rgb
    return { seg: [{ id: this.client.state?.mainseg ?? 0, fx: 0, col: [rgb] }] }
  }

  /** Brightness for a power-on: the one given in the same gesture, else powerOnBrightness. */
  private powerOnBri(): number {
    const given = this.lastBrightness !== undefined && Date.now() - this.lastBrightnessAt < POWER_ON_DELAY_MS * 2
    return hkToBri(given ? this.lastBrightness! : this.powerOnBrightness)
  }

  private showMireds(mireds: number): void {
    const { hue, saturation } = this.api.hap.ColorUtils.colorTemperatureToHueAndSaturation(mireds)
    this.hue = hue
    this.sat = saturation
    this.service.updateCharacteristic(this.C.Hue, hue)
    this.service.updateCharacteristic(this.C.Saturation, saturation)
  }

  /**
   * Normal light: Solid in the current colour temperature, on.
   * Brightness changes only when the screen was off (power-on brightness); otherwise it is kept.
   */
  normalLight(reason: string): void {
    this.cancelPowerOn()
    this.colorChosenWhileOff = false
    this.setMode('normal')
    this.lastSentMireds = this.mireds
    this.showMireds(this.mireds)
    const wasOn = this.client.state?.on ?? false
    const patch: Patch = { on: true, ...this.solidPatch(kelvinToRgb(miredToKelvin(this.mireds))) }
    if (!wasOn) {
      patch.bri = this.powerOnBri()
      this.service.updateCharacteristic(this.C.Brightness, briToHk(patch.bri as number))
    }
    this.log.info('[%s] normal light (%s), %s K', this.label, reason, miredToKelvin(this.mireds))
    this.send(patch)
  }

  private setMode(mode: Mode): void {
    this.mode = mode
  }

  /**
   * A power-on from the lamp or the Modes TV. Off -> on waits POWER_ON_DELAY_MS for a preset,
   * colour or brightness of the same gesture, then comes on in the colour chosen while off,
   * or in normal light.
   */
  powerOn(source: PowerSource): void {
    const on = this.client.state?.on ?? false
    if (on) {
      const recentChoice = Date.now() - this.lastChoiceAt < SCENE_BATCH_GRACE_MS
      if (source === 'lamp' && this.mode !== 'normal' && !recentChoice) {
        // A scene that includes this lamp always writes On=true: that is how it pulls the lamp back to normal light
        this.normalLight('lamp ON while in ' + this.mode)
      } else if (source === 'lamp' && !recentChoice) {
        this.send({ on: true })
      }
      // A redundant Active from the TV must never undo a just-selected preset
      return
    }
    if (this.powerOnTimer) return
    if (Date.now() - this.lastChoiceAt < POWER_ON_DELAY_MS * 2 && this.mode === 'effect') return // preset already sent with on:true
    this.powerOnTimer = setTimeout(() => {
      this.powerOnTimer = undefined
      if (this.colorChosenWhileOff) {
        this.colorChosenWhileOff = false
        const bri = this.powerOnBri()
        this.log.info('[%s] on in the colour chosen while off', this.label)
        this.send({ on: true, bri, ...this.solidPatch(hsToRgb(this.hue, this.sat)) })
        return
      }
      this.normalLight('power on')
    }, POWER_ON_DELAY_MS)
  }

  /** Off from the lamp or the Modes TV; also drops a power-on still waiting for its gesture. */
  powerOff(): void {
    this.cancelPowerOn()
    this.send({ on: false })
  }

  private cancelPowerOn(): void {
    clearTimeout(this.powerOnTimer)
    this.powerOnTimer = undefined
  }

  /** A preset was picked on the Modes TV. */
  presetChosen(): void {
    this.cancelPowerOn()
    this.colorChosenWhileOff = false
    this.lastChoiceAt = Date.now()
    this.setMode('effect')
  }

  private setBrightness(v: number): void {
    this.lastBrightness = v
    this.lastBrightnessAt = Date.now()
    if (this.powerOnTimer) return // goes out with the power-on
    if (!(this.client.state?.on ?? false)) return // HomeKit sends On with it when it means to light the lamp
    this.send({ bri: hkToBri(v) })
  }

  /** Hue and saturation arrive as two writes; handle them together. */
  private chooseColor(): void {
    this.lastChoiceAt = Date.now()
    this.setMode('rgb')
    clearTimeout(this.colorTimer)
    this.colorTimer = setTimeout(() => {
      // Colour mode: park the temperature at its minimum, as HAP-NodeJS advises
      this.service.updateCharacteristic(this.C.ColorTemperature, MIRED_MIN)
      if (!(this.client.state?.on ?? false) || this.powerOnTimer) {
        // Do not wake a lamp that is off; it comes on in this colour
        this.colorChosenWhileOff = true
        return
      }
      this.send(this.solidPatch(hsToRgb(this.hue, this.sat)))
    }, COLOR_DEBOUNCE_MS)
  }

  private setColorTemperature(mireds: number, fromAl: boolean): void {
    this.mireds = mireds
    const on = this.client.state?.on ?? false
    if (!fromAl) {
      // Deliberate (slider, scene, Siri): normal light from now on, even out of a preset
      this.lastChoiceAt = Date.now()
      this.colorChosenWhileOff = false
      this.setMode('normal')
      this.showMireds(mireds)
      if (!on || this.powerOnTimer) return
      this.lastSentMireds = mireds
      this.send(this.solidPatch(kelvinToRgb(miredToKelvin(mireds))))
      return
    }
    if (!on) return
    if (this.mode !== 'normal' || (this.client.state && !isSolid(this.client.state))) {
      if (Date.now() - this.lastAlConfiguredAt < AL_ACTIVATION_WINDOW_MS) {
        this.normalLight('Adaptive Lighting switched on')
      } else {
        this.log.debug('[%s] ignoring an Adaptive Lighting step while in %s', this.label, this.mode)
      }
      return
    }
    if (mireds === this.lastSentMireds) return
    this.lastSentMireds = mireds
    this.showMireds(mireds)
    this.log.debug('[%s] Adaptive Lighting %s K', this.label, miredToKelvin(mireds))
    this.send(this.solidPatch(kelvinToRgb(miredToKelvin(mireds))))
  }

  updateFromState(state: WledState): void {
    const C = this.C
    this.service.updateCharacteristic(C.On, state.on)
    if (state.bri > 0) this.service.updateCharacteristic(C.Brightness, briToHk(state.bri))

    if (!isSolid(state)) {
      this.setMode('effect')
      return
    }
    // A preset was just picked and WLED has not loaded it yet: this Solid is the state before it
    if (this.mode === 'effect' && Date.now() - this.lastChoiceAt < PRESET_CONFIRM_MS) return
    const color = primaryColor(state)
    const foreign = color && (!this.lastSent || rgbDistance(color, this.lastSent) > FOREIGN_COLOR_THRESHOLD)
    if (this.mode === 'effect' || foreign) {
      // Solid set outside HomeKit (WLED page, a WLED preset with effect 0)
      this.setMode('rgb')
    }
    if (foreign && color && this.mode === 'rgb') {
      const { hue, sat } = rgbToHs(color)
      this.hue = hue
      this.sat = sat
      this.lastSent = color
      this.service.updateCharacteristic(C.Hue, hue)
      this.service.updateCharacteristic(C.Saturation, sat)
    }
  }
}
