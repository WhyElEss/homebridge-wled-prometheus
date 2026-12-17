import type { API, PlatformAccessory, Service } from 'homebridge'
import type { DeviceState, WledDevice } from './device.js'
import { onlineGuard } from './lightAccessory.js'
import type { ModeInput } from './logic.js'
import { SOLID_INPUT_ID } from './settings.js'

const subtypeFor = (id: number): string => `input-${id}`

/**
 * The TV-style mode picker: power and one input per mode (Solid + WLED presets). It shows the
 * WledDevice's state and passes HomeKit's writes to it; it keeps no state of its own.
 */
export class ModesAccessory {
  readonly service: Service

  constructor(
    private readonly api: API,
    readonly accessory: PlatformAccessory,
    private readonly device: WledDevice,
    host: string,
    label: string,
  ) {
    const { Service: S, Characteristic: C } = api.hap

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'WLED')
      .setCharacteristic(C.Model, 'WLED Prometheus Modes')
      .setCharacteristic(C.SerialNumber, `${host}-modes`)

    this.service = accessory.getService(S.Television) ?? accessory.addService(S.Television, label)
    // Inside a bridge Home takes the tile from the primary service (as homebridge-govee-direct does)
    this.service.setPrimaryService(true)
    // Only when empty, so a rename in the Home app survives restarts
    if (!this.service.getCharacteristic(C.ConfiguredName).value) {
      this.service.setCharacteristic(C.ConfiguredName, label)
    }
    this.service.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE)

    const online = onlineGuard(api, device)
    this.service.getCharacteristic(C.Active)
      .onGet(online.read(() => (device.state.on ? C.Active.ACTIVE : C.Active.INACTIVE)))
      .onSet(online.write('Modes Active', v => device.setOn(v === C.Active.ACTIVE, 'tv')))
    this.service.getCharacteristic(C.ActiveIdentifier)
      .onGet(online.read(() => this.shownInput(device.state)))
      .onSet(online.write('Modes ActiveIdentifier', v => device.setInput(v as number)))
    this.service.getCharacteristic(C.RemoteKey).onSet(() => undefined)

    this.setInputs(device.inputList)
    device.on('inputs', inputs => this.setInputs(inputs))
    device.on('change', state => this.show(state))
  }

  private show(state: DeviceState): void {
    const C = this.api.hap.Characteristic
    this.service.updateCharacteristic(C.Active, state.on ? C.Active.ACTIVE : C.Active.INACTIVE)
    this.service.updateCharacteristic(C.ActiveIdentifier, this.shownInput(state))
  }

  /** ActiveIdentifier has to name an input that exists. */
  private shownInput(state: DeviceState): number {
    return this.device.inputList.some(i => i.id === state.input) ? state.input : SOLID_INPUT_ID
  }

  /** Creates, renames and removes input services so they match `inputs`. */
  private setInputs(inputs: ModeInput[]): void {
    const { Service: S, Characteristic: C } = this.api.hap
    const wanted = new Set(inputs.map(i => subtypeFor(i.id)))

    for (const svc of [...this.accessory.services]) {
      if (svc.UUID === S.InputSource.UUID && !wanted.has(svc.subtype ?? '')) {
        this.service.removeLinkedService(svc)
        this.accessory.removeService(svc)
      }
    }
    for (const input of inputs) {
      const subtype = subtypeFor(input.id)
      let svc = this.accessory.getServiceById(S.InputSource, subtype)
      if (!svc) {
        svc = this.accessory.addService(S.InputSource, input.name, subtype)
        this.service.addLinkedService(svc)
      }
      svc
        .setCharacteristic(C.Identifier, input.id)
        .setCharacteristic(C.ConfiguredName, input.name)
        .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
        .setCharacteristic(C.InputSourceType, C.InputSourceType.APPLICATION)
        .setCharacteristic(C.CurrentVisibilityState, C.CurrentVisibilityState.SHOWN)
    }
    // Home shows inputs in DisplayOrder: Solid first, then presets in config order
    const order = this.api.hap.encode(1, inputs.map(i => this.api.hap.writeUInt32(i.id)))
    this.service.updateCharacteristic(C.DisplayOrder, order.toString('base64'))
  }
}
