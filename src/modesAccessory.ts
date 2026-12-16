import type { API, Logging, PlatformAccessory, Service } from 'homebridge'
import { activeInputFor, type ModeInput, type StickyInput } from './logic.js'
import { PRESET_CONFIRM_MS, SOLID_INPUT_ID } from './settings.js'
import { mainSegment, type WledClient, type WledState } from './wled.js'

export interface ModesHandlers {
  /** Called when "Solid" is picked. */
  onSolid: () => void
  /** Called when the TV is switched on (defaults to Solid). */
  onPowerOn: () => void
  /** Called when the TV is switched off. */
  onPowerOff: () => void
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
  /** Last preset input the device confirmed (state.ps) and its effect, for when WLED forgets the ID. */
  private sticky?: StickyInput
  /** A preset picked in Home that the device has not confirmed yet. */
  private requested?: { id: number, at: number }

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
        this.ensureReachable()
        if (v === C.Active.ACTIVE) this.handlers.onPowerOn()
        else this.handlers.onPowerOff()
      })
    this.service.getCharacteristic(C.ActiveIdentifier)
      .onGet(() => this.current ?? SOLID_INPUT_ID)
      .onSet((v) => {
        this.log.info('[%s] HomeKit set ActiveIdentifier %s', this.label, v)
        this.ensureReachable()
        this.setInput(v as number)
      })
    this.service.getCharacteristic(C.RemoteKey).onSet(() => undefined)
  }

  /** A write to a device that stopped answering fails at once, so Home shows "No Response". */
  private ensureReachable(): void {
    if (this.client.online === false) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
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
        .setCharacteristic(C.ConfiguredName, input.name)
        .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
        .setCharacteristic(C.InputSourceType, C.InputSourceType.APPLICATION)
        .setCharacteristic(C.CurrentVisibilityState, C.CurrentVisibilityState.SHOWN)
    }
    // Home shows inputs in DisplayOrder: Solid first, then presets in config order
    const order = this.api.hap.encode(1, inputs.map(i => this.api.hap.writeUInt32(i.id)))
    this.service.updateCharacteristic(C.DisplayOrder, order.toString('base64'))
    this.inputs = inputs
    this.log.debug('[%s] inputs: %s', this.label, inputs.map(i => `${i.id}=${i.name}`).join(', '))
  }

  private setInput(id: number): void {
    const input = this.inputs.find(i => i.id === id)
    if (!input) {
      this.log.warn('[%s] Home asked for unknown input %s (known: %s)', this.label, id, this.inputs.map(i => i.id).join(', '))
      return
    }
    this.current = id
    this.log.info('[%s] mode: %s', this.label, input.name)
    if (id === SOLID_INPUT_ID) {
      this.requested = undefined
      this.handlers.onSolid()
      return
    }
    this.requested = { id, at: Date.now() }
    this.handlers.onPreset()
    this.client.send({ on: true, ps: id })
  }

  updateFromState(state: WledState): void {
    const C = this.api.hap.Characteristic
    this.service.updateCharacteristic(C.Active, state.on ? C.Active.ACTIVE : C.Active.INACTIVE)
    const ids = this.inputs.map(i => i.id)
    const fx = mainSegment(state)?.fx
    if (state.ps > 0 && ids.includes(state.ps) && fx !== undefined) this.sticky = { id: state.ps, fx }
    if (this.requested) {
      // Until WLED has loaded the picked preset, its states show what ran before it
      if (state.ps === this.requested.id || Date.now() - this.requested.at >= PRESET_CONFIRM_MS) this.requested = undefined
      else return
    }
    // Like govee-direct: an effect that has no input shows as Solid ("Normal Light")
    const id = activeInputFor(state, ids, this.sticky) ?? SOLID_INPUT_ID
    if (id === SOLID_INPUT_ID) this.sticky = undefined
    if (id !== this.current) {
      this.current = id
      this.service.updateCharacteristic(C.ActiveIdentifier, id)
    }
  }
}
