import type { API, CharacteristicValue, PlatformAccessory, Service } from 'homebridge'
import type { DeviceState, WledDevice } from './device.js'
import { MIRED_MAX, MIRED_MIN } from './settings.js'

/**
 * "No Response" for a screen that does not answer, as homebridge-govee-direct does it (ADR-15 there):
 * reads and HomeKit writes fail with SERVICE_COMMUNICATION_FAILURE. It has to be the handlers:
 * HAP-NodeJS never pushes an error set with updateValue. A refused write reads the state at once,
 * so the next tap works as soon as the screen answers again.
 */
export function onlineGuard(api: API, device: WledDevice) {
  const failure = () => new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  return {
    read: (value: () => CharacteristicValue) => () => {
      if (!device.online) throw failure()
      return value()
    },
    write: (what: string, apply: (value: CharacteristicValue) => void) => (value: CharacteristicValue) => {
      device.heard(what, value)
      if (!device.online) {
        device.refusedWhileOffline(what)
        throw failure()
      }
      apply(value)
    },
  }
}

/**
 * The lamp: On, Brightness, Hue/Saturation, Color Temperature and Adaptive Lighting. It shows the
 * WledDevice's state and passes HomeKit's writes to it; it keeps no state of its own.
 */
export class LightAccessory {
  readonly service: Service

  constructor(
    private readonly api: API,
    readonly accessory: PlatformAccessory,
    private readonly device: WledDevice,
    host: string,
    adaptiveLighting: boolean,
  ) {
    const { Service: S, Characteristic: C } = api.hap

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'WLED')
      .setCharacteristic(C.Model, 'WLED Prometheus Light')
      .setCharacteristic(C.SerialNumber, `${host}-light`)

    this.service = accessory.getService(S.Lightbulb) ?? accessory.addService(S.Lightbulb, device.label)
    this.service.setCharacteristic(C.Name, device.label)

    const online = onlineGuard(api, device)
    const st = () => device.state

    this.service.getCharacteristic(C.On)
      .onGet(online.read(() => st().on))
      .onSet(online.write('On', v => device.setOn(v as boolean, 'lamp')))
    this.service.getCharacteristic(C.Brightness)
      .onGet(online.read(() => st().brightness))
      .onSet(online.write('Brightness', v => device.setBrightness(v as number)))
    this.service.getCharacteristic(C.Hue)
      .onGet(online.read(() => this.shownHueSat(st()).hue))
      .onSet(online.write('Hue', v => device.setHue(v as number)))
    this.service.getCharacteristic(C.Saturation)
      .onGet(online.read(() => this.shownHueSat(st()).sat))
      .onSet(online.write('Saturation', v => device.setSaturation(v as number)))
    // The AdaptiveLightingController calls this handler itself, with a `controller` context;
    // writes from HomeKit come without it.
    this.service.getCharacteristic(C.ColorTemperature)
      .setProps({ minValue: MIRED_MIN, maxValue: MIRED_MAX })
      .onGet(online.read(() => this.shownMireds(st())))
      .onSet((v, context) => {
        const fromAl = typeof context === 'object' && context !== null && 'controller' in context
        if (fromAl) device.setColorTemperature(v as number, true)
        else online.write('ColorTemperature', x => device.setColorTemperature(x as number, false))(v)
      })

    if (adaptiveLighting) {
      const al = new api.hap.AdaptiveLightingController(this.service)
      accessory.configureController(al)
      // AUTOMATIC mode emits no event when iOS (re)writes the transition, but the
      // ActiveTransitionCount characteristic changes to 1: the signal that a scene
      // or automation deliberately switched the lamp (back) to Adaptive Lighting.
      this.service.getCharacteristic(C.CharacteristicValueActiveTransitionCount)
        .on('change', (change) => {
          if (change.newValue) device.noteAdaptiveLightingConfigured()
        })
    }

    // The end of a hub burst: an event notification, not updateValue, because HAP only notifies a
    // value that differs from the one it holds, and the hub may still hold a stale one we pushed
    // mid-burst. A differing value makes Adaptive Lighting compute its temperature; an equal one
    // does not, so the one it computed inside the burst is applied (homebridge-govee-direct).
    device.on('brightnessSettled', (kept) => {
      const brightness = this.service.getCharacteristic(C.Brightness)
      const alFollows = brightness.value !== kept
      brightness.sendEventNotification(kept)
      if (!alFollows) device.applyDroppedAdaptiveLighting()
    })

    device.on('change', state => this.show(state))
  }

  /** Pushes the state; HAP sends an event only for values that differ from the ones it holds. */
  private show(state: DeviceState): void {
    const C = this.api.hap.Characteristic
    const { hue, sat } = this.shownHueSat(state)
    this.service.updateCharacteristic(C.On, state.on)
    this.service.updateCharacteristic(C.Brightness, state.brightness)
    this.service.updateCharacteristic(C.Hue, hue)
    this.service.updateCharacteristic(C.Saturation, sat)
    this.service.updateCharacteristic(C.ColorTemperature, this.shownMireds(state))
  }

  /**
   * Outside colour mode HomeKit must see the colour temperature as hue and saturation, converted
   * with ColorUtils (AdaptiveLightingController class documentation; the controller sets these
   * values itself before each step, so equal values send no event).
   */
  private shownHueSat(state: DeviceState): { hue: number, sat: number } {
    if (state.mode === 'rgb') return { hue: state.hue, sat: state.sat }
    const { hue, saturation } = this.api.hap.ColorUtils.colorTemperatureToHueAndSaturation(state.mireds)
    return { hue, sat: saturation }
  }

  /** In colour mode the temperature is parked at its minimum (as before 0.5.0). */
  private shownMireds(state: DeviceState): number {
    return state.mode === 'rgb' ? MIRED_MIN : Math.min(MIRED_MAX, Math.max(MIRED_MIN, state.mireds))
  }
}
