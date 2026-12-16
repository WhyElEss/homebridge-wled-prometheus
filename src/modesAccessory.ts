import type { API, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge'
import { activeInputFor, type ModeInput } from './logic.js'
import { SOLID_INPUT_ID } from './settings.js'
import type { WledClient, WledState } from './wled.js'

export interface ModesHandlers {
  /** Called when "Solid" is picked. */
  onSolid: () => Promise<void>
  /** Called when the TV is switched on (defaults to Solid). */
  onPowerOn: () => void
  /** Called when a preset is picked, before it is sent to WLED. */
  onPreset: () => void
}

const subtypeFor = (id: number): string => `input-${id}`

/**
 * The TV-style mode picker: power and one input per mode (Solid + WLED presets).
 */
export class ModesAccessory {
  readonly service: Service
  private inputs: ModeInput[] = []
  private current?: number

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    readonly accessory: PlatformAccessory,
    private readonly client: WledClient,
    private readonly label: string,
    private readonly handlers: ModesHandlers,
  ) {
    const { Service: S, Characteristic: C } = api.hap

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'WLED')
      .setCharacteristic(C.Model, 'WLED Prometheus Modes')
      .setCharacteristic(C.SerialNumber, `${client.host}-modes`)

    this.service = accessory.getService(S.Television) ?? accessory.addService(S.Television, label)
    // Inside a bridge Home takes the tile from the primary service (as homebridge-govee-direct does)
    this.service.setPrimaryService(true)
    // Only when empty, so a rename in the Home app survives restarts
    if (!this.service.getCharacteristic(C.ConfiguredName).value) {
      this.service.setCharacteristic(C.ConfiguredName, label)
    }
    this.service.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE)
    this.service.getCharacteristic(C.Active)
      .onGet(() => (this.client.state?.on ? C.Active.ACTIVE : C.Active.INACTIVE))
      .onSet((v) => {
        this.log.info('[%s] HomeKit set Active %s', this.label, v)
        return this.setActive(v)
      })
    this.service.getCharacteristic(C.ActiveIdentifier)
      .onGet(() => this.current ?? SOLID_INPUT_ID)
      .onSet((v) => {
        this.log.info('[%s] HomeKit set ActiveIdentifier %s', this.label, v)
        return this.setInput(v as number)
      })
    this.service.getCharacteristic(C.RemoteKey).onSet(() => undefined)
  }

  private commError(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  /** Creates, renames and removes input services so they match `inputs`. */
  setInputs(inputs: ModeInput[]): void {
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
        .setCharacteristic(C.Name, input.name)
        .setCharacteristic(C.ConfiguredName, input.name)
        .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
        .setCharacteristic(C.InputSourceType, C.InputSourceType.APPLICATION)
        .setCharacteristic(C.CurrentVisibilityState, C.CurrentVisibilityState.SHOWN)
    }
    // Home shows inputs in DisplayOrder: Solid first, then presets in config order
    const order = this.api.hap.encode(1, inputs.map(i => this.api.hap.writeUInt32(i.id)))
    this.service.setCharacteristic(C.DisplayOrder, order.toString('base64'))
    this.inputs = inputs
    this.log.debug('[%s] inputs: %s', this.label, inputs.map(i => `${i.id}=${i.name}`).join(', '))
  }

  private async setActive(v: CharacteristicValue): Promise<void> {
    const on = v === this.api.hap.Characteristic.Active.ACTIVE
    if (on) {
      this.handlers.onPowerOn()
      return
    }
    try {
      await this.client.setState({ on })
    } catch (err) {
      this.log.warn('[%s] could not switch %s: %s', this.label, on ? 'on' : 'off', (err as Error).message)
      throw this.commError()
    }
  }

  private async setInput(id: number): Promise<void> {
    const input = this.inputs.find(i => i.id === id)
    if (!input) {
      this.log.warn('[%s] Home asked for unknown input %s (known: %s)', this.label, id, this.inputs.map(i => i.id).join(', '))
      return
    }
    this.current = id
    this.log.info('[%s] mode: %s', this.label, input.name)
    if (id === SOLID_INPUT_ID) {
      await this.handlers.onSolid()
      return
    }
    this.handlers.onPreset()
    try {
      await this.client.setState({ on: true, ps: id })
    } catch (err) {
      this.log.warn('[%s] could not start preset %s: %s', this.label, id, (err as Error).message)
      throw this.commError()
    }
  }

  updateFromState(state: WledState): void {
    const C = this.api.hap.Characteristic
    this.service.updateCharacteristic(C.Active, state.on ? C.Active.ACTIVE : C.Active.INACTIVE)
    // Like govee-direct: an effect that has no input shows as Solid ("Normal Light")
    const id = activeInputFor(state, this.inputs.map(i => i.id)) ?? SOLID_INPUT_ID
    if (id !== this.current) {
      this.current = id
      this.service.updateCharacteristic(C.ActiveIdentifier, id)
    }
  }
}
