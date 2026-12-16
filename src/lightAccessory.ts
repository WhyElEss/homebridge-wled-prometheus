import type { AdaptiveLightingController, API, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge'
import { briToHk, hkToBri, hsToRgb, kelvinToRgb, miredToKelvin, rgbDistance, rgbToHs, type Rgb } from './color.js'
import { isSolid } from './logic.js'
import { MIRED_MAX, MIRED_MIN } from './settings.js'
import { primaryColor, type WledClient, type WledState } from './wled.js'

/** A colour that differs from the one we sent by more than this is treated as changed outside HomeKit. */
const FOREIGN_COLOR_THRESHOLD = 8
const COLOR_DEBOUNCE_MS = 150
/** After power-on, wait this long for a preset/colour from the same scene or automation before falling back to Solid. */
const DEFAULT_SOLID_DELAY_MS = 400

/**
 * The lamp: power, brightness, colour and colour temperature, plus Adaptive Lighting.
 * Any colour or temperature from HomeKit switches the screen to Solid (WLED effect 0).
 */
export class LightAccessory {
  readonly service: Service
  private readonly al?: AdaptiveLightingController
  private hue = 0
  private sat = 0
  private lastSent?: Rgb
  private colorTimer?: NodeJS.Timeout
  private powerOnTimer?: NodeJS.Timeout
  private lastChoiceAt = 0

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    readonly accessory: PlatformAccessory,
    private readonly client: WledClient,
    private readonly label: string,
    adaptiveLighting: boolean,
  ) {
    const { Service: S, Characteristic: C } = api.hap

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'WLED')
      .setCharacteristic(C.Model, 'WLED Prometheus Light')
      .setCharacteristic(C.SerialNumber, `${client.host}-light`)

    this.service = accessory.getService(S.Lightbulb) ?? accessory.addService(S.Lightbulb, label)
    this.service.setCharacteristic(C.Name, label)

    this.service.getCharacteristic(C.On).onSet(v => this.setOn(v))
    this.service.getCharacteristic(C.Brightness).onSet(v => this.setBrightness(v))
    this.service.getCharacteristic(C.Hue).onSet((v) => { this.hue = v as number; this.queueColor() })
    this.service.getCharacteristic(C.Saturation).onSet((v) => { this.sat = v as number; this.queueColor() })
    this.service.getCharacteristic(C.ColorTemperature)
      .setProps({ minValue: MIRED_MIN, maxValue: MIRED_MAX })
      .onSet(v => this.setColorTemperature(v as number))

    this.hue = this.service.getCharacteristic(C.Hue).value as number
    this.sat = this.service.getCharacteristic(C.Saturation).value as number

    if (adaptiveLighting) {
      // AUTOMATIC mode: HAP-NodeJS writes ColorTemperature every 60 s while Adaptive Lighting is on
      this.al = new api.hap.AdaptiveLightingController(this.service)
      accessory.configureController(this.al)
    }
  }

  private get C() {
    return this.api.hap.Characteristic
  }

  private commError(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  private async setOn(v: CharacteristicValue): Promise<void> {
    if (v) {
      this.powerOn()
      return
    }
    clearTimeout(this.powerOnTimer)
    this.powerOnTimer = undefined
    try {
      await this.client.setState({ on: false })
    } catch (err) {
      this.log.warn('[%s] could not switch %s: %s', this.label, v ? 'on' : 'off', (err as Error).message)
      throw this.commError()
    }
  }

  private async setBrightness(v: CharacteristicValue): Promise<void> {
    try {
      await this.client.setState({ bri: hkToBri(v as number) })
    } catch (err) {
      this.log.warn('[%s] could not set brightness: %s', this.label, (err as Error).message)
      throw this.commError()
    }
  }

  /**
   * Turning on always starts Solid (the "zero effect"), unless the same scene or automation
   * picks a preset or a colour within DEFAULT_SOLID_DELAY_MS. Already on: nothing to do.
   */
  powerOn(): void {
    if (this.client.state?.on) return
    if (this.powerOnTimer) return
    // A preset or colour picked just before power-on (writes can arrive in either order) wins
    if (Date.now() - this.lastChoiceAt < DEFAULT_SOLID_DELAY_MS * 2) {
      void this.client.setState({ on: true }).catch(err => this.log.warn('[%s] could not switch on: %s', this.label, (err as Error).message))
      return
    }
    this.powerOnTimer = setTimeout(() => {
      this.powerOnTimer = undefined
      this.log.info('[%s] on: Solid', this.label)
      void this.sendSolid(undefined, true)
    }, DEFAULT_SOLID_DELAY_MS)
  }

  /** A preset or colour was chosen together with power-on: skip the default Solid. Returns true if one was pending. */
  cancelDefaultSolid(): boolean {
    this.lastChoiceAt = Date.now()
    if (!this.powerOnTimer) return false
    clearTimeout(this.powerOnTimer)
    this.powerOnTimer = undefined
    return true
  }

  /** Hue and saturation arrive as two writes; send them together. */
  private queueColor(): void {
    clearTimeout(this.colorTimer)
    this.colorTimer = setTimeout(() => {
      // Colour mode: park the temperature at its minimum, as HAP-NodeJS advises
      this.service.updateCharacteristic(this.C.ColorTemperature, MIRED_MIN)
      void this.sendSolid(hsToRgb(this.hue, this.sat), this.cancelDefaultSolid())
    }, COLOR_DEBOUNCE_MS)
  }

  private async setColorTemperature(mired: number): Promise<void> {
    // Like Govee: a colour temperature (manual or an Adaptive Lighting step) always switches to Solid.
    // Picking a preset or changing the effect outside HomeKit turns Adaptive Lighting off first.
    const { hue, saturation } = this.api.hap.ColorUtils.colorTemperatureToHueAndSaturation(mired)
    this.hue = hue
    this.sat = saturation
    this.service.updateCharacteristic(this.C.Hue, hue)
    this.service.updateCharacteristic(this.C.Saturation, saturation)
    const kelvin = miredToKelvin(mired)
    this.log.debug('[%s] colour temperature %s K', this.label, kelvin)
    await this.sendSolid(kelvinToRgb(kelvin), this.cancelDefaultSolid())
  }

  /** Puts the screen into Solid with the given colour (or the last HomeKit colour). */
  async sendSolid(rgb?: Rgb, turnOn = true): Promise<void> {
    const color = rgb ?? this.lastSent ?? hsToRgb(this.hue, this.sat)
    this.lastSent = color
    const id = this.client.state?.mainseg ?? 0
    try {
      await this.client.setState({ ...(turnOn ? { on: true } : {}), seg: [{ id, fx: 0, col: [color] }] })
    } catch (err) {
      this.log.warn('[%s] could not set colour: %s', this.label, (err as Error).message)
    }
  }

  disableAdaptiveLighting(reason: string): void {
    if (this.al?.isAdaptiveLightingActive()) {
      this.al.disableAdaptiveLighting()
      this.log.info('[%s] Adaptive Lighting off: %s', this.label, reason)
    }
  }

  updateFromState(state: WledState): void {
    const C = this.C
    this.service.updateCharacteristic(C.On, state.on)
    if (state.bri > 0) this.service.updateCharacteristic(C.Brightness, briToHk(state.bri))

    if (!isSolid(state)) {
      this.disableAdaptiveLighting('an effect was started')
      return
    }
    const color = primaryColor(state)
    if (!color) return
    const foreign = !this.lastSent || rgbDistance(color, this.lastSent) > FOREIGN_COLOR_THRESHOLD
    if (!foreign) return
    if (this.lastSent) this.disableAdaptiveLighting('colour changed outside HomeKit')
    if (this.al?.isAdaptiveLightingActive()) return
    const { hue, sat } = rgbToHs(color)
    this.hue = hue
    this.sat = sat
    this.lastSent = color
    this.service.updateCharacteristic(C.Hue, hue)
    this.service.updateCharacteristic(C.Saturation, sat)
  }
}
